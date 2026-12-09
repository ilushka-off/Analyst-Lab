#!/bin/sh
# One-off provisioning. Root credentials stay in this container and MinIO only.
set -eu
umask 077
for value in "${MINIO_ROOT_USER:?}" "${MINIO_ROOT_PASSWORD:?}" "${S3_ACCESS_KEY_ID:?}" "${S3_SECRET_ACCESS_KEY:?}"; do
  case "$value" in *[!A-Za-z0-9_-]*|'') echo "Use URL-safe generated storage credentials." >&2; exit 1;; esac
  [ "${#value}" -ge 16 ] || { echo "Storage credentials must be at least 16 characters." >&2; exit 1; }
done
[ "${#MINIO_ROOT_PASSWORD}" -ge 32 ] && [ "${#S3_SECRET_ACCESS_KEY}" -ge 32 ] || { echo "Storage secrets must be at least 32 characters." >&2; exit 1; }
[ "$MINIO_ROOT_USER" != "$S3_ACCESS_KEY_ID" ] && [ "$MINIO_ROOT_PASSWORD" != "$S3_SECRET_ACCESS_KEY" ] || { echo "Root and application storage credentials must differ." >&2; exit 1; }
export MC_CONFIG_DIR=/tmp/storage-client
mkdir -p "$MC_CONFIG_DIR"
export MC_HOST_local="http://${MINIO_ROOT_USER}:${MINIO_ROOT_PASSWORD}@minio:9000"
for bucket in analyst-quarantine analyst-media; do
  mc mb --ignore-existing "local/$bucket" >/dev/null
  mc anonymous set none "local/$bucket" >/dev/null
  mc version enable "local/$bucket" >/dev/null
done
# The same exact-key/version permissions are used by native localhost setup.
cat > /tmp/analyst-media-policy.json <<'JSON'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket","s3:ListBucketVersions"],"Resource":["arn:aws:s3:::analyst-quarantine","arn:aws:s3:::analyst-media"]},{"Effect":"Allow","Action":["s3:GetObject","s3:GetObjectVersion","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],"Resource":["arn:aws:s3:::analyst-quarantine/*","arn:aws:s3:::analyst-media/*"]}]}
JSON
printf '%s\n%s\n' "$S3_ACCESS_KEY_ID" "$S3_SECRET_ACCESS_KEY" | mc admin user add local >/dev/null
mc admin policy create local analyst-media /tmp/analyst-media-policy.json >/dev/null
mc admin policy attach local analyst-media --user "$S3_ACCESS_KEY_ID" >/dev/null
mc ilm import local/analyst-quarantine >/dev/null <<'JSON'
{"Rules":[{"ID":"quarantine-safety-net","Status":"Enabled","Filter":{"Prefix":""},"Expiration":{"Days":1},"NoncurrentVersionExpiration":{"NoncurrentDays":1},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":1}}]}
JSON
echo "Private versioned lesson buckets and scoped application principal ready"
