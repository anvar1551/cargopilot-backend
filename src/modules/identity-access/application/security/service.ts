import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions,
  verifyAuthenticationResponse, type RegistrationResponseJSON, type AuthenticationResponseJSON,
  type AuthenticatorTransport } from '@simplewebauthn/server';
import type { Config } from './config';
import {securityActionSchema,actionFingerprint,type SecurityAction} from './actions';
export {securityActionSchema,actionFingerprint,type SecurityAction} from './actions';

export class Denied extends Error { constructor(public code = 'denied', public status = 403) { super(code); } }
export type Session = { id: string; user_id: string; stage: string; version: number; email: string;
  verified_at: Date | null; primary_at: Date; mfa_at: Date | null; security_version: number;credential_stamp:string;
  methods:string[];selected_membership:string|null;business_claimed_at:Date|null;
  maintenance_state?:string|null;maintenance_version?:string|null;privileged_profile?:string|null };
export type Ceremony = { id: string; user_id: string; session_id: string; version: number;
  purpose: string; challenge: string; binding: Record<string, unknown>; attempts: number };
type Credential = { id: string; user_id: string; public_key: Buffer; counter: string; rp: string;
  transports: AuthenticatorTransport[] };
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const fresh = (date: Date, seconds: number) => date.getTime() + seconds * 1000 > Date.now();
export type Purpose='passkey.enroll.v1'|'passkey.login.v1'|'security.manage.v1';

export class IdentityService {
  constructor(readonly pool: Pool, readonly config: Config) {}
  async tx<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try { await db.query('BEGIN'); const result = await work(db); await db.query('COMMIT'); return result; }
    catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
  }
  async event(db: PoolClient, s: Pick<Session,'id'|'user_id'>, kind: string, reference: string | null = null) {
    await db.query('INSERT INTO identity_security.event(id,user_id,session_id,kind,reference_id) VALUES($1,$2,$3,$4,$5)',
      [randomUUID(), s.user_id, s.id, kind, reference]);
  }
  protected async firstFactorConfirmed(_db:PoolClient,_s:Session,_reference:string){this.config.requireMailReady?.();}
  csrf(token: string) { return createHmac('sha256', this.config.csrfKey).update(token).digest('hex'); }
  checkCsrf(token: string, value: unknown) {
    const expected = this.csrf(token);
    if (typeof value !== 'string' || value.length !== expected.length ||
      !timingSafeEqual(Buffer.from(value), Buffer.from(expected))) throw new Denied('csrf');
  }
  async session(db: PoolClient, token: string): Promise<Session> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Denied('session',401);
    const owner = (await db.query('SELECT user_id FROM identity_security.session WHERE digest=$1', [digest(token)])).rows[0];
    if (!owner) throw new Denied('session',401);
    // All mutating paths take the same user-state -> session lock order. Revocation cannot
    // race a proof/command commit. These short transactions contain no crypto or delivery I/O.
    await db.query('SELECT user_id FROM identity_security.user_state WHERE user_id=$1 FOR UPDATE', [owner.user_id]);
    const row = (await db.query(`SELECT s.id,s.user_id,s.stage,s.version,s.primary_at,s.mfa_at,
      u.email,u.verified_at,u.security_version,s.credential_stamp,s.methods,s.selected_membership,s.business_claimed_at,
      to_jsonb(u)->>'maintenance_state' AS maintenance_state,to_jsonb(u)->>'maintenance_version' AS maintenance_version,
      to_jsonb(u)->>'privileged_profile' AS privileged_profile,p.password AS password_hash FROM identity_security.session s
      JOIN identity_security.user_state u ON u.user_id=s.user_id JOIN public."User" p ON p.id=u.user_id
      WHERE s.digest=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND s.version=u.security_version AND lower(p.email)=u.email FOR UPDATE OF s`, [digest(token)])).rows[0];
    if (!row||row.credential_stamp!==digest(row.password_hash)) throw new Denied('session',401);
    if((row.maintenance_version!==null&&(!row.maintenance_state||row.maintenance_state!=='clear'))&&!this.config.allowMaintenanceSessions)throw new Denied('privileged_maintenance_required');
    delete row.password_hash;
    return row;
  }
  async createSession(db: PoolClient, userId: string, version: number, stage: string,credentialStamp:string,
    primaryAt:Date=new Date(),methods:string[]=['pwd'],selectedMembership:string|null=null,mfaAt?:Date|null) {
    const token = randomBytes(32).toString('base64url'), id = randomUUID();
    await db.query(`INSERT INTO identity_security.session(id,user_id,digest,version,stage,expires_at,mfa_at,credential_stamp,primary_at,methods,selected_membership)
      VALUES($1,$2,$3,$4,$5,clock_timestamp()+CASE WHEN $5='recovery' THEN interval '5 minutes' ELSE interval '15 minutes' END,
      $10,$6,$7,$8,$9)`,
      [id,userId,digest(token),version,stage,credentialStamp,primaryAt,methods,selectedMembership,mfaAt===undefined?(stage==='identity'?new Date():null):mfaAt]);
    await this.event(db,{id,user_id:userId},'session.started');
    return { token, id, stage };
  }
  async info(token: string) {
    return this.tx(async db => { const s = await this.session(db,token);
      const factors=(await db.query(`SELECT id::text,'passkey' AS type FROM identity_security.authenticator WHERE user_id=$1 AND enabled=true
        UNION ALL SELECT id::text,'totp' AS type FROM identity_security.totp_factor WHERE user_id=$1 AND state='active' LIMIT 10`,[s.user_id])).rows;
      return { stage:s.stage,sessionId:s.id, email:s.email, verified:!!s.verified_at, csrf:this.csrf(token), factors,securityVersion:s.version,
        audience:'identity-only', businessAccess:false }; });
  }
  async logout(token: string) {
    if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new Denied('session',401);
    return this.tx(async db => {
      const s=(await db.query('SELECT * FROM identity_security.session WHERE digest=$1 AND expires_at>clock_timestamp()',[digest(token)])).rows[0];
      if(!s)throw new Denied('session',401);
      await db.query('SELECT user_id FROM identity_security.user_state WHERE user_id=$1 FOR UPDATE',[s.user_id]);
      const chain=(await db.query(`WITH RECURSIVE chain AS(SELECT id,replaced_by_session_id FROM identity_security.session WHERE id=$1 AND user_id=$2
        UNION SELECT s.id,s.replaced_by_session_id FROM identity_security.session s JOIN chain p ON s.id=p.replaced_by_session_id WHERE s.user_id=$2)
        SELECT id FROM chain`,[s.id,s.user_id])).rows.map(r=>r.id);
      await db.query(`WITH RECURSIVE lineage AS (
        SELECT r.id,r."replacedBySessionId" FROM public."UserRefreshSession" r JOIN identity_security.session i ON i.business_session_id=r.id
        WHERE i.id=ANY($1::uuid[]) AND r."userId"=$2 UNION SELECT r.id,r."replacedBySessionId" FROM public."UserRefreshSession" r
        JOIN lineage p ON r.id=p."replacedBySessionId" WHERE r."userId"=$2)
        UPDATE public."UserRefreshSession" SET "revokedAt"=clock_timestamp() WHERE id IN(SELECT id FROM lineage)`,[chain,s.user_id]);
      await db.query('UPDATE identity_security.session SET revoked_at=clock_timestamp() WHERE user_id=$2 AND id=ANY($1::uuid[])',[chain,s.user_id]);
      await this.event(db,s,'session.closed'); return { revoked:true }; });
  }
  protected async publishSuccessor(db:PoolClient,s:Session,id:string){
    const r=await db.query(`UPDATE identity_security.session source SET replaced_by_session_id=$1
      FROM identity_security.session target WHERE source.id=$2 AND source.replaced_by_session_id IS NULL AND target.id=$1
      AND target.user_id=source.user_id AND target.credential_stamp=source.credential_stamp
      AND target.selected_membership IS NOT DISTINCT FROM source.selected_membership`,[id,s.id]);
    if(r.rowCount!==1)throw new Denied('identity_lineage',409);
  }
  async invalidate(token: string) {
    return this.tx(async db => { const s = await this.session(db,token); this.requireIdentity(s);
      await this.invalidateUser(db,s); await this.event(db,s,'security.invalidated'); return { revoked:true }; });
  }
  protected async invalidateUser(db: PoolClient, s: Session) {
    await db.query('UPDATE identity_security.user_state SET security_version=security_version+1 WHERE user_id=$1',[s.user_id]);
    await db.query('UPDATE identity_security.session SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',[s.user_id]);
    // Existing live-access and refresh lineage verifiers already enforce this revocation.
    await db.query('UPDATE public."UserRefreshSession" SET "revokedAt"=clock_timestamp() WHERE "userId"=$1 AND "revokedAt" IS NULL',[s.user_id]);
  }
  protected requireIdentity(s: Session) {
    if (s.stage !== 'identity' || !s.mfa_at || !s.verified_at) throw new Denied('passkey_required');
  }
  protected async ceremony(db: PoolClient,s: Session,id: string,purpose: string): Promise<Ceremony> {
    const c = (await db.query(`SELECT * FROM identity_security.ceremony WHERE id=$1 AND user_id=$2
      AND session_id=$3 AND version=$4 AND purpose=$5 AND consumed_at IS NULL
      AND expires_at>clock_timestamp() AND attempts<5 FOR UPDATE`,[id,s.user_id,s.id,s.version,purpose])).rows[0];
    if (!c) throw new Denied('challenge',409); return c;
  }
  protected async prepare(db: PoolClient,s: Session,purpose: string,challenge: string,binding: object={}) {
    // Single outstanding ceremony per purpose/session, bounded by endpoint throttles.
    await db.query(`UPDATE identity_security.ceremony SET consumed_at=clock_timestamp()
      WHERE session_id=$1 AND purpose=$2 AND consumed_at IS NULL`,[s.id,purpose]);
    const id = randomUUID();
    await db.query(`INSERT INTO identity_security.ceremony(id,user_id,session_id,version,purpose,challenge,binding,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '5 minutes')`,
      [id,s.user_id,s.id,s.version,purpose,challenge,binding]);
    return id;
  }
  protected async consume(db: PoolClient,c: Ceremony) {
    const result = await db.query(`UPDATE identity_security.ceremony SET consumed_at=clock_timestamp()
      WHERE id=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp() AND attempts<5`,[c.id]);
    if (result.rowCount !== 1) throw new Denied('challenge',409);
  }
  protected registrationProof(response:RegistrationResponseJSON,challenge:string){
    return verifyRegistrationResponse({response,expectedChallenge:challenge,expectedOrigin:this.config.origin,
      expectedRPID:this.config.rp,requireUserVerification:true});
  }
  protected authenticationProof(response:AuthenticationResponseJSON,challenge:string,credential:{id:string;public_key:Buffer;counter:string|number;rp:string;transports:AuthenticatorTransport[]}){
    if(credential.rp!==this.config.rp)throw new Denied('passkey_proof');
    return verifyAuthenticationResponse({response,expectedChallenge:challenge,expectedOrigin:this.config.origin,expectedRPID:this.config.rp,
      requireUserVerification:true,credential:{id:credential.id,publicKey:new Uint8Array(credential.public_key),counter:Number(credential.counter),transports:credential.transports}});
  }
  async emailBegin(token: string) {
    const raw = randomBytes(32).toString('base64url');
    const delivery = await this.tx(async db => { const s = await this.session(db,token);
      this.config.requireMailReady?.();
      if (s.stage !== 'enrollment' || !fresh(s.primary_at,300)) throw new Denied('enrollment');
      const id = await this.prepare(db,s,'email.verify.v1',digest(raw),{email:s.email});
      await this.event(db,s,'email.prepared',id); return {id,to:s.email}; });
    // Private test sink only, never an API mailbox. Delivery failure is explicit; retry creates
    // a new ceremony and supersedes the old one. No plaintext proof is stored in PostgreSQL.
    if(this.config.deliverVerification)await this.config.deliverVerification({id:delivery.id,to:delivery.to,code:raw});
    else{if (!delivery.to.endsWith('@example.invalid')) throw new Denied('isolated_recipient');
      await writeFile(join(this.config.sink,delivery.id+'.json'),JSON.stringify({purpose:'email.verify.v1',to:delivery.to,ceremonyId:delivery.id,code:raw}),{mode:0o600,flag:'wx'});}
    return { ceremonyId:delivery.id, delivery:this.config.deliverVerification?'accepted-by-mail-server':'isolated-private-sink' };
  }
  async emailComplete(token: string,id: string,code: string) {
    const result = await this.tx(async db => { const s = await this.session(db,token);
      const c = await this.ceremony(db,s,id,'email.verify.v1');
      if (c.binding.email !== s.email || c.challenge !== digest(code)) {
        await db.query('UPDATE identity_security.ceremony SET attempts=attempts+1 WHERE id=$1',[id]);
        await this.event(db,s,'proof.rejected',id); return false;
      }
      await this.consume(db,c); await db.query('UPDATE identity_security.user_state SET verified_at=clock_timestamp() WHERE user_id=$1',[s.user_id]);
      await this.event(db,s,'email.verified',id); return true; });
    if (!result) throw new Denied('email_proof'); return {verified:true};
  }
  async options(token: string,purpose: Purpose,body?: SecurityAction) {
    // Options generation is cheap; no network or cryptographic verification within the transaction.
    return this.tx(async db => { const s = await this.session(db,token);
      const credentials: Credential[] = (await db.query('SELECT * FROM identity_security.authenticator WHERE user_id=$1 AND enabled=true ORDER BY id LIMIT 10',[s.user_id])).rows;
      let options, binding = {};
      if (purpose === 'passkey.enroll.v1') {
        if (s.stage !== 'enrollment' || !s.verified_at || !fresh(s.primary_at,300) || credentials.length) throw new Denied('enrollment');
        options = await generateRegistrationOptions({rpName:'CargoPilot isolated identity check',rpID:this.config.rp,
          userName:s.email,userID:new Uint8Array(Buffer.from(s.user_id)),attestationType:'none',
          authenticatorSelection:{userVerification:'required',residentKey:'preferred'},supportedAlgorithmIDs:[-7,-257]});
      } else {
        if(purpose==='security.manage.v1') {
          this.requireIdentity(s);const action=securityActionSchema.parse(body);
          if(action.expectedVersion!==s.version)throw new Denied('version',409);
          binding={fingerprint:actionFingerprint(action)};
        } else if (s.stage !== 'primary' || !fresh(s.primary_at,300)) throw new Denied('primary_required');
        if (!credentials.length || !s.verified_at) throw new Denied('passkey_required');
        options = await generateAuthenticationOptions({rpID:this.config.rp,userVerification:'required',
          allowCredentials:credentials.map(c=>({id:c.id,transports:c.transports}))});
      }
      const ceremonyId = await this.prepare(db,s,purpose,options.challenge,binding);
      return {ceremonyId,options};
    });
  }
  protected async failed(token: string,id: string,purpose: string): Promise<never> {
    await this.tx(async db => { const s = await this.session(db,token), c = await this.ceremony(db,s,id,purpose);
      await db.query('UPDATE identity_security.ceremony SET attempts=attempts+1 WHERE id=$1',[c.id]);
      await this.event(db,s,'proof.rejected',id); });
    throw new Denied('passkey_proof');
  }
  async verify(token: string,id: string,purpose: Purpose,
    response: RegistrationResponseJSON | AuthenticationResponseJSON) {
    const initial = await this.tx(async db => {
      const s = await this.session(db,token), c = await this.ceremony(db,s,id,purpose);
      const credential: Credential | undefined = purpose === 'passkey.enroll.v1' ? undefined :
        (await db.query('SELECT * FROM identity_security.authenticator WHERE id=$1 AND user_id=$2 AND enabled=true',[response.id,s.user_id])).rows[0];
      return {s,c,credential};
    });
    let registration: Awaited<ReturnType<typeof verifyRegistrationResponse>> | undefined;
    let authentication: Awaited<ReturnType<typeof verifyAuthenticationResponse>> | undefined;
    try {
      if (purpose === 'passkey.enroll.v1') {
        registration = await this.registrationProof(response as RegistrationResponseJSON,initial.c.challenge);
        if (!registration.verified || !registration.registrationInfo) throw new Denied();
      } else {
        const c = initial.credential;
        if (!c || c.rp !== this.config.rp) throw new Denied();
        authentication = await this.authenticationProof(response as AuthenticationResponseJSON,initial.c.challenge,c);
        if (!authentication.verified) throw new Denied();
      }
    } catch { return this.failed(token,id,purpose); }
    // Re-load under locks after crypto: session/version, expiry, purpose, credential counter,
    // action binding and one-use consumption must still match the verified snapshot.
    return this.tx(async db => { const s = await this.session(db,token), c = await this.ceremony(db,s,id,purpose);
      if (c.challenge !== initial.c.challenge || s.user_id !== initial.s.user_id) throw new Denied();
      if (purpose === 'passkey.enroll.v1') {
        if (s.stage !== 'enrollment' || !s.verified_at || !fresh(s.primary_at,300) || !registration?.registrationInfo) throw new Denied('enrollment');
        if ((await db.query('SELECT id FROM identity_security.authenticator WHERE user_id=$1 LIMIT 1',[s.user_id])).rowCount) throw new Denied('already_enrolled');
        const key = registration.registrationInfo.credential;
        await this.consume(db,c);
        await db.query('INSERT INTO identity_security.authenticator(id,user_id,public_key,counter,rp,transports) VALUES($1,$2,$3,$4,$5,$6)',
          [key.id,s.user_id,Buffer.from(key.publicKey),key.counter,this.config.rp,JSON.stringify(key.transports??[])]);
        await this.firstFactorConfirmed(db,s,id);
        await this.invalidateUser(db,s); await this.event(db,s,'passkey.enrolled',id);
        const session=await this.createSession(db,s.user_id,s.version+1,'identity',s.credential_stamp,s.primary_at,['pwd','webauthn'],s.selected_membership);
        await this.publishSuccessor(db,s,session.id);return {session};
      }
      const key = (await db.query('SELECT counter FROM identity_security.authenticator WHERE id=$1 AND user_id=$2 AND enabled=true FOR UPDATE',[response.id,s.user_id])).rows[0];
      if (!key || key.counter !== initial.credential?.counter || !authentication?.verified) throw new Denied('credential_changed',409);
      if (purpose === 'passkey.login.v1' && (s.stage !== 'primary' || !fresh(s.primary_at,300))) throw new Denied();
      if (purpose !== 'passkey.login.v1') this.requireIdentity(s);
      await this.consume(db,c);
      await db.query('UPDATE identity_security.authenticator SET counter=$1 WHERE id=$2',[authentication.authenticationInfo.newCounter,response.id]);
      if (purpose === 'passkey.login.v1') {
        await db.query('UPDATE identity_security.session SET revoked_at=clock_timestamp() WHERE id=$1',[s.id]);
        await this.event(db,s,'passkey.authenticated',id);
        const session=await this.createSession(db,s.user_id,s.version,'identity',s.credential_stamp,s.primary_at,['pwd','webauthn'],s.selected_membership);
        await this.publishSuccessor(db,s,session.id);return {session};
      }
      const approvalId = randomUUID();
      await db.query(`INSERT INTO identity_security.approval(id,user_id,session_id,version,purpose,fingerprint,context_id,expires_at)
        VALUES($1,$2,$3,$4,$7,$5,$6,clock_timestamp()+interval '5 minutes')`,
        [approvalId,s.user_id,s.id,s.version,c.binding.fingerprint,c.binding.contextId??null,purpose]);
      await this.event(db,s,'approval.issued',approvalId); return {approvalId};
    });
  }
}
