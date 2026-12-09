"""Private stdin/stdout protocol. Deletes only registered UUID/exact VersionId pairs."""
import json
import re
import sys


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def main():
    require(__debug__, 'Optimized Python is not allowed')
    import boto3
    from botocore.config import Config
    request = json.load(sys.stdin)
    client = boto3.client('s3', endpoint_url=request['endpoint'], aws_access_key_id=request['access'], aws_secret_access_key=request['secret'], region_name='us-east-1', config=Config(signature_version='s3v4', s3={'addressing_style': 'path'}, connect_timeout=3, read_timeout=5, retries={'max_attempts': 1}))
    rows = []
    for bucket in ['analyst-quarantine', 'analyst-media']:
        for page in client.get_paginator('list_object_versions').paginate(Bucket=bucket):
            for group in ['Versions', 'DeleteMarkers']:
                for item in page.get(group, []):
                    rows.append({'bucket': bucket, 'key': item['Key'], 'version': item['VersionId'], 'deleteMarker': group == 'DeleteMarkers', 'size': item.get('Size', 0)})
    if request['action'] == 'delete':
        ids = request['assetIDs']
        require(len(ids) == len(set(ids)) and all(re.fullmatch('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', item) for item in ids), 'Invalid registered UUIDs')
        existing = {(row['bucket'], row['key'], row['version']) for row in rows}
        selected = request['exactVersions']
        for row in selected:
            parts = row['key'].split('/')
            require(len(parts) >= 3 and parts[0] in ('uploads', 'verified') and parts[1] in ids, 'Refuse an unregistered object')
            require(row['version'] not in ('', 'null', None) and (row['bucket'], row['key'], row['version']) in existing, 'Refuse an unversioned or absent object')
        for bucket in ['analyst-quarantine', 'analyst-media']:
            exact = [{'Key': row['key'], 'VersionId': row['version']} for row in selected if row['bucket'] == bucket]
            for start in range(0, len(exact), 1000):
                response = client.delete_objects(Bucket=bucket, Delete={'Objects': exact[start:start + 1000], 'Quiet': True})
                require(not response.get('Errors'), 'Exact-version cleanup rejected')
        print(json.dumps({'exactVersionsDeleted': len(selected)}))
    else:
        require(request['action'] == 'read', 'Unknown S3 action')
        print(json.dumps(sorted(rows, key=lambda row: (row['bucket'], row['key'], row['version']))))


if __name__ == '__main__':
    main()
