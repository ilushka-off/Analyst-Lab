"""Structural validation of administrator-authored Kafka cluster starters.

Version 1 remains a legacy editor format. Version 2 is checked here without
executing its action journal; semantic refusals belong to the simulator.
"""
from __future__ import annotations

import json
import math
import re

IDENTIFIER = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,47}\Z')
V2_HINT = re.compile(r'"version"\s*:\s*2(?:[.0eE+\-]*)(?:\s*[,}])')


def _length(value):
    return len(value.encode('utf-16-le')) // 2


def _object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Повторяющееся поле JSON.')
        result[key] = value
    return result


def broker_starter_errors(source, path='starter'):
    """Return bounded public field errors, preserving historical V1 starters."""
    if not isinstance(source, str) or not source.strip():
        return []
    try:
        value = json.loads(source, object_pairs_hook=_object_pairs,
                           parse_constant=lambda _v: (_ for _ in ()).throw(ValueError('Недопустимое число JSON.')))
    except (ValueError, RecursionError, UnicodeError):
        # A legacy starter can deliberately be an incomplete document. A V2
        # declaration must not bypass structural checks through invalid JSON.
        return [{'path': path, 'message': 'Kafka V2: некорректный JSON или повторяющиеся поля.'}] if V2_HINT.search(source) else []
    if not isinstance(value, dict):
        return []
    version = value.get('version')
    if type(version) in (int, float) and version == 1:
        return []
    if version is None:
        return []
    if type(version) not in (int, float) or version != 2:
        return [{'path': path + '.version', 'message': 'Поддерживаются версии сценария 1 и 2.'}]
    errors = []

    def error(where, message):
        if len(errors) < 80:
            errors.append({'path': where, 'message': 'Kafka V2: ' + message})

    def obj(item, where, allowed, required=()):
        if not isinstance(item, dict):
            error(where, 'ожидается объект.'); return {}
        for key in item:
            if key not in allowed:
                error(where + '.' + key, 'неизвестное поле.')
        for key in sorted(required):
            if key not in item:
                error(where + '.' + key, 'обязательное поле отсутствует.')
        return item

    def identifier(item, where):
        if not isinstance(item, str) or not IDENTIFIER.fullmatch(item):
            error(where, 'идентификатор до 48 символов: латиница, цифры, точка, дефис или подчёркивание.')
            return None
        return item

    def integer(item, where, low, high):
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            error(where, f'ожидается целое число {low}–{high}.'); return None
        try:
            valid = math.isfinite(item) and item == int(item) and low <= item <= high
        except (OverflowError, ValueError):
            valid = False
        if not valid:
            error(where, f'ожидается целое число {low}–{high}.'); return None
        return int(item)

    def array(item, where, low, high):
        if not isinstance(item, list) or not low <= len(item) <= high:
            error(where, f'ожидается список из {low}–{high} элементов.'); return []
        return item

    nodes = 0
    def bounded(item, where, depth=0):
        nonlocal nodes
        nodes += 1
        if nodes > 18000 or depth > 12:
            raise ValueError('структура слишком сложная.')
        if isinstance(item, float) and not math.isfinite(item):
            raise ValueError('недопустимое число.')
        if isinstance(item, int):
            try:
                if not math.isfinite(float(item)): raise ValueError('недопустимое число.')
            except OverflowError: raise ValueError('недопустимое число.') from None
        if isinstance(item, dict):
            for key, child in item.items(): bounded(child, where + '.' + key, depth + 1)
        elif isinstance(item, list):
            for index, child in enumerate(item): bounded(child, f'{where}[{index}]', depth + 1)

    try:
        bounded(value, path)
        raw = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        if _length(source) > 100000 or _length(raw) > 100000:
            error(path, 'сценарий превышает 100000 символов.')
    except (ValueError, UnicodeError, RecursionError) as exc:
        return [{'path': path, 'message': 'Kafka V2: ' + str(exc)[:160]}]
    obj(value, path, {'version', 'broker', 'config', 'actions'}, ('broker', 'config', 'actions'))
    if value.get('broker') != 'kafka':
        error(path + '.broker', 'версия 2 поддерживает только kafka.')
    cpath = path + '.config'
    fields = {'topic', 'partitions', 'consumers', 'brokers', 'replicationFactor', 'minInSyncReplicas', 'acks'}
    config = obj(value.get('config'), cpath, fields, fields)
    identifier(config.get('topic'), cpath + '.topic')
    partitions = integer(config.get('partitions'), cpath + '.partitions', 1, 8)
    brokers = array(config.get('brokers'), cpath + '.brokers', 1, 8)
    ids = [identifier(item, f'{cpath}.brokers[{i}]') for i, item in enumerate(brokers)]
    if len(set(item for item in ids if item is not None)) != len([item for item in ids if item is not None]):
        error(cpath + '.brokers', 'идентификаторы брокеров должны быть уникальными.')
    integer(config.get('replicationFactor'), cpath + '.replicationFactor', 1, max(len(brokers), 1))
    integer(config.get('minInSyncReplicas'), cpath + '.minInSyncReplicas', 1, 8)
    acks = config.get('acks')
    if not (acks == 'all' or type(acks) in (int, float) and acks in (0, 1)):
        error(cpath + '.acks', 'ожидается 0, 1 или "all".')
    consumers = array(config.get('consumers'), cpath + '.consumers', 1, 8)
    consumer_ids = []
    for i, consumer in enumerate(consumers):
        p = f'{cpath}.consumers[{i}]'; consumer = obj(consumer, p, {'id', 'group'}, ('id', 'group'))
        consumer_ids.append(identifier(consumer.get('id'), p + '.id')); identifier(consumer.get('group'), p + '.group')
    if len(set(item for item in consumer_ids if item is not None)) != len([item for item in consumer_ids if item is not None]):
        error(cpath + '.consumers', 'идентификаторы потребителей должны быть уникальными.')
    publishes = 0
    allowed = {'publish', 'poll', 'process', 'commit', 'crash', 'join', 'broker-down', 'broker-up', 'replicate'}
    for i, action in enumerate(array(value.get('actions'), path + '.actions', 0, 256)):
        p = f'{path}.actions[{i}]'; action = obj(action, p, {'type', 'consumer', 'eventId', 'key', 'payload', 'partition', 'broker'}, ('type',))
        kind = action.get('type')
        if not isinstance(kind, str) or kind not in allowed:
            error(p + '.type', 'действие не поддерживается.'); continue
        permitted = {'type', 'eventId', 'payload', 'key', 'partition'} if kind == 'publish' else ({'type', 'broker', 'partition'} if kind == 'replicate' else ({'type', 'broker'} if kind in {'broker-down', 'broker-up'} else {'type', 'consumer', 'partition'} if kind == 'poll' else {'type', 'consumer'}))
        for key in action:
            if key not in permitted: error(p + '.' + key, 'поле не относится к этому действию.')
        if kind == 'publish':
            publishes += 1
            if 'eventId' in action: identifier(action['eventId'], p + '.eventId')
            key = action.get('key', '')
            if not isinstance(key, str) or _length(key) > 80 or any(ord(char) < 32 and char not in '\t\n\r' for char in key):
                error(p + '.key', 'ожидается строка до 80 символов.')
            # Compact Python JSON is a conservative length check for numeric
            # payload representations near the boundary; no JS is executed here.
            payload = json.dumps(action.get('payload', ''), ensure_ascii=False, separators=(',', ':'), allow_nan=False)
            if _length(payload) > 2048: error(p + '.payload', 'сообщение превышает 2048 символов.')
        elif kind in {'broker-down', 'broker-up', 'replicate'}:
            identifier(action.get('broker'), p + '.broker')
        else:
            identifier(action.get('consumer'), p + '.consumer')
        if 'partition' in action:
            integer(action['partition'], p + '.partition', 0, (partitions or 1) - 1)
    if publishes > 128: error(path + '.actions', 'допускается до 128 публикаций.')
    return errors
