/* Test-only software witness. This is NOT physical independence evidence. */
const fs=require('node:fs/promises'),path=require('node:path'),{sign,createPrivateKey}=require('node:crypto');
(async()=>{const task=process.env.CP_CONTROL_PRIVATE_TASK,fixture=JSON.parse(await fs.readFile(path.join(task,'fixture-context.private.json'),'utf8'));
 if(!/^\/cp_control_[a-f0-9]{12}$/.test(new URL(fixture.adminUrl).pathname))throw Error('Fixture required');
 const request=JSON.parse(await fs.readFile(path.join(task,'virtual-review-request.json'),'utf8'));
 const {canonicalReview}=require('../../candidate-build/src/modules/identity-access/application/company-control/maintenance-review');
 const now=Date.now(),payload={version:1,...request,reviewerId:'virtual-independent-witness',independentAuthenticators:true,issuedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+240000).toISOString()};
 const key=createPrivateKey(await fs.readFile(path.join(task,'virtual-witness.private.pem'),'utf8'));
 process.stdout.write(JSON.stringify({payload,signature:sign(null,Buffer.from(canonicalReview(payload)),key).toString('base64')}));
})().catch(()=>{console.error('Virtual fixture review failed');process.exitCode=1;});
