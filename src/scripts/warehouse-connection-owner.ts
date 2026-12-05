import "dotenv/config";
import {readFileSync,writeFileSync,lstatSync,existsSync} from "fs";
import {isAbsolute,dirname,join} from "path";
import {PrismaClient} from "@prisma/client";
import {PrismaPg} from "@prisma/adapter-pg";
import {normalizeWarehouseConnectionDelegationIntent,authorizeWarehouseConnectionDelegation} from "../modules/identity-access/application/company-delegation";
import {requireTenantBoundOrderCompanyAuthority,hasCompanyScope} from "../modules/orders-core/domain/company-authority";

// Owner-operated review/apply adapter. It never reads a private key or signs.
async function main(){
 const [command,...args]=process.argv.slice(2),options:Record<string,string>={};
 if(!["review","apply"].includes(command))throw Error("Review or apply required");
 for(let i=0;i<args.length;i+=2){if(!["--intent","--out","--permit","--signature","--expect-database","--expect-port"].includes(args[i])||!args[i+1]||Object.prototype.hasOwnProperty.call(options,args[i].slice(2)))throw Error("Unique explicit arguments required");options[args[i].slice(2)]=args[i+1];}
 const read=(file:string)=>{if(!file||!isAbsolute(file))throw Error("Absolute original file required");const s=lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.size>64000)throw Error("Bounded original file required");return readFileSync(file,"utf8");};
 if(!options.out||!isAbsolute(options.out)||existsSync(options.out))throw Error("New absolute private output required; preserve existing files");
 for(let dir=dirname(options.out);;dir=dirname(dir)){if(existsSync(join(dir,".git")))throw Error("Owner output must remain outside Git");if(dir===dirname(dir))break;}
 const normalized=normalizeWarehouseConnectionDelegationIntent(JSON.parse(read(options.intent))),url=new URL(process.env.DIRECT_URL??"");
 if(url.hostname!=="127.0.0.1"||url.port!==options["expect-port"]||url.pathname.slice(1)!==options["expect-database"]||url.port!=="62137"||url.pathname!=="/cp_native_4d411059d251")throw Error("Exact isolated local installation target required");
 const db=new PrismaClient({adapter:new PrismaPg({connectionString:url.toString(),max:2})});
 try{
  let result:unknown;
  if(command==="apply")result=await authorizeWarehouseConnectionDelegation(db,{intent:normalized.intent,permit:JSON.parse(read(options.permit)),signature:read(options.signature).trim()});
  else result=await db.$transaction(async tx=>{
   await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
   const i=normalized.intent;
   const installed=await tx.$queryRaw<{installed:boolean}[]>`SELECT to_regclass('"WarehouseConnectionDelegationCeiling"') IS NOT NULL AS installed`;
   if(!installed[0]?.installed)throw Error("Approved installation is required before signing preparation");
   const receipt=await tx.$queryRaw<{fingerprint:string;targetMembershipId:string;result:unknown}[]>`SELECT fingerprint,"targetMembershipId",result FROM "CompanyDelegationAction" WHERE "operationId"=${i.operationId}::uuid AND "tenantId"=${i.tenantId}::uuid AND "companyId"=${i.companyId}::uuid AND "operatorId"='cargopilot-bootstrap-owner'`;
   if(receipt[0]){if(receipt[0].fingerprint!==normalized.fingerprint||receipt[0].targetMembershipId!==i.membershipId)throw Error("Original operation conflict");return{status:"already_confirmed",result:receipt[0].result};}
   const membership=await tx.companyMembership.findFirst({where:{id:i.membershipId,userId:i.userId,tenantId:i.tenantId,companyId:i.companyId,tenantMembershipId:i.tenantMembershipId,status:"active",tenant:{status:"active"},tenantMembership:{status:"active",userId:i.userId,tenantId:i.tenantId},company:{tenantId:i.tenantId,isActive:true,type:"company"}},select:{authorizationVersion:true}});
   const actor={id:i.userId,membershipId:i.membershipId,companyMembershipId:i.membershipId,companyId:i.companyId,tenantId:i.tenantId,tenantMembershipId:i.tenantMembershipId};
   if(!hasCompanyScope(await requireTenantBoundOrderCompanyAuthority(tx,actor,"membership.invite")))throw Error("Company invitation scope unavailable");
   await requireTenantBoundOrderCompanyAuthority(tx,actor,"membership.delegateOperational");
   const authority=await tx.$queryRaw<{warehouseIds:string[]}[]>`SELECT "warehouseIds" FROM "CompanyDelegationAuthority" WHERE "membershipId"=${i.membershipId}::uuid AND "tenantId"=${i.tenantId}::uuid AND "companyId"=${i.companyId}::uuid AND enabled`;
   const prior=await tx.$queryRaw<{acceptedOperationId:string}[]>`SELECT "acceptedOperationId" FROM "WarehouseConnectionDelegationCeiling" WHERE "membershipId"=${i.membershipId}::uuid AND "tenantId"=${i.tenantId}::uuid AND "companyId"=${i.companyId}::uuid`;
   if(membership?.authorizationVersion!==i.expectedBaseAuthorizationVersion||!authority[0]||i.warehouseIds.some(id=>!authority[0].warehouseIds.includes(id))||(prior[0]?.acceptedOperationId??null)!==i.expectedAcceptanceId)throw Error("Identity, scope, acceptance or authority version changed");
   if(await tx.warehouse.count({where:{tenantId:i.tenantId,id:{in:i.warehouseIds},type:"warehouse"}})!==i.warehouseIds.length)throw Error("Warehouse scope changed");
   return{...normalized,status:"ready_for_owner_review",target:{host:url.hostname,port:url.port,database:url.pathname.slice(1)},checkedAt:new Date().toISOString()};
  },{maxWait:3000,timeout:15000});
  writeFileSync(options.out,JSON.stringify(result,null,2),{flag:"wx",mode:0o600});
  console.log(command==="review"?"Read-only owner review saved; nothing signed or applied.":"Original owner authorization receipt saved; no invitations or employee grants created.");
 }finally{await db.$disconnect();}
}
void main().catch(()=>{console.error("Owner review/apply stopped. Preserve original operation files; no secrets printed.");process.exitCode=1;});
