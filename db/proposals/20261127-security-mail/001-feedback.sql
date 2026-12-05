-- Proposal only. Apply as schema owner to disposable PostgreSQL first.
-- psql variables runtime_role and mail_feedback_role must name existing, separately scoped roles.
\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA security_mail;
REVOKE ALL ON SCHEMA security_mail FROM PUBLIC;
CREATE TABLE security_mail.attempt(
 id uuid PRIMARY KEY,recipient text NOT NULL CHECK(recipient=lower(recipient) AND length(recipient)<=254),
 state text NOT NULL CHECK(state IN('uncertain','accepted','suppressed')),
 ses_id text UNIQUE CHECK(length(ses_id)<=200),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),accepted_at timestamptz,
 CHECK((state='accepted')=(ses_id IS NOT NULL AND accepted_at IS NOT NULL))
);
CREATE TABLE security_mail.feedback(
 id uuid PRIMARY KEY,attempt_id uuid NOT NULL REFERENCES security_mail.attempt(id),
 kind text NOT NULL CHECK(kind IN('delivery','hard-bounce','soft-bounce','complaint')),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON security_mail.feedback(attempt_id,recorded_at);
CREATE TABLE security_mail.suppression(
 recipient text PRIMARY KEY CHECK(recipient=lower(recipient) AND length(recipient)<=254),
 reason text NOT NULL CHECK(reason IN('hard-bounce','complaint')),created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION security_mail.append_only() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN RAISE EXCEPTION 'Mail feedback is append-only'; END $$;
CREATE TRIGGER feedback_append_only BEFORE UPDATE OR DELETE ON security_mail.feedback FOR EACH ROW EXECUTE FUNCTION security_mail.append_only();
REVOKE ALL ON ALL TABLES IN SCHEMA security_mail FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA security_mail FROM PUBLIC;
GRANT USAGE ON SCHEMA security_mail TO :"runtime_role",:"mail_feedback_role";
GRANT SELECT,INSERT ON security_mail.attempt TO :"runtime_role";
GRANT UPDATE(state,ses_id,accepted_at) ON security_mail.attempt TO :"runtime_role";
GRANT SELECT ON security_mail.suppression TO :"runtime_role";
GRANT SELECT ON security_mail.attempt TO :"mail_feedback_role";
GRANT SELECT,INSERT ON security_mail.feedback,security_mail.suppression TO :"mail_feedback_role";
GRANT UPDATE(reason) ON security_mail.suppression TO :"mail_feedback_role";
COMMIT;
