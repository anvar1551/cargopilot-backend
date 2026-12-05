import {CONNECTION_SERVICES,NETWORK_LIMITS,type NetworkEdge} from "./contracts";

export type PathResult={status:"available";paths:NetworkEdge[][];policy:"fewest_transfers"}|{status:"no_linehaul_required"|"no_path"|"unsupported_service"|"unsupported_transport"|"search_limit"|"alternative_limit"};
/** Complete bounded BFS. Never emits a truncated list of equally eligible alternatives. */
export function findWarehousePaths(edges:NetworkEdge[],origin:string,destination:string,service:string,transport:string="road"):PathResult{
 if(!(CONNECTION_SERVICES as readonly string[]).includes(service))return{status:"unsupported_service"};
 if(transport!=="road")return{status:"unsupported_transport"};
 const nodes=new Set([origin,destination,...edges.flatMap(e=>[e.fromWarehouseId,e.toWarehouseId])]);
 if(edges.length>NETWORK_LIMITS.connections||nodes.size>NETWORK_LIMITS.nodes)return{status:"search_limit"};
 if(origin===destination)return{status:"no_linehaul_required"};
 const graph=new Map<string,NetworkEdge[]>();
 for(const e of edges){if(e.transportMode!==transport||!e.serviceTypes.includes(service))continue;const row=graph.get(e.fromWarehouseId)??[];row.push(e);graph.set(e.fromWarehouseId,row);}
 // IDs order output only. No alternative is preferred or automatically selected.
 for(const row of graph.values())row.sort((a,b)=>a.id.localeCompare(b.id));
 const distance=new Map<string,number>([[origin,0]]),parents=new Map<string,NetworkEdge[]>(),queue=[origin];
 for(let at=0;at<queue.length;at++){const node=queue[at],d=distance.get(node)!;for(const e of graph.get(node)??[]){const old=distance.get(e.toWarehouseId);if(old===undefined){distance.set(e.toWarehouseId,d+1);parents.set(e.toWarehouseId,[e]);queue.push(e.toWarehouseId);}else if(old===d+1)parents.get(e.toWarehouseId)!.push(e);}}
 const length=distance.get(destination);if(length===undefined)return{status:"no_path"};if(length>NETWORK_LIMITS.hops)return{status:"search_limit"};
 const counts=new Map<string,number>([[origin,1]]);for(const n of queue.slice(1)){counts.set(n,Math.min(NETWORK_LIMITS.alternatives+1,(parents.get(n)??[]).reduce((sum,e)=>sum+(counts.get(e.fromWarehouseId)??0),0)));}
 if(counts.get(destination)!>NETWORK_LIMITS.alternatives)return{status:"alternative_limit"};
 const paths:NetworkEdge[][]=[];function collect(node:string,suffix:NetworkEdge[]){if(node===origin){paths.push(suffix);return;}for(const e of parents.get(node)??[])collect(e.fromWarehouseId,[e,...suffix]);}collect(destination,[]);
 return{status:"available",paths,policy:"fewest_transfers"};
}
