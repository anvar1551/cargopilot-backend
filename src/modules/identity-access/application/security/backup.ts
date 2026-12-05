import {randomBytes,randomUUID} from 'node:crypto';
import {open,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {TOTP,Secret} from 'otpauth';
import type {PoolClient,Pool} from 'pg';
import {IdentityService,Denied,actionFingerprint,digest,type SecurityAction,type Session} from './service';
import type {Config} from './config';
import {encryptSeed,decryptSeed,codeDigest} from './keys';
import {generateRegistrationOptions,type RegistrationResponseJSON} from '@simplewebauthn/server';

export const makeTotp=(seed:string)=>new TOTP({issuer:'CargoPilot',label:'Account authenticator',
  algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(seed)});
const recent=(s:Session)=>s.primary_at.getTime()+300000>Date.now();
type Factor={id:string;user_id:string;session_id:string;version:number;key_version:string;encrypted_seed:string;
  state:string;expires_at:Date;last_step:string;attempts:number};

/** Extends the original session/ceremony/approval implementation, never a business issuer. */
export class BackupService extends IdentityService {
  constructor(pool:Pool,config:Config,private readonly now:()=>number=Date.now){super(pool,config);}
  protected override async firstFactorConfirmed(db:PoolClient,s:Session,reference:string){await this.notify(db,s,'factor.changed',reference);}
  private async notify(db:PoolClient,s:Session,kind:string,reference:string){
    this.config.requireMailReady?.();
    if(!s.verified_at||!this.config.deliverNotification&&!s.email.endsWith('@example.invalid'))throw new Denied('notification_recipient');
    await db.query(`INSERT INTO identity_security.notification(id,user_id,kind,reference_id,recipient)
      VALUES($1,$2,$3,$4,$5)`,[randomUUID(),s.user_id,kind,reference,s.email]);
  }
  private async saveReceipt(db:PoolClient,s:Session,operation:string,hash:string,kind:string,result:object){
    await db.query(`INSERT INTO identity_security.security_receipt(operation_id,user_id,session_id,fingerprint,kind,result)
      VALUES($1,$2,$3,$4,$5,$6)`,[operation,s.user_id,s.id,hash,kind,result]);
  }
  private async prior(db:PoolClient,s:Session,operation:string,hash:string){
    const row=(await db.query('SELECT user_id,fingerprint,result FROM identity_security.security_receipt WHERE operation_id=$1',[operation])).rows[0];
    if(!row)return null;
    if(row.user_id!==s.user_id||row.fingerprint!==hash)throw new Denied('operation_conflict',409);
    return {...row.result,replayed:true,secretUnavailable:true};
  }
  private async consumeApproval(db:PoolClient,s:Session,id:string,action:SecurityAction){
    this.requireIdentity(s);
    if(s.version!==action.expectedVersion)throw new Denied('version',409);
    const r=await db.query(`UPDATE identity_security.approval SET consumed_at=clock_timestamp()
      WHERE id=$1 AND user_id=$2 AND session_id=$3 AND version=$4 AND purpose='security.manage.v1'
      AND fingerprint=$5 AND consumed_at IS NULL AND expires_at>clock_timestamp()`,
      [id,s.user_id,s.id,s.version,actionFingerprint(action)]);
    if(r.rowCount!==1)throw new Denied('approval',409);
  }
  async passkeyPrepare(token:string,approvalId:string,action:SecurityAction){
    return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);
      if(!['passkey.add','passkey.replace'].includes(action.kind))throw new Denied('action');
      await this.consumeApproval(db,s,approvalId,action);
      const keys=(await db.query('SELECT id FROM identity_security.authenticator WHERE user_id=$1 AND enabled=true ORDER BY id LIMIT 10',[s.user_id])).rows;
      if(keys.length>=10)throw new Denied('factor_limit');
      if(action.kind==='passkey.replace'){
        const target=action.factorType==='passkey'?(await db.query('SELECT id FROM identity_security.authenticator WHERE user_id=$1 AND id=$2 AND enabled=true',[s.user_id,action.targetId])).rowCount:
          (await db.query("SELECT id FROM identity_security.totp_factor WHERE user_id=$1 AND id=$2 AND state='active'",[s.user_id,action.targetId])).rowCount;
        if(!target)throw new Denied('factor');
      }
      const options=await generateRegistrationOptions({rpName:'CargoPilot',rpID:this.config.rp,userName:s.email,userID:new Uint8Array(Buffer.from(s.user_id)),
        attestationType:'none',authenticatorSelection:{userVerification:'required',residentKey:'preferred'},excludeCredentials:keys.map(k=>({id:k.id}))});
      const ceremonyId=await this.prepare(db,s,'passkey.enroll.v1',options.challenge,{additional:true,action});return {ceremonyId,options};
    });
  }
  async passkeyConfirm(token:string,ceremonyId:string,response:RegistrationResponseJSON){
    const snapshot=await this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);const c=await this.ceremony(db,s,ceremonyId,'passkey.enroll.v1');
      if(!c.binding.additional)throw new Denied('action');return c;});
    let verified;try{verified=await this.registrationProof(response,snapshot.challenge);}catch{return this.failed(token,ceremonyId,'passkey.enroll.v1');}
    if(!verified.verified||!verified.registrationInfo)throw new Denied('passkey_proof');
    const key=verified.registrationInfo.credential;
    return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);const c=await this.ceremony(db,s,ceremonyId,'passkey.enroll.v1');
      if(c.challenge!==snapshot.challenge||!c.binding.additional)throw new Denied('action');
      const action=c.binding.action as SecurityAction;
      if(action.expectedVersion!==s.version||!['passkey.add','passkey.replace'].includes(action.kind))throw new Denied('version',409);
      await this.consume(db,c);
      await db.query('INSERT INTO identity_security.authenticator(id,user_id,public_key,counter,rp,transports) VALUES($1,$2,$3,$4,$5,$6)',
        [key.id,s.user_id,Buffer.from(key.publicKey),key.counter,this.config.rp,JSON.stringify(key.transports??[])]);
      if(action.kind==='passkey.replace'){
        const removed=action.factorType==='passkey'?await db.query('UPDATE identity_security.authenticator SET enabled=false WHERE user_id=$1 AND id=$2 AND enabled=true',[s.user_id,action.targetId]):
          await db.query("UPDATE identity_security.totp_factor SET state='retired' WHERE user_id=$1 AND id=$2 AND state='active'",[s.user_id,action.targetId]);
        if(removed.rowCount!==1)throw new Denied('factor_changed',409);
      }
      await this.invalidateUser(db,s);const result={operationId:action.operationId,confirmed:true,loginRequired:true};
      await this.saveReceipt(db,s,action.operationId,actionFingerprint(action),action.kind,result);
      await this.event(db,s,'passkey.enrolled',ceremonyId);await this.notify(db,s,'factor.changed',action.operationId);return result;
    });
  }
  async sessions(token:string){return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);
    return {sessions:(await db.query(`SELECT id,"companyMembershipId","userAgent","authenticationTime","authenticationMethods","expiresAt","revokedAt"
      FROM public."UserRefreshSession" WHERE "userId"=$1 ORDER BY "createdAt" DESC LIMIT 30`,[s.user_id])).rows};});}
  async revokeSession(token:string,id:string){return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);
    const r=await db.query(`WITH RECURSIVE chain AS(SELECT id,"replacedBySessionId" FROM public."UserRefreshSession" WHERE id=$1 AND "userId"=$2
      UNION ALL SELECT r.id,r."replacedBySessionId" FROM public."UserRefreshSession" r JOIN chain c ON r.id=c."replacedBySessionId" WHERE r."userId"=$2)
      UPDATE public."UserRefreshSession" SET "revokedAt"=clock_timestamp() WHERE id IN(SELECT id FROM chain) RETURNING id`,[id,s.user_id]);
    if(!r.rowCount)throw new Denied('session',404);await this.event(db,s,'session.closed',id);return {revoked:true};});}
  async totpOptions(token:string,action?:SecurityAction){
    return this.tx(async db=>{const s=await this.session(db,token);
      if(action){this.requireIdentity(s);if(action.expectedVersion!==s.version)throw new Denied('version',409);}
      else if(s.stage!=='primary'||!recent(s)||!s.verified_at)throw new Denied('primary_required');
      const id=await this.prepare(db,s,action?'security.manage.v1':'totp.login.v1',randomBytes(32).toString('base64url'),
        action?{fingerprint:actionFingerprint(action)}:{});return {ceremonyId:id};
    });
  }
  private async acceptTotp(db:PoolClient,f:Factor,code:string){
    const seed=decryptSeed(this.config.keys,f.user_id,f.id,f.key_version,f.encrypted_seed);
    const timestamp=this.now(),delta=/^\d{6}$/.test(code)?makeTotp(seed).validate({token:code,timestamp,window:1}):null;
    const step=delta===null?null:Math.floor(timestamp/30000)+delta;
    if(step===null||step<=Number(f.last_step))return false;
    const r=await db.query('UPDATE identity_security.totp_factor SET last_step=$1 WHERE id=$2 AND last_step<$1',[step,f.id]);
    return r.rowCount===1;
  }
  async totpVerify(token:string,id:string,factorId:string,code:string,stepUp=false){
    const result=await this.tx(async db=>{const s=await this.session(db,token);
      const purpose=stepUp?'security.manage.v1':'totp.login.v1',c=await this.ceremony(db,s,id,purpose);
      if(stepUp)this.requireIdentity(s);else if(s.stage!=='primary'||!recent(s)||!s.verified_at)throw new Denied('primary_required');
      const f:Factor|undefined=(await db.query("SELECT * FROM identity_security.totp_factor WHERE id=$1 AND user_id=$2 AND state='active' FOR UPDATE",[factorId,s.user_id])).rows[0];
      if(!f||!await this.acceptTotp(db,f,code)){
        await db.query('UPDATE identity_security.ceremony SET attempts=attempts+1 WHERE id=$1',[id]);
        await this.event(db,s,'proof.rejected',id);return null;
      }
      await this.consume(db,c);
      if(!stepUp){await db.query('UPDATE identity_security.session SET revoked_at=clock_timestamp() WHERE id=$1',[s.id]);
        await this.event(db,s,'totp.authenticated',id);const session=await this.createSession(db,s.user_id,s.version,'identity',s.credential_stamp,s.primary_at,['pwd','totp'],s.selected_membership);
        await this.publishSuccessor(db,s,session.id);return {session};}
      const approvalId=randomUUID();
      await db.query(`INSERT INTO identity_security.approval(id,user_id,session_id,version,purpose,fingerprint,expires_at)
        VALUES($1,$2,$3,$4,'security.manage.v1',$5,clock_timestamp()+interval '5 minutes')`,[approvalId,s.user_id,s.id,s.version,c.binding.fingerprint]);
      await this.event(db,s,'approval.issued',approvalId);return {approvalId};
    });if(!result)throw new Denied('totp_proof');return result;
  }
  async addTotp(token:string,operationId:string,approvalId?:string,action?:SecurityAction){
    return this.tx(async db=>{const s=await this.session(db,token),recovering=s.stage==='recovery',enrolling=s.stage==='enrollment';
      const hash=recovering||enrolling?digest(JSON.stringify([recovering?'recovery.replace-totp.v1':'enrollment.first-totp.v1',operationId,s.id])):action? actionFingerprint(action):'';
      const old=await this.prior(db,s,operationId,hash);if(old)return old;
      if(recovering){if(!recent(s)||!s.verified_at)throw new Denied('recovery_expired');}
      else if(enrolling){if(action||approvalId)throw new Denied('action');await this.requireFirstTotp(db,s);}
      else {if(action?.kind!=='totp.add'||action.operationId!==operationId||!approvalId)throw new Denied('action');
        await this.consumeApproval(db,s,approvalId,action);}
      await db.query("UPDATE identity_security.totp_factor SET state='retired' WHERE user_id=$1 AND state='pending' AND (expires_at<=clock_timestamp() OR attempts>=5)",[s.user_id]);
      const count=(await db.query("SELECT count(*)::int AS n FROM identity_security.totp_factor WHERE user_id=$1 AND state IN('active','pending')",[s.user_id])).rows[0].n;
      if(count>=5)throw new Denied('factor_limit');
      const id=randomUUID(),seed=new Secret({size:20}).base32,encrypted=encryptSeed(this.config.keys,s.user_id,id,seed);
      await db.query(`INSERT INTO identity_security.totp_factor(id,user_id,session_id,version,key_version,encrypted_seed,state,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,'pending',clock_timestamp()+interval '5 minutes')`,[id,s.user_id,s.id,s.version,encrypted.keyVersion,encrypted.encrypted]);
      const result={factorId:id,pending:true,operationId};await this.saveReceipt(db,s,operationId,hash,'totp.add',result);
      await this.event(db,s,'totp.pending',id);return {...result,seed,uri:makeTotp(seed).toString()};
    });
  }
  async confirmTotp(token:string,operationId:string,factorId:string,code:string){
    const result=await this.tx(async db=>{const s=await this.session(db,token),recovering=s.stage==='recovery',enrolling=s.stage==='enrollment';
      if(enrolling)await this.requireFirstTotp(db,s);
      else if(!recovering)this.requireIdentity(s);else if(!recent(s))throw new Denied('recovery_expired');
      const f:Factor|undefined=(await db.query(`SELECT * FROM identity_security.totp_factor WHERE id=$1 AND user_id=$2 AND session_id=$3
        AND version=$4 AND state='pending' AND expires_at>clock_timestamp() AND attempts<5 FOR UPDATE`,[factorId,s.user_id,s.id,s.version])).rows[0];
      if(!f)throw new Denied('pending_factor',409);
      const hash=digest(JSON.stringify(['totp.confirm.v1',operationId,factorId,recovering]));
      if(!await this.acceptTotp(db,f,code)){
        await db.query('UPDATE identity_security.totp_factor SET attempts=attempts+1 WHERE id=$1',[f.id]);
        await this.event(db,s,'proof.rejected',factorId);return null;
      }
      if(recovering){
        await db.query('UPDATE identity_security.authenticator SET enabled=false WHERE user_id=$1 AND enabled=true',[s.user_id]);
        await db.query("UPDATE identity_security.totp_factor SET state='retired' WHERE user_id=$1 AND state IN('active','pending') AND id<>$2",[s.user_id,f.id]);
        await db.query('UPDATE identity_security.code_set SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',[s.user_id]);
      }
      await db.query("UPDATE identity_security.totp_factor SET state='active',confirmed_at=clock_timestamp() WHERE id=$1",[f.id]);
      await this.invalidateUser(db,s);
      const result={operationId,factorId:f.id,confirmed:true,loginRequired:true,recoveryCompleted:recovering};
      await this.saveReceipt(db,s,operationId,hash,recovering?'recovery.finish':'totp.add',result);
      await this.event(db,s,recovering?'recovery.completed':'factor.changed',operationId);
      await this.notify(db,s,recovering?'recovery.completed':'factor.changed',operationId);return result;
    });if(!result)throw new Denied('totp_proof');return result;
  }
  /** First-factor bootstrap uses fresh primary + verified email, never a fabricated MFA approval.
   * session() holds the user-state lock through confirmation, fencing competing factors/revocation. */
  private async requireFirstTotp(db:PoolClient,s:Session){
    if(s.stage!=='enrollment'||!recent(s)||!s.verified_at||s.methods.length!==1||s.methods[0]!=='pwd')throw new Denied('enrollment');
    const active=await db.query(`SELECT id::text FROM identity_security.authenticator WHERE user_id=$1 AND enabled=true
      UNION ALL SELECT id::text FROM identity_security.totp_factor WHERE user_id=$1 AND state='active' LIMIT 1`,[s.user_id]);
    if(active.rowCount)throw new Denied('factor_already_enrolled',409);
  }
  async removeFactor(token:string,approvalId:string,action:SecurityAction){
    return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);
      if(action.kind!=='factor.remove'||!action.targetId||!action.factorType)throw new Denied('action');
      const hash=actionFingerprint(action),old=await this.prior(db,s,action.operationId,hash);if(old)return old;
      await this.consumeApproval(db,s,approvalId,action);
      const factors=(await db.query(`SELECT id::text,'passkey' AS type FROM identity_security.authenticator WHERE user_id=$1 AND enabled=true
        UNION ALL SELECT id::text,'totp' AS type FROM identity_security.totp_factor WHERE user_id=$1 AND state='active'`,[s.user_id])).rows;
      if(!factors.some(f=>f.id===action.targetId&&f.type===action.factorType))throw new Denied('factor');
      if(factors.length<2)throw new Denied('last_required_factor',409);
      if(action.factorType==='passkey')await db.query('UPDATE identity_security.authenticator SET enabled=false WHERE user_id=$1 AND id=$2',[s.user_id,action.targetId]);
      else await db.query("UPDATE identity_security.totp_factor SET state='retired' WHERE user_id=$1 AND id=$2",[s.user_id,action.targetId]);
      await this.invalidateUser(db,s);const result={operationId:action.operationId,removed:true,loginRequired:true};
      await this.saveReceipt(db,s,action.operationId,hash,action.kind,result);await this.event(db,s,'factor.changed',action.operationId);
      await this.notify(db,s,'factor.changed',action.operationId);return result;
    });
  }
  async generateCodes(token:string,approvalId:string,action:SecurityAction){
    return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);
      if(action.kind!=='codes.regenerate')throw new Denied('action');
      const hash=actionFingerprint(action),old=await this.prior(db,s,action.operationId,hash);if(old)return old;
      await this.consumeApproval(db,s,approvalId,action);
      await db.query('UPDATE identity_security.code_set SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',[s.user_id]);
      const setId=randomUUID(),key=this.config.keys.activeDigest;
      if(!this.config.keys.digestKeys[key])throw Error('Digest key unavailable');
      await db.query(`INSERT INTO identity_security.code_set(id,user_id,session_id,version,key_version,acknowledge_by)
        VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '10 minutes')`,[setId,s.user_id,s.id,s.version,key]);
      const codes=Array.from({length:10},()=>randomBytes(24).toString('base64url'));
      for(const code of codes)await db.query('INSERT INTO identity_security.recovery_code(id,set_id,user_id,digest) VALUES($1,$2,$3,$4)',
        [randomUUID(),setId,s.user_id,codeDigest(this.config.keys,key,s.user_id,setId,code)]);
      const result={operationId:action.operationId,setId,acknowledgmentRequired:true};
      await this.saveReceipt(db,s,action.operationId,hash,action.kind,result);await this.event(db,s,'codes.generated',action.operationId);
      await this.notify(db,s,'codes.regenerated',action.operationId);return {...result,codes};
    });
  }
  async acknowledgeCodes(token:string,setId:string,saved:boolean){
    if(!saved)throw new Denied('save_acknowledgment_required');
    return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);
      const r=await db.query(`UPDATE identity_security.code_set SET acknowledged_at=COALESCE(acknowledged_at,clock_timestamp())
        WHERE id=$1 AND user_id=$2 AND session_id=$3 AND version=$4 AND revoked_at IS NULL AND acknowledge_by>clock_timestamp()`,[setId,s.user_id,s.id,s.version]);
      if(r.rowCount!==1)throw new Denied('code_set',409);
      await this.event(db,s,'codes.acknowledged',setId);return {acknowledged:true};
    });
  }
  async recover(token:string,operationId:string,code:string){
    const result=await this.tx(async db=>{const s=await this.session(db,token);
      if(s.stage!=='primary'||!recent(s)||!s.verified_at)throw new Denied('fresh_primary_required');
      if(s.privileged_profile)throw new Denied('privileged_recovery_required');
      const attempts=(await db.query('SELECT recovery_attempts FROM identity_security.session WHERE id=$1',[s.id])).rows[0].recovery_attempts;
      if(attempts>=5)throw new Denied('recovery_attempts',409);
      const consumed=await this.consumeRecoveryCode(db,s.user_id,code);
      if(!consumed){await db.query('UPDATE identity_security.session SET recovery_attempts=recovery_attempts+1 WHERE id=$1',[s.id]);
        await this.event(db,s,'proof.rejected',operationId);return null;}
      await this.invalidateUser(db,s);const session=await this.createSession(db,s.user_id,s.version+1,'recovery',s.credential_stamp,s.primary_at,['pwd','recovery-code'],s.selected_membership);
      await this.publishSuccessor(db,s,session.id);
      await this.saveReceipt(db,s,operationId,digest(JSON.stringify(['recovery.start.v1',operationId,s.id])),'recovery.start',
        {operationId,recoveryStarted:true,sessionRecovered:false,requiresFreshPrimaryAndAnotherCode:true});
      await this.event(db,s,'recovery.started',operationId);await this.notify(db,s,'recovery.started',operationId);return {session};
    });if(!result)throw new Denied('recovery_proof');return result;
  }
  protected async consumeRecoveryCode(db:PoolClient,userId:string,code:string,excludeSets:string[]=[]):Promise<{id:string;set_id:string}|null>{
    const sets=(await db.query('SELECT id,key_version FROM identity_security.code_set WHERE user_id=$1 AND acknowledged_at IS NOT NULL AND revoked_at IS NULL AND NOT(id=ANY($2::uuid[])) ORDER BY created_at DESC LIMIT 1',[userId,excludeSets])).rows;
    for(const set of sets){const hash=codeDigest(this.config.keys,set.key_version,userId,set.id,code);
      const r=await db.query('UPDATE identity_security.recovery_code SET consumed_at=clock_timestamp() WHERE set_id=$1 AND user_id=$2 AND digest=$3 AND consumed_at IS NULL RETURNING id,set_id',[set.id,userId,hash]);
      if(r.rowCount===1)return r.rows[0];}return null;
  }
  /** Narrow lost-response read: even a revoked cookie may read ONLY its own safe receipt.
   * It cannot recover a session, secret, factor privilege or a different user's operation. */
  async result(token:string,operationId:string){
    if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new Denied('session',401);
    const row=(await this.pool.query(`SELECT r.result FROM identity_security.security_receipt r
      JOIN identity_security.session s ON s.id=r.session_id AND s.user_id=r.user_id
      WHERE s.digest=$1 AND r.operation_id=$2 AND s.expires_at>clock_timestamp()`,[digest(token),operationId])).rows[0];
    if(!row)throw new Denied('receipt',404);return {...row.result,secretUnavailable:true};
  }
  async notifications(token:string){return this.tx(async db=>{const s=await this.session(db,token);this.requireIdentity(s);
    return {notifications:(await db.query('SELECT id,kind,state,attempts,created_at,delivered_at FROM identity_security.notification WHERE user_id=$1 ORDER BY created_at DESC,id LIMIT 20',[s.user_id])).rows};});}
  async deliverNotifications(){
    this.config.requireMailReady?.();
    const jobs=await this.tx(async db=>{
      if(this.config.deliverNotification)await db.query(`UPDATE identity_security.notification SET state='failed',attempts=5,
        error_code='DELIVERY_UNCONFIRMED',lease_until=NULL WHERE state='sending' AND lease_until<clock_timestamp()`);
      const rows=(await db.query(`SELECT id FROM identity_security.notification WHERE attempts<5 AND available_at<=clock_timestamp()
        AND (state IN('queued','failed') OR (state='sending' AND lease_until<clock_timestamp())) ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED`)).rows;
      const jobs=[];for(const row of rows){const job=(await db.query(`UPDATE identity_security.notification SET state='sending',attempts=attempts+1,
        lease_until=clock_timestamp()+interval '30 seconds' WHERE id=$1 RETURNING id,recipient,kind,reference_id,created_at,attempts`,[row.id])).rows[0];jobs.push(job);}return jobs;
    });
    for(const job of jobs){
      try{
        if(this.config.deliverNotification){
          await this.config.deliverNotification({id:job.id,to:job.recipient,event:job.kind,referenceId:job.reference_id,at:job.created_at.toISOString()});
          await this.pool.query(`UPDATE identity_security.notification SET state='accepted-by-mail-server',delivered_at=clock_timestamp(),lease_until=NULL,error_code=NULL
            WHERE id=$1 AND state='sending' AND attempts=$2`,[job.id,job.attempts]);continue;
        }
        if(!job.recipient.endsWith('@example.invalid'))throw Error('Isolated recipient only');
        const path=join(this.config.sink,'notification-'+job.id+'.json');
        const body=JSON.stringify({id:job.id,to:job.recipient,event:job.kind,referenceId:job.reference_id,at:job.created_at.toISOString(),
          delivery:'private-test-sink-only',message:'A security setting changed in your disposable identity. No authentication secrets are included.'});
        try{const file=await open(path,'wx',0o600);try{await file.writeFile(body);await file.sync();}finally{await file.close();}}
        catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||await readFile(path,'utf8')!==body)throw error;}
        await this.pool.query(`UPDATE identity_security.notification SET state='delivered-to-test-sink',delivered_at=clock_timestamp(),lease_until=NULL,error_code=NULL
          WHERE id=$1 AND state='sending' AND attempts=$2`,[job.id,job.attempts]);
      }catch{
        await this.pool.query(`UPDATE identity_security.notification SET state='failed',error_code='DELIVERY_UNCONFIRMED',lease_until=NULL,
          attempts=CASE WHEN $3 THEN 5 ELSE attempts END,
          available_at=clock_timestamp()+interval '5 seconds'*attempts WHERE id=$1 AND state='sending' AND attempts=$2`,[job.id,job.attempts,!!this.config.deliverNotification]);
      }
    }
  }
}
