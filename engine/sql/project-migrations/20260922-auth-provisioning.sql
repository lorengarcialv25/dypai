-- PROJECT database migration. Never run against the control-plane database.
-- Keep receipts after user deletion: a retried request must not recreate an account.
CREATE TABLE IF NOT EXISTS system.auth_provisioning_requests (
    request_key TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
REVOKE ALL ON system.auth_provisioning_requests FROM PUBLIC;
