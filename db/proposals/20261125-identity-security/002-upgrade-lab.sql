-- Upgrade from the prior disposable foundation. No session is silently promoted.
BEGIN;
ALTER TABLE identity_security.session ADD COLUMN IF NOT EXISTS methods text[] NOT NULL DEFAULT ARRAY['pwd'];
ALTER TABLE identity_security.session ADD COLUMN IF NOT EXISTS selected_membership uuid;
ALTER TABLE identity_security.session ADD COLUMN IF NOT EXISTS business_claimed_at timestamptz;
ALTER TABLE identity_security.session ADD COLUMN IF NOT EXISTS business_session_id uuid;
UPDATE identity_security.session SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
COMMIT;
