-- Proposed deployment migration; validate only in disposable databases.
BEGIN;
-- PROPOSAL ONLY. Apply to an empty, positively identified disposable database.
-- Separate schema, not a Prisma migration; no existing identity is backfilled.
CREATE SCHEMA identity_security;
CREATE TABLE identity_security.user_state (
 user_id uuid PRIMARY KEY REFERENCES public."User"(id), email text NOT NULL,
 verified_at timestamptz, security_version integer NOT NULL DEFAULT 1 CHECK(security_version>0)
);
CREATE TABLE identity_security.session (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES identity_security.user_state,
 digest text UNIQUE NOT NULL, version integer NOT NULL,
 stage text NOT NULL CHECK(stage IN ('enrollment','primary','identity')),
 primary_at timestamptz NOT NULL DEFAULT now(), mfa_at timestamptz,
 expires_at timestamptz NOT NULL, revoked_at timestamptz,
 UNIQUE(id,user_id)
);
CREATE INDEX ON identity_security.session(user_id);
CREATE TABLE identity_security.ceremony (
 id uuid PRIMARY KEY, user_id uuid NOT NULL, session_id uuid NOT NULL, version integer NOT NULL,
 purpose text NOT NULL CHECK(purpose IN ('email.verify.v1','passkey.enroll.v1','passkey.login.v1','sandbox.confirm.v1')),
 challenge text NOT NULL, binding jsonb NOT NULL DEFAULT '{}',
 expires_at timestamptz NOT NULL, consumed_at timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);
CREATE INDEX ON identity_security.ceremony(session_id,purpose);
CREATE TABLE identity_security.authenticator (
 id text PRIMARY KEY, user_id uuid NOT NULL REFERENCES identity_security.user_state,
 public_key bytea NOT NULL, counter bigint NOT NULL CHECK(counter>=0), rp text NOT NULL,
 transports jsonb NOT NULL, enabled boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,user_id)
);
CREATE INDEX ON identity_security.authenticator(user_id);

CREATE TABLE identity_security.approval (
 id uuid PRIMARY KEY, user_id uuid NOT NULL, session_id uuid NOT NULL,
 version integer NOT NULL, purpose text NOT NULL CHECK(purpose='sandbox.confirm.v1'),
 fingerprint text NOT NULL, context_id uuid NOT NULL, expires_at timestamptz NOT NULL,
 consumed_at timestamptz,
 FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);

CREATE TABLE identity_security.event (
 id uuid PRIMARY KEY, user_id uuid REFERENCES identity_security.user_state,
 session_id uuid, kind text NOT NULL CHECK(kind IN
 ('session.started','session.closed','email.prepared','email.verified','passkey.enrolled',
 'passkey.authenticated','proof.rejected','approval.issued','command.completed','security.invalidated')),
 reference_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);
-- Provision this NOINHERIT runtime role separately, only in the fixture database.












-- No business-table privileges, authority provisioning, DDL, audit/receipt UPDATE or DELETE.

-- Additive PROPOSAL, applied only after proposal.sql in disposable PostgreSQL.
ALTER TABLE identity_security.user_state ADD COLUMN required_mfa boolean NOT NULL DEFAULT false;
ALTER TABLE identity_security.session DROP CONSTRAINT session_stage_check;
ALTER TABLE identity_security.session ADD CONSTRAINT session_stage_check CHECK(stage IN('enrollment','primary','identity','recovery'));
ALTER TABLE identity_security.session ADD COLUMN credential_stamp text NOT NULL;
ALTER TABLE identity_security.session ADD COLUMN recovery_attempts integer NOT NULL DEFAULT 0 CHECK(recovery_attempts BETWEEN 0 AND 5);
ALTER TABLE identity_security.ceremony DROP CONSTRAINT ceremony_purpose_check;
ALTER TABLE identity_security.ceremony ADD CONSTRAINT ceremony_purpose_check CHECK(purpose IN
 ('email.verify.v1','passkey.enroll.v1','passkey.login.v1','sandbox.confirm.v1','security.manage.v1','totp.login.v1'));
ALTER TABLE identity_security.approval DROP CONSTRAINT approval_purpose_check;
ALTER TABLE identity_security.approval ADD CONSTRAINT approval_purpose_check CHECK(purpose IN('sandbox.confirm.v1','security.manage.v1'));
ALTER TABLE identity_security.approval ALTER COLUMN context_id DROP NOT NULL;
ALTER TABLE identity_security.approval ADD CHECK((purpose='sandbox.confirm.v1' AND context_id IS NOT NULL) OR (purpose='security.manage.v1' AND context_id IS NULL));
ALTER TABLE identity_security.event DROP CONSTRAINT event_kind_check;
ALTER TABLE identity_security.event ADD CONSTRAINT event_kind_check CHECK(kind IN
 ('session.started','session.closed','email.prepared','email.verified','passkey.enrolled','passkey.authenticated',
 'proof.rejected','approval.issued','command.completed','security.invalidated','totp.pending','factor.changed',
 'totp.authenticated','codes.generated','codes.acknowledged','recovery.started','recovery.completed'));
CREATE TABLE identity_security.totp_factor (
 id uuid PRIMARY KEY, user_id uuid NOT NULL, session_id uuid NOT NULL, version integer NOT NULL,
 key_version text NOT NULL, encrypted_seed text NOT NULL, state text NOT NULL CHECK(state IN('pending','active','retired')),
 expires_at timestamptz NOT NULL, confirmed_at timestamptz, attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 last_step bigint NOT NULL DEFAULT -1, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);
CREATE INDEX ON identity_security.totp_factor(user_id,state);
CREATE TABLE identity_security.code_set (
 id uuid PRIMARY KEY, user_id uuid NOT NULL, session_id uuid NOT NULL, version integer NOT NULL,
 key_version text NOT NULL, acknowledged_at timestamptz, revoked_at timestamptz,
 acknowledge_by timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,user_id), FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);
CREATE TABLE identity_security.recovery_code (
 id uuid PRIMARY KEY, set_id uuid NOT NULL, user_id uuid NOT NULL, digest text NOT NULL UNIQUE,
 consumed_at timestamptz, FOREIGN KEY(set_id,user_id) REFERENCES identity_security.code_set(id,user_id)
);
CREATE TABLE identity_security.security_receipt (
 operation_id uuid PRIMARY KEY, user_id uuid NOT NULL, session_id uuid NOT NULL,
 fingerprint text NOT NULL, kind text NOT NULL CHECK(kind IN('totp.add','factor.remove','codes.regenerate','recovery.start','recovery.finish')),
 result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);
CREATE TABLE identity_security.notification (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES identity_security.user_state,
 kind text NOT NULL CHECK(kind IN('factor.changed','codes.regenerated','recovery.started','recovery.completed')),
 reference_id uuid NOT NULL, recipient text NOT NULL,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','sending','delivered-to-test-sink','failed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 available_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz, delivered_at timestamptz,
 error_code text CHECK(error_code='DELIVERY_UNCONFIRMED'), created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(user_id,kind,reference_id)
);
CREATE INDEX ON identity_security.notification(state,available_at);








-- No key material, policy-setting, credential-stamp, receipt/audit edit, business or authority privileges.

ALTER TABLE identity_security.session ADD COLUMN methods text[] NOT NULL DEFAULT ARRAY['pwd'];
ALTER TABLE identity_security.session ADD COLUMN selected_membership uuid;
ALTER TABLE identity_security.session ADD COLUMN business_claimed_at timestamptz;
ALTER TABLE identity_security.session ADD COLUMN business_session_id uuid;

COMMIT;
