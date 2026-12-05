/* Security-only fixture: actual gateway/session verifier + real disposable Redis;
 * zero-driver presentation is stubbed. No location grant or live-map scope claim. */
const assert=require('node:assert/strict'),http=require('node:http');
module.exports=async({app,compiled,sessions})=>{
 const url=new URL(process.env.CP_CONTROL_TEST_REDIS_URL??'');if(url.hostname!=='127.0.0.1'||['6379','6380'].includes(url.port))throw Error('Explicit disposable Redis required');
 Object.assign(process.env,{LOCATION_TRANSPORT_V2_ENABLED:'true',LOCATION_REDIS_URL:url.toString(),LOCATION_REDIS_PREFIX:'manager-test',LOCATION_GATEWAY_TICK_MS:'100'});
 const locationPath=require.resolve(compiled+'/modules/live-map-core/application/manager-live-read');require(locationPath);
 require.cache[locationPath].exports={managerAdmission:async()=>({stamp:'zero-driver-fixture',rows:[]}),managerPresentation:async()=>({at:Date.now()}),managerWorkCurrent:async()=>true,managerLive:async()=>new Map(),confirmLiveShifts:async()=>new Set(),managerView:()=>({drivers:[],fixture:true})};
 const {fastifyAuth}=require(compiled+'/modules/identity-access/transport/fastify-auth'),gateway=require(compiled+'/modules/live-map-core/realtime-v2/gateway');
 app.get('/fixture-stream',{preHandler:fastifyAuth()},gateway.locationStream);await app.listen({host:'127.0.0.1',port:0});const port=app.server.address().port;
 async function open(session){return new Promise((resolve,reject)=>{const req=http.get({host:'127.0.0.1',port,path:'/fixture-stream',headers:{Authorization:'Bearer '+session.token}},res=>{const state={req,res,ended:false,status:res.statusCode};res.on('end',()=>state.ended=true);res.on('close',()=>state.ended=true);res.on('error',()=>state.ended=true);res.on('data',data=>{if(data.toString().includes('event: snapshot'))resolve(state);});if(res.statusCode!==200){res.resume();resolve(state);}});req.on('error',reject);req.setTimeout(8000,()=>{req.destroy();reject(Error('Stream fixture timeout'));});});}
 const connections=[];for(const session of sessions)connections.push(await open(session));for(const c of connections)assert.equal(c.status,200);
 return {async revoked(){const until=Date.now()+4000;while(connections.slice(0,2).some(c=>!c.ended)&&Date.now()<until)await new Promise(r=>setTimeout(r,25));assert.equal(connections[0].ended,true);assert.equal(connections[1].ended,true);assert.equal(connections[2].ended,false);for(const s of sessions.slice(0,2))assert.equal((await open(s)).status,401);},async close(){gateway.closeLocationStreams();for(const c of connections)c.req.destroy();await app.close();require(compiled+'/modules/live-map-core/realtime-v2/runtime').disposeLocationStore();}};
};
