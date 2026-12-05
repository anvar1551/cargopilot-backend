-- psql -v runtime_role=<existing application role>. Additions only; no authority provisioning.
GRANT USAGE ON SCHEMA identity_security TO :"runtime_role";
GRANT SELECT ON identity_security.user_state,identity_security.session,identity_security.ceremony,identity_security.authenticator,
 identity_security.approval,identity_security.event,identity_security.totp_factor,identity_security.code_set,
 identity_security.recovery_code,identity_security.security_receipt,identity_security.notification,identity_security.schema_version TO :"runtime_role";
GRANT INSERT ON identity_security.session,identity_security.ceremony,identity_security.authenticator,identity_security.approval,
 identity_security.event,identity_security.totp_factor,identity_security.code_set,identity_security.recovery_code,
 identity_security.security_receipt,identity_security.notification TO :"runtime_role";
GRANT UPDATE(verified_at,security_version) ON identity_security.user_state TO :"runtime_role";
GRANT UPDATE(revoked_at,recovery_attempts,business_claimed_at,business_session_id,replaced_by_session_id) ON identity_security.session TO :"runtime_role";
GRANT UPDATE(consumed_at,attempts) ON identity_security.ceremony TO :"runtime_role";
GRANT UPDATE(counter,enabled) ON identity_security.authenticator TO :"runtime_role";
GRANT UPDATE(consumed_at) ON identity_security.approval TO :"runtime_role";
GRANT UPDATE(state,confirmed_at,attempts,last_step) ON identity_security.totp_factor TO :"runtime_role";
GRANT UPDATE(acknowledged_at,revoked_at) ON identity_security.code_set TO :"runtime_role";
GRANT UPDATE(consumed_at) ON identity_security.recovery_code TO :"runtime_role";
GRANT UPDATE(state,attempts,available_at,lease_until,delivered_at,error_code) ON identity_security.notification TO :"runtime_role";
GRANT SELECT("authenticationTime","authenticationMethods","identitySecurityVersion","credentialStamp","absoluteExpiresAt","idleExpiresAt") ON public."UserRefreshSession" TO :"runtime_role";
GRANT UPDATE("authenticationTime","authenticationMethods","identitySecurityVersion","credentialStamp","absoluteExpiresAt","idleExpiresAt","expiresAt") ON public."UserRefreshSession" TO :"runtime_role";
-- Deliberately absent: DDL, policy-setting, DELETE, immutable binding/seed/digest/receipt/audit edits,
-- tenant/company authority and any new operational/financial/location grant.
