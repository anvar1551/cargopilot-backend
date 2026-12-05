import {createHash} from "crypto";
import {z} from "zod";

export const CONNECTION_SERVICES=["DOOR_TO_DOOR","POINT_TO_DOOR"] as const;
export const NETWORK_LIMITS=Object.freeze({nodes:500,connections:2000,hops:19,alternatives:10});
export const saveConnectionSchema=z.object({operationId:z.uuid(),connectionId:z.uuid(),expectedVersion:z.number().int().min(0),baseRevisionId:z.uuid().nullable(),action:z.enum(["publish","retire"]),fromWarehouseId:z.uuid(),toWarehouseId:z.uuid(),serviceTypes:z.array(z.enum(CONNECTION_SERVICES)).min(1).max(2).refine(v=>new Set(v).size===v.length),transportMode:z.literal("road"),reason:z.string().trim().max(1000)}).strict().superRefine((v,c)=>{
 if(v.fromWarehouseId===v.toWarehouseId)c.addIssue({code:"custom",message:"Choose two different warehouses"});
 if(v.action==="retire"&&!v.reason)c.addIssue({code:"custom",message:"Explain this retirement"});
});
export const reviewConnectionSchema=z.object({operationId:z.uuid(),connectionId:z.uuid(),expectedVersion:z.number().int().positive()}).strict();
export const publishConnectionSchema=z.object({operationId:z.uuid(),reviewId:z.uuid(),basisHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export type ConnectionDraft=Omit<z.infer<typeof saveConnectionSchema>,"operationId"|"expectedVersion">&{version:number};
export type NetworkEdge={id:string;connectionId:string;fromWarehouseId:string;toWarehouseId:string;serviceTypes:string[];transportMode:string};
export type NetworkScope={tenantId:string;companyId:string};
function canonical(v:unknown):string{if(v===null||typeof v!=="object")return JSON.stringify(v);if(Array.isArray(v))return `[${v.map(canonical).join(",")}]`;return `{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${canonical((v as Record<string,unknown>)[k])}`).join(",")}}`;}
export function connectionHash(kind:string,value:unknown){return createHash("sha256").update(canonical({contract:"warehouse-connections.v1",kind,value})).digest("hex");}
