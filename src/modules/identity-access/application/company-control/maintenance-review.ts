import {readFile,stat} from 'node:fs/promises';
import {createPublicKey,verify,createHash} from 'node:crypto';
import {z} from 'zod';
import {Denied} from '../security/service';
export const reviewSchema=z.object({version:z.literal(1),intentId:z.uuid(),userId:z.uuid(),securityVersion:z.number().int().positive(),
 policyVersion:z.number().int().positive(),profile:z.enum(['operator','owner']),companyId:z.uuid().nullable(),
 environment:z.string().min(1).max(64),origin:z.url(),rp:z.string().min(1).max(253),
 fingerprint:z.string().regex(/^[a-f0-9]{64}$/),reviewerId:z.string().min(1).max(100),
 independentAuthenticators:z.literal(true),issuedAt:z.iso.datetime(),expiresAt:z.iso.datetime()}).strict();
export type MaintenanceReview=z.infer<typeof reviewSchema>;
export const canonicalReview=(p:MaintenanceReview)=>JSON.stringify(['control.maintenance-review.v1',p.intentId,p.userId,p.securityVersion,p.policyVersion,p.profile,p.companyId,p.environment,p.origin,p.rp,p.fingerprint,p.reviewerId,p.independentAuthenticators,p.issuedAt,p.expiresAt]);
export async function verifyMaintenanceReview(file:string,body:unknown,signature:string){
 const p=reviewSchema.parse(body),info=await stat(file);
 if(!info.isFile()||(info.mode&0o077)!==0||info.uid!==process.getuid?.())throw new Denied('review_registry');
 const registry=z.object({reviewers:z.array(z.object({id:z.string(),userId:z.uuid(),enabled:z.boolean(),environment:z.string(),origin:z.string(),rp:z.string(),publicKeyPem:z.string()})).max(10)}).strict().parse(JSON.parse(await readFile(file,'utf8')));
 const key=registry.reviewers.find(k=>k.id===p.reviewerId&&k.enabled&&k.environment===p.environment&&k.origin===p.origin&&k.rp===p.rp);
 const now=Date.now();
 if(!key||key.userId===p.userId||+new Date(p.issuedAt)>now+5000||+new Date(p.expiresAt)<=now||+new Date(p.expiresAt)-+new Date(p.issuedAt)>300000||+new Date(p.expiresAt)<=+new Date(p.issuedAt))throw new Denied('independent_review');
 const publicKey=createPublicKey(key.publicKeyPem);
 if(publicKey.asymmetricKeyType!=='ed25519'||!/^[A-Za-z0-9+/]{86}==$/.test(signature)||!verify(null,Buffer.from(canonicalReview(p)),publicKey,Buffer.from(signature,'base64')))throw new Denied('independent_review');
 return {payload:p,reviewerUser:key.userId,keyFingerprint:createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('hex')};
}
