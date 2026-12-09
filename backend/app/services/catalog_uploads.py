"""Bounded conversion of administrator JSON, CSV and XLSX catalog packages."""
from __future__ import annotations

import base64
import binascii
import csv
import io
import json
import math
from pathlib import PurePosixPath
import zipfile

MAX_UPLOAD_BYTES = 450_000
MAX_PACKAGE_BYTES = 600_000
MAX_EXERCISES = 100
MAX_DOMAINS = 20
MAX_CELL_CHARS = 60_000
DOMAIN_FIELDS = ('id', 'title', 'summary', 'entities', 'rules')
EXERCISE_FIELDS = ('id', 'lab', 'domainId', 'level', 'title', 'description', 'minutes', 'format', 'starter', 'checklist', 'changeRequest')
CSV_FIELDS = ('schemaVersion', 'packageId', 'domainId', 'domainTitle', 'domainSummary', 'domainEntities', 'domainRules', 'id', 'lab', 'level', 'title', 'description', 'minutes', 'format', 'starter', 'checklist', 'changeRequest')


def _json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f'Повторяющееся поле JSON: {key}.')
        result[key] = value
    return result


def _json(data):
    try:
        return json.loads(data, object_pairs_hook=_json_object, parse_constant=lambda value: (_ for _ in ()).throw(ValueError('Недопустимое число JSON.')))
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise ValueError('Не удалось прочитать JSON. Проверьте кодировку UTF-8 и структуру файла.') from error


def _text(value, label):
    if value is None:
        return ''
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError(f'{label}: ожидается текст или число.')
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f'{label}: недопустимое число.')
    value = str(value)
    if len(value) > MAX_CELL_CHARS or '\x00' in value:
        raise ValueError(f'{label}: текст слишком длинный или содержит нулевой символ.')
    return value


def _integer(value, label):
    if isinstance(value, bool):
        raise ValueError(f'{label}: ожидается целое число.')
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    if isinstance(value, str) and value.strip().isascii() and value.strip().isdigit():
        return int(value.strip())
    raise ValueError(f'{label}: ожидается целое число.')


def _lines(value, label):
    text = _text(value, label).strip()
    if not text:
        return []
    if text.startswith('['):
        parsed = _json(text)
        if not isinstance(parsed, list) or not all(isinstance(item, str) for item in parsed):
            raise ValueError(f'{label}: ожидается список строк.')
        return parsed
    return [line.strip() for line in text.splitlines() if line.strip()]


def _headers(values, allowed, required, label):
    result = [_text(value, label).strip() for value in values]
    while result and not result[-1]:
        result.pop()
    if not result or len(result) > 24 or any(not item for item in result) or len(set(result)) != len(result):
        raise ValueError(f'{label}: пустые или повторяющиеся заголовки столбцов.')
    unknown = set(result) - set(allowed)
    missing = set(required) - set(result)
    if unknown:
        raise ValueError(f'{label}: неизвестные столбцы: {", ".join(sorted(unknown))}.')
    if missing:
        raise ValueError(f'{label}: отсутствуют столбцы: {", ".join(sorted(missing))}.')
    return result


def _exercise(row, label):
    result = {key: _text(row.get(key), f'{label}.{key}') for key in EXERCISE_FIELDS if key not in ('minutes', 'checklist')}
    result['minutes'] = _integer(row.get('minutes'), f'{label}.minutes')
    result['checklist'] = _lines(row.get('checklist'), f'{label}.checklist')
    return result


def _domain(row, label):
    return {'id': _text(row.get('id'), label + '.id'), 'title': _text(row.get('title'), label + '.title'), 'summary': _text(row.get('summary'), label + '.summary'), 'entities': _lines(row.get('entities'), label + '.entities'), 'rules': _lines(row.get('rules'), label + '.rules')}


def _bounded_package(value):
    if not isinstance(value, dict):
        raise ValueError('Пакет должен быть объектом JSON.')
    try:
        size = len(json.dumps(value, ensure_ascii=False, allow_nan=False).encode('utf-8'))
    except (ValueError, TypeError, RecursionError) as error:
        raise ValueError('Пакет содержит недопустимые значения или слишком глубокую структуру.') from error
    if size > MAX_PACKAGE_BYTES:
        raise ValueError('Пакет после преобразования превышает 600 КБ.')
    return value


def _parse_csv(data):
    try:
        text = data.decode('utf-8-sig')
    except UnicodeError as error:
        raise ValueError('CSV должен быть сохранён в UTF-8. Для файлов Excel используйте XLSX.') from error
    if '\x00' in text:
        raise ValueError('CSV содержит нулевой символ.')
    try:
        dialect = csv.Sniffer().sniff(text[:4096], delimiters=',;\t')
    except csv.Error:
        first = text.splitlines()[0] if text else ''
        dialect = csv.excel_tab if '\t' in first else csv.excel
        if ';' in first and ',' not in first:
            dialect = type('Semicolon', (csv.excel,), {'delimiter': ';'})
    reader = csv.reader(io.StringIO(text, newline=''), dialect=dialect, strict=True)
    try:
        headers = _headers(next(reader), CSV_FIELDS, ('schemaVersion', 'packageId', 'domainId', 'id', 'lab', 'level', 'title', 'description', 'minutes', 'format'), 'CSV')
        package = None
        domains = {}
        exercises = []
        for number, values in enumerate(reader, 2):
            if not any(value.strip() for value in values):
                continue
            if number > MAX_EXERCISES + MAX_DOMAINS + 1:
                raise ValueError('В CSV допускается не более 120 строк данных.')
            if len(values) > len(headers) and any(values[len(headers):]):
                raise ValueError(f'CSV, строка {number}: лишние ячейки.')
            row = dict(zip(headers, values))
            if package is None:
                package = {'schemaVersion': _integer(row.get('schemaVersion'), 'CSV.schemaVersion'), 'packageId': row.get('packageId', ''), 'domains': [], 'exercises': exercises}
            for key in ('schemaVersion', 'packageId'):
                if row.get(key, '') != '':
                    value = _integer(row[key], key) if key == 'schemaVersion' else row[key]
                    if value != package[key]:
                        raise ValueError(f'CSV, строка {number}: {key} отличается от первой строки.')
            domain_id = row.get('domainId', '')
            meta = {key: row.get(column, '') for key, column in [('title', 'domainTitle'), ('summary', 'domainSummary'), ('entities', 'domainEntities'), ('rules', 'domainRules')]}
            if any(meta.values()):
                candidate = _domain({'id': domain_id, **meta}, f'CSV, строка {number}, область')
                if domain_id in domains:
                    old = domains[domain_id]
                    if any(meta[key] and candidate[key] != old[key] for key in meta):
                        raise ValueError(f'CSV, строка {number}: противоречивое описание области {domain_id}.')
                else:
                    if len(domains) >= MAX_DOMAINS:
                        raise ValueError('В пакете допускается не более 20 областей.')
                    domains[domain_id] = candidate
            if any(row.get(key, '') for key in EXERCISE_FIELDS if key != 'domainId'):
                if len(exercises) >= MAX_EXERCISES:
                    raise ValueError('В CSV допускается не более 100 заданий.')
                exercises.append(_exercise(row, f'CSV, строка {number}'))
        if package is None:
            raise ValueError('CSV не содержит областей или заданий.')
        package['domains'] = list(domains.values())
        return package
    except StopIteration as error:
        raise ValueError('CSV пуст.') from error
    except csv.Error as error:
        raise ValueError('Не удалось прочитать CSV. Проверьте кавычки и разделители.') from error


def _check_xlsx(data):
    from defusedxml.ElementTree import fromstring
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = archive.infolist()
            if len(entries) > 128 or len({entry.filename for entry in entries}) != len(entries):
                raise ValueError('XLSX содержит слишком много или повторяющиеся части.')
            if sum(entry.file_size for entry in entries) > 8_000_000:
                raise ValueError('Распакованный XLSX превышает 8 МБ.')
            for entry in entries:
                name = entry.filename
                if PurePosixPath(name).is_absolute() or '..' in PurePosixPath(name).parts or '\\' in name:
                    raise ValueError('XLSX содержит недопустимый путь.')
                if entry.flag_bits & 1 or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    raise ValueError('Зашифрованные XLSX и этот способ сжатия не поддерживаются.')
                if entry.file_size > 2_000_000 or entry.file_size / max(1, entry.compress_size) > 1000:
                    raise ValueError('XLSX содержит слишком большую или чрезмерно сжатую часть.')
                if 'vbaproject' in name.lower() or '/externallinks/' in name.lower() or name.lower().endswith('/connections.xml'):
                    raise ValueError('Макросы и внешние подключения XLSX не поддерживаются.')
                if name.endswith(('.xml', '.rels')):
                    part = archive.read(entry)
                    tree = fromstring(part, forbid_dtd=True, forbid_entities=True, forbid_external=True)
                    if any(node.attrib.get('TargetMode') == 'External' for node in tree.iter()):
                        raise ValueError('Внешние связи XLSX не поддерживаются. Вставьте ссылки обычным текстом.')
                    if name == '[Content_Types].xml' and b'macroEnabled' in part:
                        raise ValueError('Используйте обычный XLSX без макросов.')
    except ValueError:
        raise
    except (zipfile.BadZipFile, KeyError, RuntimeError, OSError, Exception) as error:
        raise ValueError('Не удалось прочитать XLSX. Используйте шаблон без внешних связей и XML-объявлений.') from error


def _sheet_rows(sheet, allowed, required, maximum):
    if sheet.max_column is not None and sheet.max_column > 24 or sheet.max_row is not None and sheet.max_row > maximum + 1:
        raise ValueError(f'Лист {sheet.title}: превышен лимит строк или столбцов.')
    iterator = sheet.iter_rows()
    try:
        header_cells = next(iterator)
    except StopIteration as error:
        raise ValueError(f'Лист {sheet.title} пуст.') from error
    if any(cell.data_type == 'f' for cell in header_cells):
        raise ValueError(f'Лист {sheet.title}: формулы не поддерживаются.')
    headers = _headers([cell.value for cell in header_cells], allowed, required, sheet.title)
    rows = []
    for number, cells in enumerate(iterator, 2):
        if number > maximum + 1:
            raise ValueError(f'Лист {sheet.title}: превышен лимит строк.')
        if any(cell.data_type in ('f', 'e') for cell in cells):
            raise ValueError(f'{sheet.title}, строка {number}: формулы и ошибки Excel не поддерживаются.')
        values = [cell.value for cell in cells]
        if not any(value is not None and value != '' for value in values):
            continue
        if len(values) > len(headers) and any(value is not None for value in values[len(headers):]):
            raise ValueError(f'{sheet.title}, строка {number}: лишние ячейки.')
        rows.append(dict(zip(headers, values)))
    return rows


def _parse_xlsx(data):
    _check_xlsx(data)
    from openpyxl import load_workbook
    from openpyxl.xml import DEFUSEDXML
    if not DEFUSEDXML:
        raise ValueError('Защищённое чтение Excel недоступно на сервере.')
    try:
        workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
    except Exception as error:
        raise ValueError('Не удалось открыть XLSX. Используйте опубликованный шаблон.') from error
    try:
        if set(workbook.sheetnames) != {'Package', 'Domains', 'Exercises'}:
            raise ValueError('XLSX должен содержать только листы Package, Domains и Exercises.')
        meta = _sheet_rows(workbook['Package'], ('schemaVersion', 'packageId'), ('schemaVersion', 'packageId'), 1)
        if len(meta) != 1:
            raise ValueError('Лист Package должен содержать одну строку настроек.')
        domains = _sheet_rows(workbook['Domains'], DOMAIN_FIELDS, ('id', 'title', 'summary'), MAX_DOMAINS)
        exercises = _sheet_rows(workbook['Exercises'], EXERCISE_FIELDS, ('id', 'lab', 'domainId', 'level', 'title', 'description', 'minutes', 'format'), MAX_EXERCISES)
        return {'schemaVersion': _integer(meta[0].get('schemaVersion'), 'Package.schemaVersion'), 'packageId': _text(meta[0].get('packageId'), 'Package.packageId'), 'domains': [_domain(row, f'Domains, строка {i + 2}') for i, row in enumerate(domains)], 'exercises': [_exercise(row, f'Exercises, строка {i + 2}') for i, row in enumerate(exercises)]}
    finally:
        workbook.close()


def parse_catalog_upload(value):
    if not isinstance(value, dict):
        raise ValueError('Ожидается пакет или файл импорта.')
    if 'schemaVersion' in value:
        return _bounded_package(value)
    if set(value) - {'format', 'content', 'fileName'}:
        raise ValueError('Неизвестные поля загрузки файла.')
    kind, encoded = value.get('format'), value.get('content')
    if kind not in {'json', 'csv', 'xlsx'} or not isinstance(encoded, str):
        raise ValueError('Поддерживаются JSON, CSV и XLSX.')
    if len(encoded) > ((MAX_UPLOAD_BYTES + 2) // 3) * 4:
        raise ValueError('Файл превышает 450 КБ.')
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as error:
        raise ValueError('Не удалось прочитать содержимое файла.') from error
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValueError('Файл превышает 450 КБ.')
    if kind == 'json':
        try:
            package = _json(data.decode('utf-8-sig'))
        except UnicodeError as error:
            raise ValueError('JSON должен быть сохранён в UTF-8.') from error
    elif kind == 'csv':
        package = _parse_csv(data)
    else:
        package = _parse_xlsx(data)
    return _bounded_package(package)


def example_package():
    return {'schemaVersion': 1, 'packageId': 'school-payments-v1', 'domains': [{'id': 'custom-payments', 'title': 'Платежи', 'summary': 'Приём платежей и возврат средств.', 'entities': ['Платёж', 'Возврат'], 'rules': ['Возврат не превышает сумму платежа.']}], 'exercises': [{'id': 'custom-payments-er-middle', 'lab': 'er', 'domainId': 'custom-payments', 'level': 'middle', 'title': 'Модель платежей и возвратов', 'description': 'Спроектируйте платёж и частичные возвраты. Укажите ключи, связи и ограничения суммы.', 'minutes': 20, 'format': 'dbml', 'starter': 'Table payment {\n  id uuid [pk]\n  amount decimal [not null]\n}\n', 'checklist': ['Выделены ключи и связи.', 'Ограничения возврата сформулированы.'], 'changeRequest': ''}, {'id': 'custom-payments-requirements-junior', 'lab': 'requirements', 'domainId': 'custom-payments', 'level': 'junior', 'title': 'Уточнение правил возврата', 'description': 'Подготовьте вопросы заказчику и три критерия приёмки частичного возврата.', 'minutes': 15, 'format': 'markdown', 'starter': '# Вопросы заказчику\n\n', 'checklist': ['Вопросы отделены от допущений.'], 'changeRequest': ''}]}


def template_bytes(kind):
    package = example_package()
    if kind == 'json':
        return 'catalog-template.json', 'application/json; charset=utf-8', (json.dumps(package, ensure_ascii=False, indent=2) + '\n').encode()
    domain = package['domains'][0]
    if kind == 'csv':
        output = io.StringIO(newline='')
        writer = csv.DictWriter(output, fieldnames=CSV_FIELDS)
        writer.writeheader()
        for exercise in package['exercises']:
            row = {**exercise, 'schemaVersion': 1, 'packageId': package['packageId'], 'domainTitle': domain['title'], 'domainSummary': domain['summary'], 'domainEntities': '\n'.join(domain['entities']), 'domainRules': '\n'.join(domain['rules']), 'checklist': '\n'.join(exercise['checklist'])}
            writer.writerow(row)
        return 'catalog-template.csv', 'text/csv; charset=utf-8', output.getvalue().encode('utf-8-sig')
    if kind != 'xlsx':
        raise ValueError('Поддерживаются шаблоны JSON, CSV и XLSX.')
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font
    workbook = Workbook()
    workbook.remove(workbook.active)
    definitions = [('Package', ('schemaVersion', 'packageId'), [{'schemaVersion': 1, 'packageId': package['packageId']}]), ('Domains', DOMAIN_FIELDS, package['domains']), ('Exercises', EXERCISE_FIELDS, package['exercises'])]
    for name, headers, rows in definitions:
        sheet = workbook.create_sheet(name)
        sheet.append(list(headers))
        for cell in sheet[1]:
            cell.font = Font(bold=True)
        for row in rows:
            sheet.append(['\n'.join(row.get(key, [])) if isinstance(row.get(key), list) else row.get(key, '') for key in headers])
        sheet.freeze_panes = 'A2'
        sheet.auto_filter.ref = sheet.dimensions
        for column, header in enumerate(headers, 1):
            from openpyxl.utils import get_column_letter
            sheet.column_dimensions[get_column_letter(column)].width = 56 if header in ('description', 'starter', 'summary') else 30
        for cells in sheet.iter_rows():
            for cell in cells:
                cell.alignment = Alignment(vertical='top', wrap_text=True)
    output = io.BytesIO()
    workbook.save(output)
    workbook.close()
    return 'catalog-template.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', output.getvalue()
