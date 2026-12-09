-- Opaque API access tokens. Existing users, credentials, parent sessions and
-- coursework remain unchanged. Only SHA-256 token hashes are persisted.
CREATE TABLE account_access_tokens (
    token_hash TEXT PRIMARY KEY NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    parent_session_hash TEXT NOT NULL REFERENCES account_sessions(token_hash) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    CONSTRAINT account_access_tokens_lifetime_check CHECK (expires_at > created_at AND expires_at <= created_at + 900000)
);
CREATE INDEX account_access_tokens_parent_idx ON account_access_tokens(parent_session_hash, created_at, token_hash);
CREATE INDEX account_access_tokens_expiry_idx ON account_access_tokens(expires_at);
