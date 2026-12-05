-- Exact normal-target privilege PROPOSAL; not installed in this batch.
-- Disposable rehearsal substitutes only its explicitly named synthetic business role.
BEGIN;
GRANT USAGE ON SCHEMA company_control TO cp_native_app;
GRANT EXECUTE ON FUNCTION company_control.manager_context(uuid),company_control.manager_admits(uuid),company_control.manager_target(uuid,uuid),company_control.lock_manager(uuid) TO cp_native_app;
-- No appointment/policy mutation, manager publication/revocation EXECUTE, role/authority
-- provisioning, owner/root authority or history mutation is added to the business role.
COMMIT;
