/* Real PostgreSQL/runtime-role tests. Only WebAuthn proof verification is stubbed here;
 * review signatures, code digests, locking and admission use application implementations. */
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const {randomUUID,randomBytes,generateKeyPairSync,sign}=require('node:crypto');
module.exports=({test,get})=>{
 let m,reviewer,registry,priv,canonical,repairFingerprint,digest,codeDigest,session,intent,oldPolicy,issued,unrelated,admission;
 const g=()=>get();
 async function elevated(person,realm){const s=realm==='maintenance_entry'?await m.maintenanceLogin(person.email,person.password):await m.signIn({email:person.email,password:person.password,realm});
  await g().admin.query("UPDATE identity_security.session SET stage='identity',methods=ARRAY['pwd','webauthn'],mfa_at=clock_timestamp() WHERE id=$1",[s.id]);return s;}
 async function seedCodes(person){const s=await elevated(person,'maintenance_entry'),set=randomUUID(),codes=Array.from({length:5},()=>randomBytes(24).toString('base64url'));
  const version=(await g().admin.query('SELECT security_version FROM identity_security.user_state WHERE user_id=$1',[person.user])).rows[0].security_version;
  await g().admin.query("INSERT INTO identity_security.code_set(id,user_id,session_id,version,key_version,acknowledge_by,acknowledged_at) VALUES($1,$2,$3,$4,'digest-v1',clock_timestamp()+interval '10 minutes',clock_timestamp())",[set,person.user,s.id,version]);
  for(const code of codes)await g().admin.query('INSERT INTO identity_security.recovery_code(id,set_id,user_id,digest) VALUES($1,$2,$3,$4)',[randomUUID(),set,person.user,codeDigest(g().config.keys,'digest-v1',person.user,set,code)]);
  return codes;}
 async function repair(person,target){const s=await elevated(person,'maintenance_entry'),p=(await g().admin.query('SELECT * FROM company_control.credential_policy WHERE user_id=$1',[person.user])).rows[0];
  const a={operationId:randomUUID(),targetId:target??p.keys[0],expectedPolicyVersion:p.version,reason:'Replace unavailable authenticator'},proof=randomUUID();
  const v=(await g().admin.query('SELECT version FROM identity_security.session WHERE id=$1',[s.id])).rows[0].version;
  await g().admin.query("INSERT INTO company_control.approval(id,user_id,session_id,version,fingerprint,credential_id,expires_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '5 minutes')",[proof,person.user,s.id,v,repairFingerprint(a),p.keys.find(k=>k!==a.targetId)]);
  return {s,a,proof};}
 async function candidate(token,id=randomBytes(32).toString('base64url'),backed=false){const c=await m.candidateOptions(token);await m.candidateConfirm(token,c.ceremonyId,{id,backed});return id;}
 async function proof(token,key,purpose='complete'){const c=await m.maintenanceProofOptions(token,purpose);return (await m.maintenanceProofVerify(token,c.ceremonyId,{id:key})).proofId;}
 async function codes(token,key){const p=await proof(token,key,'codes'),attempts=await Promise.allSettled([m.maintenanceCodes(token,p),m.maintenanceCodes(token,p)]);assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);const r=attempts.find(x=>x.status==='fulfilled').value;assert.equal(r.codes.length,10);await m.maintenanceAcknowledge(token,r.setId);return r;}
 async function review(token,patch={}){const expected=await m.reviewIntent(token),now=Date.now(),payload={version:1,...expected,reviewerId:'synthetic-independent-witness',independentAuthenticators:true,issuedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+240000).toISOString(),...patch};
  return m.submitMaintenanceReview(token,payload,sign(null,Buffer.from(canonical(payload)),priv).toString('base64'));}
 async function complete(token){const s=await m.maintenanceStatus(token),proofs=[];for(const k of s.requiredKeys)proofs.push(await proof(token,k));const r=await review(token);return {proofs,reviewId:r.reviewId,operationId:randomUUID()};}
 test('v2 exact runtime grants, reviewer separation and quarantined recovery guards',async()=>{
  const {compiled,pool,config,task,admin,outsider}=g();({digest}=require(compiled+'/modules/identity-access/application/security/service'));({codeDigest}=require(compiled+'/modules/identity-access/application/security/keys'));
  const maintenance=require(compiled+'/modules/identity-access/application/company-control/maintenance');repairFingerprint=maintenance.repairFingerprint;
  canonical=require(compiled+'/modules/identity-access/application/company-control/maintenance-review').canonicalReview;
  const kp=generateKeyPairSync('ed25519');priv=kp.privateKey;reviewer=outsider.user;registry=path.join(task,'reviewers.private.json');
  await fs.writeFile(registry,JSON.stringify({reviewers:[{id:'synthetic-independent-witness',userId:reviewer,enabled:true,environment:'disposable-test',origin:config.origin,rp:config.rp,publicKeyPem:kp.publicKey.export({type:'spki',format:'pem'})}]}),{mode:0o600});
  class TransactionFixture extends maintenance.PrivilegedMaintenanceService {
   async registrationProof(response){return {verified:true,registrationInfo:{credential:{id:response.id,publicKey:new Uint8Array(randomBytes(65)),counter:0,transports:['usb']},credentialDeviceType:response.backed?'multiDevice':'singleDevice',credentialBackedUp:!!response.backed}};}
   async authenticationProof(_response,_challenge,key){return {verified:true,authenticationInfo:{newCounter:Number(key.counter)+1}};}
  }
  m=new TransactionFixture(pool,config,registry);
  unrelated=await g().person('maintenance-independent');await admin.query('UPDATE identity_security.user_state SET verified_at=clock_timestamp() WHERE user_id=$1',[unrelated.user]);
  const {BackupService}=require(compiled+'/modules/identity-access/application/security/backup');unrelated.service=new BackupService(pool,config);
  unrelated.session=await unrelated.service.tx(async db=>{const s=(await db.query('SELECT security_version FROM identity_security.user_state WHERE user_id=$1',[unrelated.user])).rows[0];const u=(await db.query('SELECT password FROM public."User" WHERE id=$1',[unrelated.user])).rows[0];return unrelated.service.createSession(db,unrelated.user,s.security_version,'primary',digest(u.password));});
  for(const q of ['UPDATE company_control.credential_policy SET version=version+1','UPDATE identity_security.user_state SET maintenance_state=\'clear\'','DELETE FROM company_control.policy_history','UPDATE company_control.maintenance_review SET reviewer_id=\'self\''])await assert.rejects(()=>pool.query(q),/permission denied/);
  assert.equal((await admin.query('SELECT count(*)::int n FROM company_control.credential_policy')).rows[0].n>=2,true);
 });
 test('v2 surviving-key entry atomically quarantines, denies replay and preserves independent identity',async()=>{
  const {admin,operator,service,platform}=g();oldPolicy=(await admin.query('SELECT * FROM company_control.credential_policy WHERE user_id=$1',[operator.user])).rows[0];
  admission=await require('./privileged-admission.fixture.cjs')(g());
  const start=await repair(operator);await assert.rejects(()=>m.beginRepair(start.s.token,{...start.a,reason:'Changed exact action'},start.proof));
  const winners=await Promise.allSettled([m.beginRepair(start.s.token,start.a,start.proof),m.beginRepair(start.s.token,start.a,start.proof)]);assert.equal(winners.filter(x=>x.status==='fulfilled').length,1);
  ({session,intentId:intent}=winners.find(x=>x.status==='fulfilled').value);
  assert.equal((await admin.query('SELECT maintenance_state FROM identity_security.user_state WHERE user_id=$1',[operator.user])).rows[0].maintenance_state,'repair');
  assert.equal((await admin.query('SELECT enabled FROM identity_security.authenticator WHERE id=$1',[start.a.targetId])).rows[0].enabled,false);
  await assert.rejects(()=>service.companies(platform.token));await assert.rejects(()=>m.companies(session.token));await assert.rejects(()=>m.options(session.token,'security.manage.v1'));
  await assert.rejects(()=>unrelated.service.info(session.token));
  assert.equal((await unrelated.service.info(unrelated.session.token)).businessAccess,false);
  assert.equal((await service.result(start.s.token,start.a.operationId)).quarantined,true,'lost begin response has a safe immutable receipt');
  await admission.quarantined();await admission.rollback();
 });
 test('v2 staged replacement requires device-bound operator key, saved codes and exact live independent review',async()=>{
  const expired=await m.candidateOptions(session.token);await g().admin.query("UPDATE identity_security.ceremony SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[expired.ceremonyId]);await assert.rejects(()=>m.candidateConfirm(session.token,expired.ceremonyId,{id:randomUUID()}));
  await assert.rejects(()=>candidate(session.token,undefined,true),/device_bound/);const id=await candidate(session.token);issued=await codes(session.token,id);
  const x=await complete(session.token);await assert.rejects(()=>review(session.token,{userId:g().outsider.user}),/review_context|independent_review/);
  await assert.rejects(()=>review(session.token,{origin:'https://wrong.invalid'}),/independent_review|review_context/);
  await assert.rejects(()=>review(session.token,{expiresAt:new Date(Date.now()-1000).toISOString()}),/independent_review/);
  await assert.rejects(()=>m.finishMaintenance(session.token,x.operationId,[x.proofs[0]],x.reviewId),/Exact current-key/);
  const contents=JSON.parse(await fs.readFile(registry,'utf8'));contents.reviewers[0].enabled=false;await fs.writeFile(registry,JSON.stringify(contents),{mode:0o600});
  await assert.rejects(()=>m.finishMaintenance(session.token,x.operationId,x.proofs,x.reviewId),/independent_review/);contents.reviewers[0].enabled=true;await fs.writeFile(registry,JSON.stringify(contents),{mode:0o600});
  m.config.requireMailReady=()=>{throw Error('fixture readiness outage');};await assert.rejects(()=>m.finishMaintenance(session.token,x.operationId,x.proofs,x.reviewId),/readiness outage/);delete m.config.requireMailReady;
  await g().admin.query("CREATE FUNCTION company_control.reject_maintenance_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='maintenance.complete' THEN RAISE EXCEPTION 'fixture maintenance audit failure'; END IF;RETURN NEW;END $$; CREATE TRIGGER reject_maintenance_receipt BEFORE INSERT ON company_control.receipt FOR EACH ROW EXECUTE FUNCTION company_control.reject_maintenance_receipt()");
  await assert.rejects(()=>m.finishMaintenance(session.token,x.operationId,x.proofs,x.reviewId),/audit failure/);
  assert.equal((await m.maintenanceStatus(session.token)).kind,'repair');
  await g().admin.query('DROP TRIGGER reject_maintenance_receipt ON company_control.receipt');
  const r=await m.finishMaintenance(session.token,x.operationId,x.proofs,x.reviewId);assert.equal(r.restored,true);
  const p=(await g().admin.query('SELECT * FROM company_control.credential_policy WHERE user_id=$1',[g().operator.user])).rows[0];assert.equal(p.version,oldPolicy.version+1);assert.equal(p.keys.includes(id),true);assert.equal(p.keys.includes(oldPolicy.keys[0]),false);
  await assert.rejects(()=>m.maintenanceStatus(session.token));assert.equal((await m.result(session.token,x.operationId)).restored,true,'lost completion response returns receipt without reopening session');
  assert.equal((await g().admin.query('SELECT required_mfa,maintenance_state FROM identity_security.user_state WHERE user_id=$1',[g().operator.user])).rows[0].required_mfa,true);
  await admission.restored();
 });
 test('v2 password plus code recovery has one winner, no ordinary recovery bypass and resumable quarantine',async()=>{
  const {operator,admin,compiled}=g(),raw=issued.codes[0];const input={email:operator.email,password:operator.password,code:raw,operationId:randomUUID()};
  const {BackupService}=require(compiled+'/modules/identity-access/application/security/backup');const ordinary=new BackupService(g().pool,g().config),entry=await m.maintenanceLogin(operator.email,operator.password);await assert.rejects(()=>ordinary.recover(entry.token,randomUUID(),issued.codes[1]),/privileged_recovery_required/);
  const winners=await Promise.allSettled([m.recoverPrivileged(input),m.recoverPrivileged({...input,operationId:randomUUID()})]);assert.equal(winners.filter(x=>x.status==='fulfilled').length,1);const first=winners.find(x=>x.status==='fulfilled').value;
  await assert.rejects(()=>m.recoverPrivileged({...input,operationId:randomUUID()}));
  const second=await m.recoverPrivileged({...input,code:issued.codes[1],operationId:randomUUID()});assert.equal(first.intentId,second.intentId);await assert.rejects(()=>m.maintenanceStatus(first.session.token));
  session=second.session;intent=second.intentId;assert.equal((await admin.query('SELECT count(*)::int n FROM identity_security.authenticator WHERE user_id=$1 AND enabled',[operator.user])).rows[0].n,0);
  assert.equal((await unrelated.service.info(unrelated.session.token)).businessAccess,false);
 });
 test('v2 interrupted recovery stays frozen after deadline; new code resumes without bootstrap or authority changes',async()=>{
  const {admin,operator}=g();await admin.query("UPDATE company_control.maintenance_intent SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[intent]);
  await assert.rejects(()=>m.maintenanceStatus(session.token),/maintenance_expired/);await admin.query('SELECT company_control.expire_maintenance($1)',[operator.user]);
  assert.equal((await admin.query('SELECT maintenance_state FROM identity_security.user_state WHERE user_id=$1',[operator.user])).rows[0].maintenance_state,'recovery');
  const next=await m.recoverPrivileged({email:operator.email,password:operator.password,code:issued.codes[2],operationId:randomUUID()});assert.notEqual(next.intentId,intent);session=next.session;intent=next.intentId;
  const a=await candidate(session.token),b=await candidate(session.token);const set=await codes(session.token,a);const x=await complete(session.token);
  const results=await Promise.allSettled([m.finishMaintenance(session.token,x.operationId,x.proofs,x.reviewId),m.finishMaintenance(session.token,x.operationId,x.proofs,x.reviewId)]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal((await admin.query('SELECT keys FROM company_control.credential_policy WHERE user_id=$1',[operator.user])).rows[0].keys.sort().join(),[a,b].sort().join());
  await assert.rejects(()=>m.recoverPrivileged({email:operator.email,password:operator.password,code:issued.codes[3],operationId:randomUUID()}));issued=set;
  assert.equal((await admin.query('SELECT completed_at IS NOT NULL done FROM company_control.installation')).rows[0].done,true);
  assert.equal((await admin.query('SELECT count(*)::int n FROM company_control.operator WHERE user_id=$1 AND revoked_at IS NULL',[operator.user])).rows[0].n,1);
 });
 test('v2 owner restores exact owner policy with no owner/company or business grant changes',async()=>{
  const {admin,owner}=g();const before=JSON.stringify((await admin.query('SELECT row_to_json(o) r FROM company_control.owner o ORDER BY company_id')).rows);
  const raw=await seedCodes(owner),r=await m.recoverPrivileged({email:owner.email,password:owner.password,code:raw[0],operationId:randomUUID()});
  const a=await candidate(r.session.token);await candidate(r.session.token);await codes(r.session.token,a);const c=await complete(r.session.token);await m.finishMaintenance(r.session.token,c.operationId,c.proofs,c.reviewId);
  assert.equal(JSON.stringify((await admin.query('SELECT row_to_json(o) r FROM company_control.owner o ORDER BY company_id')).rows),before);
  assert.equal((await admin.query('SELECT profile FROM company_control.credential_policy WHERE user_id=$1',[owner.user])).rows[0].profile,'owner');
  assert.equal((await admin.query('SELECT count(*)::int n FROM public."MembershipRole" r JOIN public."CompanyMembership" m ON m.id=r."membershipId" WHERE m."userId"=$1',[owner.user])).rows[0].n,0);
 });
 require('node:test').after(async()=>admission?.close());
};
