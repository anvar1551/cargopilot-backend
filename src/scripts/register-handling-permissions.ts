import "dotenv/config";
import prisma from "../config/prismaClient";
import {seedSystemPermissions} from "../modules/identity-access/application/iam.service";
import {HANDLING_PERMISSION_KEYS} from "../modules/identity-access/application/handling-profiles";
async function main(){
 const args=process.argv.slice(2),url=new URL(process.env.DATABASE_URL??"");
 if(args.length!==4||args[0]!=="--expect-database"||args[2]!=="--expect-port"||!["127.0.0.1","localhost"].includes(url.hostname)||url.pathname.slice(1)!==args[1]||url.port!==args[3])throw Error("Explicit isolated catalog target required");
 await seedSystemPermissions([...HANDLING_PERMISSION_KEYS]);
 console.log("Registered only five container-handling definitions. No roles, invitations, memberships or grants changed.");
}
void main().catch(()=>{console.error("Handling catalog registration stopped. No credentials displayed.");process.exitCode=1;}).finally(()=>prisma.$disconnect());
