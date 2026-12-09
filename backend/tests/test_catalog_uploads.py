import base64
import csv
import io
import json
import unittest
import zipfile

from openpyxl import load_workbook

from app.services.catalog_uploads import MAX_UPLOAD_BYTES, example_package, parse_catalog_upload, template_bytes


def upload(kind, data):
    return {'format': kind, 'fileName': 'catalog.' + kind, 'content': base64.b64encode(data).decode()}


def workbook_bytes(change):
    workbook = load_workbook(io.BytesIO(template_bytes('xlsx')[2]))
    change(workbook)
    output = io.BytesIO()
    workbook.save(output)
    workbook.close()
    return output.getvalue()


class CatalogUploadTests(unittest.TestCase):
    def test_templates_round_trip_in_all_supported_formats(self):
        for kind in ['json', 'csv', 'xlsx']:
            with self.subTest(kind=kind):
                name, media, content = template_bytes(kind)
                self.assertTrue(name.endswith('.' + kind))
                self.assertTrue(media)
                self.assertEqual(parse_catalog_upload(upload(kind, content)), example_package())

    def test_csv_rejects_unterminated_quotes_instead_of_swallowing_rows(self):
        data = template_bytes('csv')[2].decode('utf-8-sig')
        first = data.splitlines()[0]
        malformed = first + '\n1,school-broken,custom-payments,,,,,custom-first,er,junior,Title,Description,20,dbml,"unfinished\nsecond-row\n'
        with self.assertRaisesRegex(ValueError, 'прочитать CSV'):
            parse_catalog_upload(upload('csv', malformed.encode()))

    def test_csv_can_import_domain_without_exercises(self):
        rows = list(csv.reader(io.StringIO(template_bytes('csv')[2].decode('utf-8-sig'))))
        headers = rows[0]
        domain_row = rows[1]
        for index, key in enumerate(headers):
            if key in ['id', 'lab', 'level', 'title', 'description', 'minutes', 'format', 'starter', 'checklist', 'changeRequest']:
                domain_row[index] = ''
        out = io.StringIO(newline='')
        csv.writer(out).writerows([headers, domain_row])
        package = parse_catalog_upload(upload('csv', out.getvalue().encode()))
        self.assertEqual(package['domains'], example_package()['domains'])
        self.assertEqual(package['exercises'], [])

    def test_plain_canonical_package_remains_unchanged(self):
        package = example_package()
        before = json.dumps(package, ensure_ascii=False)
        self.assertEqual(parse_catalog_upload(package), package)
        self.assertEqual(json.dumps(package, ensure_ascii=False), before)

    def test_json_duplicate_fields_and_nonfinite_numbers_are_rejected(self):
        for data in [b'{"schemaVersion":1,"schemaVersion":1}', b'{"schemaVersion":NaN}']:
            with self.subTest(data=data), self.assertRaises(ValueError):
                parse_catalog_upload(upload('json', data))

    def test_invalid_upload_headers_base64_and_size_are_rejected(self):
        for value in [None, [], {'format': 'xls', 'content': ''}, {'format': 'json', 'content': '?'}, {'format': 'csv', 'content': '', 'unknown': 1}, upload('json', b' ' * (MAX_UPLOAD_BYTES + 1))]:
            with self.subTest(value_type=type(value).__name__), self.assertRaises(ValueError):
                parse_catalog_upload(value)

    def test_csv_accepts_semicolon_bom_and_multiline_unicode(self):
        rows = list(csv.reader(io.StringIO(template_bytes('csv')[2].decode('utf-8-sig'))))
        output = io.StringIO(newline='')
        csv.writer(output, delimiter=';').writerows(rows)
        self.assertEqual(parse_catalog_upload(upload('csv', output.getvalue().encode('utf-8-sig'))), example_package())

    def test_csv_requires_known_unique_columns(self):
        for data in [b'', b'id,id\na,b\n', b'unknown\nabc\n']:
            with self.subTest(data=data), self.assertRaises(ValueError):
                parse_catalog_upload(upload('csv', data))

    def test_csv_rejects_mixed_package_identifiers(self):
        rows = list(csv.reader(io.StringIO(template_bytes('csv')[2].decode('utf-8-sig'))))
        rows[2][1] = 'another-package'
        out = io.StringIO(newline='')
        csv.writer(out).writerows(rows)
        with self.assertRaisesRegex(ValueError, 'packageId'):
            parse_catalog_upload(upload('csv', out.getvalue().encode()))

    def test_csv_rejects_inconsistent_domain_metadata(self):
        rows = list(csv.reader(io.StringIO(template_bytes('csv')[2].decode('utf-8-sig'))))
        rows[2][3] = 'Другая область'
        out = io.StringIO(newline='')
        csv.writer(out).writerows(rows)
        with self.assertRaisesRegex(ValueError, 'противоречивое'):
            parse_catalog_upload(upload('csv', out.getvalue().encode()))

    def test_csv_does_not_invent_new_domain_for_builtin_task(self):
        rows = list(csv.reader(io.StringIO(template_bytes('csv')[2].decode('utf-8-sig'))))
        for row in rows[1:]:
            row[2] = 'bookstore'
            row[3:7] = ['', '', '', '']
        out = io.StringIO(newline='')
        csv.writer(out).writerows(rows)
        result = parse_catalog_upload(upload('csv', out.getvalue().encode()))
        self.assertEqual(result['domains'], [])
        self.assertEqual({row['domainId'] for row in result['exercises']}, {'bookstore'})

    def test_xlsx_rejects_formula_cells(self):
        data = workbook_bytes(lambda book: setattr(book['Exercises']['E2'], 'value', '=SUM(1,2)'))
        with self.assertRaisesRegex(ValueError, 'формулы'):
            parse_catalog_upload(upload('xlsx', data))

    def test_xlsx_rejects_unknown_sheets_and_excess_rows(self):
        for change in [lambda book: book.create_sheet('Extra'), lambda book: setattr(book['Exercises']['A103'], 'value', 'extra')]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                parse_catalog_upload(upload('xlsx', workbook_bytes(change)))

    def test_xlsx_rejects_duplicate_zip_parts(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as archive:
            archive.writestr('x.xml', '<x/>')
            archive.writestr('x.xml', '<x/>')
        with self.assertRaisesRegex(ValueError, 'повторяющиеся'):
            parse_catalog_upload(upload('xlsx', out.getvalue()))

    def test_xlsx_rejects_macro_parts_without_opening_workbook(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as archive:
            archive.writestr('xl/vbaProject.bin', b'not executable')
        with self.assertRaisesRegex(ValueError, 'Макросы'):
            parse_catalog_upload(upload('xlsx', out.getvalue()))

    def test_xlsx_rejects_document_type_declarations(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as archive:
            archive.writestr('xl/workbook.xml', '<!DOCTYPE workbook><workbook/>')
        with self.assertRaises(ValueError):
            parse_catalog_upload(upload('xlsx', out.getvalue()))

    def test_xlsx_rejects_external_relationships(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as archive:
            archive.writestr('xl/_rels/workbook.xml.rels', '<Relationships><Relationship TargetMode="External" Target="https://example.invalid/"/></Relationships>')
        with self.assertRaisesRegex(ValueError, 'Внешние связи'):
            parse_catalog_upload(upload('xlsx', out.getvalue()))

    def test_lists_can_be_json_arrays_in_spreadsheet_cells(self):
        data = workbook_bytes(lambda book: setattr(book['Domains']['D2'], 'value', '["Платёж", "Возврат"]'))
        self.assertEqual(parse_catalog_upload(upload('xlsx', data)), example_package())


if __name__ == '__main__':
    unittest.main()
