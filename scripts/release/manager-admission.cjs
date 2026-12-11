'use strict';

const assert = require('node:assert/strict');
const { Client } = require('pg');

async function main() {
  const role = 'cp_native_app';
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows: [authority] } = await client.query(`
      SELECT current_user = $1 AND session_user = $1 AS api,
        NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls) AS restricted,
        NOT has_schema_privilege('public', 'CREATE') AND
          NOT has_database_privilege(current_database(), 'CREATE') AS no_ddl,
        pg_has_role(pg_get_userbyid(d.datdba), 'USAGE') AS is_owner
      FROM pg_roles CROSS JOIN pg_database d
      WHERE rolname = current_user AND datname = current_database()
    `, [role]);
    assert.deepEqual(authority, { api: true, restricted: true, no_ddl: true, is_owner: false });
    for (const name of ['manager_context(uuid)', 'manager_admits(uuid)', 'manager_target(uuid,uuid)', 'lock_manager(uuid)']) {
      const qualified = 'company_control.' + name;
      const { rows: [grant] } = await client.query(`
        SELECT to_regprocedure($1) IS NOT NULL AS installed,
          has_schema_privilege('company_control', 'USAGE') AND
          has_function_privilege(to_regprocedure($1), 'EXECUTE') AS callable
      `, [qualified]);
      assert(grant.installed && grant.callable, `Missing admission function or runtime grant: ${qualified}`);
    }
    const { rows: [excess] } = await client.query(`
      SELECT has_table_privilege('company_control.manager_appointment', 'UPDATE') AS update_appointment,
        has_function_privilege('company_control.accept_manager(uuid,uuid)', 'EXECUTE') AS accept_appointment,
        has_function_privilege('company_control.revoke_manager(uuid,uuid,uuid)', 'EXECUTE') AS revoke_appointment
    `);
    assert.deepEqual(excess, { update_appointment: false, accept_appointment: false, revoke_appointment: false });
    const { rows: [proof] } = await client.query('SELECT company_control.manager_admits($1::uuid) AS admitted',
      [process.env.CP_RELEASE_MEMBERSHIP]);
    assert.equal(proof.admitted, true, 'Synthetic business membership must be admitted');
    console.log('Restricted API connection verified all four manager functions and business admission.');
  } finally {
    await client.end();
  }
}

main().catch(error => {
  // Prisma/pg diagnostics may contain connection details. Report only fixed assertions and SQLSTATE.
  console.error(error instanceof assert.AssertionError ? error.message : `Admission database check failed (${error.code ?? 'unavailable'})`);
  process.exitCode = 1;
});
