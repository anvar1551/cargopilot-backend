/* Test-only named-role/environment preparation; never accepts a normal database. */
const fs=require('node:fs/promises'),path=require('node:path'),{randomBytes}=require('node:crypto');
module.exports=async({admin,adminUrl,task,config})=>{
 const u=new URL(adminUrl);if(u.hostname!=='127.0.0.1'||!/^\/cp_control_[a-f0-9]{12}$/.test(u.pathname)||u.port==='62137')throw Error('Disposable runtime context required');
 if(!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname='cp_manager_app'")).rowCount)await admin.query('CREATE ROLE cp_manager_app LOGIN NOINHERIT');
 await admin.query('GRANT USAGE ON SCHEMA public TO cp_manager_app');
 for(const table of ['User','Tenant','Organization','TenantMembership','CompanyMembership','Permission','Role','RolePermission','MembershipRole','MembershipScope','Warehouse','CompanyDelegationAuthority','CompanyInvitation','CompanyOperationalGrant','CompanyDelegationAction','UserRefreshSession','CompanyDriverEligibility','CredentialSecurityEvent'])await admin.query('GRANT SELECT ON public."'+table+'" TO cp_manager_app');
 for(const table of ['User','TenantMembership','CompanyMembership','Role','RolePermission','MembershipRole','MembershipScope','CompanyInvitation','CompanyOperationalGrant','CompanyDelegationAction','UserRefreshSession','CredentialSecurityEvent'])await admin.query('GRANT INSERT ON public."'+table+'" TO cp_manager_app');
 for(const table of ['CompanyMembership','Role','CompanyInvitation','CompanyOperationalGrant','UserRefreshSession'])await admin.query('GRANT UPDATE ON public."'+table+'" TO cp_manager_app');
 await admin.query('GRANT UPDATE(enabled) ON public."CompanyDelegationAuthority" TO cp_manager_app');await admin.query('GRANT UPDATE(password) ON public."User" TO cp_manager_app');await admin.query('GRANT DELETE ON public."MembershipRole",public."MembershipScope" TO cp_manager_app');
 const root=path.resolve(__dirname,'../..');
 await admin.query((await fs.readFile(path.join(root,'db/proposals/20261125-identity-security/004-runtime-grants.sql'),'utf8')).replaceAll(':"runtime_role"','cp_manager_app'));
 await admin.query((await fs.readFile(path.join(root,'db/proposals/20261201-manager-delegation/005-business-runtime.sql'),'utf8')).replaceAll('cp_native_app','cp_manager_app'));
 u.username='cp_manager_app';const keys=path.join(task,'manager-business-keys.private.json');await fs.writeFile(keys,JSON.stringify(config.keys),{mode:0o600});
 Object.assign(process.env,{NODE_ENV:'test',DATABASE_URL:u.toString(),DIRECT_URL:u.toString(),JWT_SECRET:randomBytes(32).toString('hex'),REFRESH_TOKEN_SECRET:randomBytes(32).toString('hex'),REDIS_ENABLED:'false',CARGOPILOT_IDENTITY_SECURITY_ENABLED:'true',CARGOPILOT_IDENTITY_DELIVERY_MODE:'private-sink',CARGOPILOT_IDENTITY_KEYRING:keys,CARGOPILOT_IDENTITY_ORIGIN:config.origin,CARGOPILOT_IDENTITY_RP_ID:config.rp,CARGOPILOT_IDENTITY_MAIL_SINK:config.sink});delete process.env.PRISMA_ACCELERATE_URL;
 return u.toString();
};
