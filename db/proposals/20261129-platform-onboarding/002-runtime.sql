-- PROPOSAL ONLY. Run as the schema custodian in a disposable database.
-- cp_control_runtime is separate from normal cp_native_app; no existing role changes.
BEGIN;
CREATE ROLE cp_control_runtime NOINHERIT LOGIN;
-- Refuse installation if PUBLIC CREATE would defeat this role's no-DDL boundary.
DO $$ BEGIN IF has_schema_privilege('cp_control_runtime','public','CREATE') THEN
 RAISE EXCEPTION 'Remove reviewed inherited PUBLIC CREATE before granting control runtime'; END IF; END $$;
GRANT USAGE ON SCHEMA public,identity_security,company_control TO cp_control_runtime;
GRANT SELECT(id,email,password),INSERT(id,name,email,password) ON public."User" TO cp_control_runtime;
GRANT SELECT,INSERT ON public."Tenant",public."Organization",public."TenantMembership",public."CompanyMembership" TO cp_control_runtime;
GRANT UPDATE(status,"updatedAt") ON public."Tenant" TO cp_control_runtime;
GRANT UPDATE("isActive","updatedAt") ON public."Organization" TO cp_control_runtime;
GRANT SELECT,INSERT,UPDATE ON identity_security.session,identity_security.ceremony,identity_security.authenticator,
 identity_security.approval,identity_security.totp_factor,identity_security.code_set,identity_security.recovery_code,
 identity_security.notification TO cp_control_runtime;
GRANT SELECT ON identity_security.user_state TO cp_control_runtime;
GRANT UPDATE(verified_at,security_version) ON identity_security.user_state TO cp_control_runtime;
GRANT SELECT,INSERT ON identity_security.event,identity_security.security_receipt TO cp_control_runtime;
GRANT SELECT(id,"userId","replacedBySessionId","revokedAt") ON public."UserRefreshSession" TO cp_control_runtime;
GRANT UPDATE("revokedAt") ON public."UserRefreshSession" TO cp_control_runtime;
GRANT SELECT ON company_control.installation TO cp_control_runtime;
GRANT SELECT ON company_control.hardware_review TO cp_control_runtime;
GRANT SELECT ON company_control.schema_version TO cp_control_runtime;
GRANT USAGE ON SCHEMA security_mail TO cp_control_runtime;
GRANT SELECT,INSERT ON security_mail.attempt TO cp_control_runtime;
GRANT UPDATE(state,ses_id,accepted_at) ON security_mail.attempt TO cp_control_runtime;
GRANT SELECT ON security_mail.suppression,security_mail.feedback TO cp_control_runtime;
GRANT UPDATE(completed_at) ON company_control.installation TO cp_control_runtime;
GRANT SELECT,INSERT ON company_control.operator,company_control.owner,company_control.receipt TO cp_control_runtime;
GRANT UPDATE(version) ON company_control.operator TO cp_control_runtime;
GRANT SELECT,INSERT,UPDATE ON company_control.company,company_control.invitation,company_control.enrollment,
 company_control.session,company_control.approval,company_control.mail TO cp_control_runtime;
GRANT EXECUTE ON FUNCTION company_control.require_mfa(uuid) TO cp_control_runtime;
-- No DELETE, DDL, root authorization INSERT/UPDATE, business records, roles/grants,
-- direct required_mfa setter, or receipt mutation. Retain data on rollback.
COMMIT;
