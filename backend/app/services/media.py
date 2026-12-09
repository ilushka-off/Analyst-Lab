"""Bearer media API with explicit cookie-capable binary GET/HEAD delivery."""
from __future__ import annotations
from app.db.repositories.media import MediaRepository
from app.db.repositories.learning import LearningRepository
from pathlib import PurePath
import re
import secrets
import uuid
from urllib.parse import quote
from fastapi import Request
from starlette.responses import Response
from app.services.accounts import rate_limit
from app.services.identity import require_staff, require_user, require_navigation_user
from app.core.http import APIError, PRIVATE_HEADERS, now_ms, read_json, reply, same_origin
from app.services.learning import lesson_lock
from app.media.config import ALLOWED_TYPES, MAX_DOCUMENT_BYTES, MAX_VIDEO_BYTES, MAX_LESSON_FILES, limits
from app.storages.s3 import StorageError
UUID = re.compile('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\\Z')
ERRORS = {'invalid_file': 'Формат файла не прошёл проверку.', 'active_pdf': 'PDF содержит активное содержимое. Сохраните безопасную копию без сценариев и вложений.', 'encrypted_pdf': 'Зашифрованный PDF не поддерживается.', 'size_mismatch': 'Размер загруженного файла отличается от заявленного.', 'video_invalid': 'Не удалось прочитать видео. Используйте MP4 или WebM с видеодорожкой.', 'validator_unavailable': 'Проверка этого формата временно недоступна.', 'malware': 'Файл отклонён проверкой безопасности.', 'scan_unavailable': 'Проверка безопасности временно недоступна.', 'scan_database_stale': 'Проверка безопасности ожидает обновления антивирусной базы.', 'scan_limit_exceeded': 'Файл нельзя полностью проверить в установленных пределах.', 'scan_encrypted': 'Зашифрованное содержимое нельзя полностью проверить.', 'transcode_failed': 'Не удалось подготовить видео для просмотра. Попробуйте другой файл.', 'transcode_limit_exceeded': 'Видео превышает пределы обработки. Сократите длительность или размер.', 'transcoder_unavailable': 'Обработка видео временно недоступна.', 'upload_expired': 'Срок загрузки истёк. Добавьте файл ещё раз.', 'processing_failed': 'Не удалось обработать файл. Добавьте его ещё раз.', 'access_revoked': 'Публикация отменена: права загрузившего пользователя изменились.'}

def identifier(value):
    if not isinstance(value, str) or not UUID.fullmatch(value):
        raise APIError(404, 'Материал не найден.')
    return value

def store_for(request):
    store = getattr(request.app.state, 'media_store', None)
    if store is None or not store.settings.enabled:
        raise APIError(503, 'Хранилище материалов временно недоступно.')
    return store

def lesson_access(db, lesson_id, user, *, write=False, lock=False):
    repository = LearningRepository(db)
    if lock:
        repository.lock_access(shared=True)
    row = repository.accessible_lesson(lesson_id, user, write=write, lock=lock)
    if not row:
        raise APIError(404, 'Материал не найден или недоступен.')
    return row

def asset_view(row):
    ready = row['status'] == 'ready'
    source_url = '/api/media/' + row['id'] + '/content'
    playback = {'kind': 'hls', 'url': '/api/media/' + row['id'] + '/hls/master.m3u8'} if ready and row['kind'] == 'video' and row.get('hls_generation') else {'kind': 'file', 'url': source_url} if ready and row['kind'] == 'video' else None
    return {'id': row['id'], 'lessonId': row['lesson_id'], 'name': row['name'], 'kind': row['kind'], 'mimeType': row['mime_type'], 'size': row['verified_size'] if ready else row['expected_size'], 'status': row['status'], 'createdAt': row['created_at'], 'updatedAt': row['updated_at'], 'contentUrl': source_url if ready else None, 'playback': playback, 'processingPhase': row.get('processing_phase'), 'scanStatus': row.get('scan_status', 'legacy'), 'durationMs': row.get('duration_ms'), 'error': ERRORS.get(row.get('error_code'), ERRORS['processing_failed']) if row['status'] == 'rejected' else None}

def upload_input(value):
    name = value.get('name')
    if not isinstance(name, str) or not name.strip() or len(name) > 180 or re.search('[\\x00-\\x1f\\x7f-\\x9f/\\\\]', name):
        raise APIError(400, 'Укажите имя файла до 180 символов без пути и управляющих символов.')
    name = name.strip()
    extension = PurePath(name).suffix.lower()
    definition = ALLOWED_TYPES.get(extension)
    if definition is None:
        raise APIError(400, 'Поддерживаются PDF, TXT, MD, MP4 и WebM.')
    mime, kind = definition
    declared = value.get('mimeType', '')
    aliases = {mime, '', 'application/octet-stream'} | ({'text/plain'} if extension == '.md' else set())
    if not isinstance(declared, str) or declared.lower() not in aliases:
        raise APIError(400, 'Тип файла не соответствует его расширению.')
    size = value.get('size')
    maximum = MAX_VIDEO_BYTES if kind == 'video' else MAX_DOCUMENT_BYTES
    if type(size) is not int or not 1 <= size <= maximum:
        raise APIError(400, 'Файл превышает допустимый размер или пуст.')
    return (name, mime, kind, size)

def content_disposition(name, download):
    extension = PurePath(name).suffix.lower()
    fallback = 'lesson-media' + extension
    return ('attachment' if download else 'inline') + '; filename="' + fallback + '"; filename*=UTF-8\'\'' + quote(name, safe='')

class MediaService:

    def __init__(self, repository, store):
        self.repository = repository
        self.store = store

    def store_for(self):
        if self.store is None or not self.store.settings.enabled:
            raise APIError(503, 'Хранилище материалов временно недоступно.')
        return self.store

    def list_assets(self, request: Request, lesson_id: str):
        db = self.repository.database
        identifier(lesson_id)
        user = require_user(request, db)
        lesson_access(db, lesson_id, user)
        self.store_for()
        rows = self.repository.list_lesson_assets(lesson_id, user['role'])
        return reply({'assets': [asset_view(row) for row in rows], 'limits': limits()})

    def create_upload(self, request: Request, value):
        db = self.repository.database
        same_origin(request)
        lesson_id = identifier(value.get('lessonId'))
        name, mime, kind, size = upload_input(value)
        now = now_ms(request)
        store = self.store_for()
        with db.transaction():
            lesson_lock(db, lesson_id)
            user = require_staff(request, db, now=now, lock=True)
            lesson_access(db, lesson_id, user, write=True, lock=True)
            self.repository.lock_owner_scope('analyst:media-owner:' + user['id'])
            rate_limit(db, 'media-upload', user['id'], 30, 60000, now)
            self.repository.expire_owner_uploads(now, user['id'], lesson_id, now)
            active = self.repository.owner_usage(user['id'])
            count = self.repository.lesson_usage(lesson_id)['count']
            if active['pending'] >= 20 or count >= MAX_LESSON_FILES or active['bytes'] + size > 2 * 1024 ** 3:
                raise APIError(429, 'Достигнут лимит материалов. Удалите ненужные файлы или дождитесь обработки.')
            asset_id = str(uuid.uuid4())
            key = 'uploads/' + asset_id + '/' + uuid.uuid4().hex
            try:
                upload = store.create_post(key, mime, size)
            except StorageError:
                raise APIError(503, 'Не удалось подготовить загрузку. Повторите позже.') from None
            self.repository.insert_upload(asset_id, lesson_id, user['id'], name, kind, mime, size, key, now, now, now + 15 * 60000)
        return reply({'id': asset_id, 'upload': upload}, 201)

    def complete_upload(self, request: Request, asset_id: str):
        db = self.repository.database
        identifier(asset_id)
        same_origin(request)
        now = now_ms(request)
        store = self.store_for()
        with db.transaction():
            initial = self.repository.asset_lesson(asset_id)
            if not initial:
                raise APIError(404, 'Материал не найден.')
            lesson_lock(db, initial['lesson_id'])
            user = require_staff(request, db, now=now, lock=True)
            lesson_access(db, initial['lesson_id'], user, write=True, lock=True)
            row = self.repository.lock_asset(asset_id)
            if row['deleted_at'] is not None:
                raise APIError(404, 'Материал не найден.')
            if row['status'] in {'processing', 'ready'}:
                return reply({'asset': asset_view(row)})
            if row['status'] != 'pending_upload' or row['expires_at'] <= now:
                raise APIError(409, 'Срок загрузки истёк или файл уже отклонён. Добавьте файл ещё раз.')
            try:
                head = store.head(row['upload_key'])
            except StorageError as error:
                raise APIError(409 if error.code == 'missing' else 503, 'Передайте файл целиком и повторите завершение загрузки.' if error.code == 'missing' else 'Хранилище временно недоступно.') from None
            if head['size'] != row['expected_size'] or head['contentType'] != row['mime_type']:
                raise APIError(400, 'Размер или тип переданного файла отличается от заявленного.')
            self.repository.pin_upload(head['version'], now, asset_id)
            self.repository.enqueue_upload(str(uuid.uuid4()), asset_id, now, now, now)
            row = self.repository.find_asset(asset_id)
            return reply({'asset': asset_view(row)}, 202)

    def delete_asset(self, request: Request, asset_id: str):
        db = self.repository.database
        identifier(asset_id)
        same_origin(request)
        now = now_ms(request)
        with db.transaction():
            initial = self.repository.asset_lesson(asset_id)
            if not initial:
                raise APIError(404, 'Материал не найден.')
            lesson_lock(db, initial['lesson_id'])
            user = require_staff(request, db, now=now, lock=True)
            lesson_access(db, initial['lesson_id'], user, write=True, lock=True)
            row = self.repository.lock_asset(asset_id)
            self.repository.soft_delete_asset(now, now, asset_id)
            self.repository.cancel_asset_jobs(now, asset_id)
            return reply({'deleted': True})

    def content(self, request: Request, asset_id: str):
        db = self.repository.database
        identifier(asset_id)
        with db.transaction():
            LearningRepository(db).lock_access(shared=True)
            user = require_navigation_user(request, db, lock=True)
            row = self.repository.share_asset(asset_id)
            if not row or row['status'] != 'ready' or row['deleted_at'] is not None:
                raise APIError(404, 'Материал не найден или недоступен.')
            lesson_access(db, row['lesson_id'], user, lock=True)
            store = self.store_for()
            relay = request.headers.getlist('x-analyst-media-relay')
            if len(relay) != 1 or not secrets.compare_digest(relay[0].encode('utf-8'), store.settings.relay_token.encode('utf-8')):
                raise APIError(404, 'Материал не найден или недоступен.')
            ranges = request.headers.getlist('range')
            if len(ranges) > 1:
                raise APIError(416, 'Укажите один диапазон файла.', {'size': row['verified_size']})
            if ranges:
                match = re.fullmatch('bytes=(\\d{0,18})-(\\d{0,18})', ranges[0])
                size = row['verified_size']
                valid = bool(match and any(match.groups()))
                if valid:
                    first, last = match.groups()
                    valid = not first and int(last) > 0 or (bool(first) and int(first) < size and (not last or int(last) >= int(first)))
                if not valid:
                    return Response(status_code=416, headers={**PRIVATE_HEADERS, 'Content-Range': f'bytes */{size}'})
            try:
                head = store.head(row['object_key'], quarantine=False, version=row['object_version'])
                if head['size'] != row['verified_size'] or head['version'] != row['object_version']:
                    raise StorageError('size_mismatch')
                disposition = content_disposition(row['name'], request.query_params.get('download') == '1')
                redirect = store.internal_redirect(row['object_key'], row['object_version'], head=request.method == 'HEAD', mime_type=row['mime_type'], disposition=disposition)
            except StorageError:
                raise APIError(503, 'Материал временно недоступен. Повторите позже.') from None
            return Response(status_code=200, headers={**PRIVATE_HEADERS, 'X-Accel-Redirect': redirect, 'Content-Type': row['mime_type'], 'Content-Disposition': disposition, 'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'self'", 'Accept-Ranges': 'bytes'})

    def hls_content(self, request: Request, asset_id: str, path: str):
        db = self.repository.database
        identifier(asset_id)
        if b'%' in request.scope.get('raw_path', b''):
            raise APIError(404, 'Материал не найден или недоступен.')
        with db.transaction():
            LearningRepository(db).lock_access(shared=True)
            user = require_navigation_user(request, db, lock=True)
            asset = self.repository.share_asset(asset_id)
            if not asset or asset['status'] != 'ready' or asset['deleted_at'] is not None or (not asset['hls_generation']) or (asset['scan_status'] != 'clean'):
                raise APIError(404, 'Материал не найден или недоступен.')
            lesson_access(db, asset['lesson_id'], user, lock=True)
            store = self.store_for()
            relay = request.headers.getlist('x-analyst-media-relay')
            if len(relay) != 1 or not secrets.compare_digest(relay[0].encode('utf-8'), store.settings.relay_token.encode('utf-8')):
                raise APIError(404, 'Материал не найден или недоступен.')
            if path == 'master.m3u8':
                relative = path
            else:
                pieces = path.split('/', 1)
                if len(pieces) != 2 or pieces[0] != asset['hls_generation'] or (not re.fullmatch('v\\d{1,4}/(?:index\\.m3u8|seg\\d{6}\\.ts)', pieces[1])):
                    raise APIError(404, 'Материал не найден или недоступен.')
                relative = pieces[1]
            row = self.repository.find_rendition(asset_id, asset['hls_generation'], relative)
            if not row:
                raise APIError(404, 'Материал не найден или недоступен.')
            ranges = request.headers.getlist('range')
            if len(ranges) > 1:
                raise APIError(416, 'Укажите один диапазон файла.')
            if ranges:
                match = re.fullmatch('bytes=(\\d{0,18})-(\\d{0,18})', ranges[0])
                valid = bool(match and any(match.groups()))
                if valid:
                    first, last = match.groups()
                    valid = not first and int(last) > 0 or (bool(first) and int(first) < row['size'] and (not last or int(last) >= int(first)))
                if not valid:
                    return Response(status_code=416, headers={**PRIVATE_HEADERS, 'Content-Range': f"bytes */{row['size']}"})
            try:
                head = store.head(row['object_key'], quarantine=False, version=row['object_version'])
                if head['size'] != row['size'] or head['version'] != row['object_version']:
                    raise StorageError('size_mismatch')
                disposition = 'inline; filename="' + relative.rsplit('/', 1)[-1] + '"'
                redirect = store.internal_redirect(row['object_key'], row['object_version'], head=request.method == 'HEAD', mime_type=row['mime_type'], disposition=disposition)
            except StorageError:
                raise APIError(503, 'Материал временно недоступен. Повторите позже.') from None
            return Response(status_code=200, headers={**PRIVATE_HEADERS, 'X-Accel-Redirect': redirect, 'Content-Type': row['mime_type'], 'Content-Disposition': disposition, 'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'self'", 'Accept-Ranges': 'bytes'})
