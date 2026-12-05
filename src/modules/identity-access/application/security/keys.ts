import {readFile,stat,realpath} from 'node:fs/promises';
import {createCipheriv,createDecipheriv,createHmac,randomBytes} from 'node:crypto';
import {z} from 'zod';
const version=z.string().regex(/^[a-z0-9-]{1,32}$/);
const ringSchema=z.object({activeSeed:version,activeDigest:version,
  seedKeys:z.record(version,z.string().regex(/^[A-Za-z0-9+/]{43}=$/)),
  digestKeys:z.record(version,z.string().regex(/^[A-Za-z0-9+/]{43}=$/))}).strict();
export type Keyring=z.infer<typeof ringSchema>;
export async function loadKeys(path:string):Promise<Keyring>{
  const resolved=await realpath(path),info=await stat(resolved);
  if(!info.isFile()||(info.mode&0o077)!==0||info.uid!==process.getuid?.())throw Error('Private keyring required');
  let ring:Keyring;
  try{ring=ringSchema.parse(JSON.parse(await readFile(resolved,'utf8')));}
  catch{throw Error('Invalid private keyring configuration');} // Never print a malformed key-file fragment.
  if(!ring.seedKeys[ring.activeSeed]||!ring.digestKeys[ring.activeDigest])throw Error('Active key unavailable');
  const keys=[...Object.values(ring.seedKeys),...Object.values(ring.digestKeys)];
  if(new Set(keys).size!==keys.length)throw Error('Independent purpose/version keys required');
  return ring;
}
const context=(user:string,id:string,key:string,purpose:string)=>Buffer.from(JSON.stringify([purpose,user,id,key]));
export function encryptSeed(ring:Keyring,user:string,id:string,seed:string,purpose:'totp.seed.v1'|'control.mail.v1'='totp.seed.v1'){
  const keyVersion=ring.activeSeed,key=ring.seedKeys[keyVersion];if(!key)throw Error('Seed key unavailable');
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(key,'base64'),iv);
  cipher.setAAD(context(user,id,keyVersion,purpose));
  const encrypted=Buffer.concat([cipher.update(seed,'utf8'),cipher.final()]);
  return {keyVersion,encrypted:[iv,encrypted,cipher.getAuthTag()].map(v=>v.toString('base64url')).join('.')};
}
export function decryptSeed(ring:Keyring,user:string,id:string,keyVersion:string,encrypted:string,purpose:'totp.seed.v1'|'control.mail.v1'='totp.seed.v1'){
  const key=ring.seedKeys[keyVersion];if(!key)throw Error('Seed key unavailable');
  const [iv,data,tag]=encrypted.split('.').map(v=>Buffer.from(v,'base64url'));
  if(!iv||iv.length!==12||!tag||tag.length!==16||!data||data.length>(purpose==='control.mail.v1'?4096:200))throw Error('Invalid seed ciphertext');
  const decipher=createDecipheriv('aes-256-gcm',Buffer.from(key,'base64'),iv);
  decipher.setAAD(context(user,id,keyVersion,purpose));decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8');
}
export function codeDigest(ring:Keyring,keyVersion:string,user:string,set:string,code:string){
  const key=ring.digestKeys[keyVersion];if(!key)throw Error('Digest key unavailable');
  return createHmac('sha256',Buffer.from(key,'base64')).update(JSON.stringify(['recovery.code.v1',user,set,code])).digest('hex');
}
