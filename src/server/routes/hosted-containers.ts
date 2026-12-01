import {Hono} from "hono";
import {z} from "zod";
import {ExecutionError} from "@luna/execution-store";
import type {DrizzleDB} from "@/data";
import {AgentError} from "@/agents/agent-store";
import {AccountWorkerStore} from "@/agents/account-worker-store";
import {HostedContainerStore} from "@/hosted/hosted-container-store";
import {isGuardResponse,requireAdmin,requireDashboardOnly} from "../auth/guards";
import {getKernel} from "./kernel";

const workerGateway=()=>getKernel().executionRuntime?.gateway;
const upgradeBodySchema = z.object({
 upgradeWorker: z.boolean().optional(),
 upgradeImage: z.boolean().optional(),
 imageRef: z.string().min(1).max(512).optional(),
}).strict();
function onError(error:Error,c:any){
 if(error instanceof AgentError)return c.json({status:"error",code:error.code},error.status);
 if(error instanceof ExecutionError)return c.json({status:"error",code:error.code},error.status as 400);
 if(error instanceof z.ZodError || error instanceof SyntaxError)return c.json({status:"error",code:"invalid_request"},400);
 throw error;
}

/** Platform administration of hosted containers: specs, platform Workers and instance approval. */
export function createHostedAdminRoutes(db:DrizzleDB,getGateway=workerGateway){
 const store=new HostedContainerStore(db);
 const guard=(c:any)=>requireAdmin(c);
 return new Hono().onError(onError)
  .get("/specs",c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const usage=store.specUsageCounts();
   return c.json({specs:store.specsWithAvailability(true).map(spec=>({...spec,activeInstances:usage.get(spec.id)??0}))});
  })
  .post("/specs",async c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({spec:store.createSpec(auth.account.id,await c.req.json())},201);})
  .patch("/specs/:id",async c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({spec:store.updateSpec(c.req.param("id"),await c.req.json())});})
  .post("/workers/binding-code",c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const gateway=getGateway();
   if(!gateway)return c.json({status:"error",code:"runtime_not_ready"},503);
   c.header("Cache-Control","no-store");
   return c.json(gateway.createCode({accountId:auth.account.id,hosted:true}));
  })
  .get("/workers",c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const gateway=getGateway();const runtime=new Map((gateway?.list()??[]).map(worker=>[worker.workerId,worker]));
   const hosted=store.workers().map(worker=>{
    const live=runtime.get(worker.workerId);
    return {
     ...worker,
     connected:!!live?.connected,
     ready:!!live?.health?.ready,
     hosted:live?.health?.hosted??null,
     health:live?.health??null,
     lastHeartbeatAt:live?.lastHeartbeatAt ?? live?.lastSeen ?? null,
    };
   });
   const hostedIds=new Set(hosted.map(worker=>worker.workerId));
   const seen=new Set<string>();
   const candidates:{
    workerId:string;connected:boolean;ready:boolean;hosted:unknown;source:"platform"|"account";workerVersion:string|null;
   }[]=[];
   const pushCandidate=(workerId:string,source:"platform"|"account")=>{
    if(hostedIds.has(workerId)||seen.has(workerId))return;
    seen.add(workerId);
    const live=runtime.get(workerId);
    candidates.push({
     workerId,
     connected:!!live?.connected,
     ready:!!live?.health?.ready,
     hosted:live?.health?.hosted??null,
     source,
     workerVersion:live?.health?.workerVersion??null,
    });
   };
   // Platform-hosted pool workers bound via the hosted binding code are visible to every platform admin.
   for(const workerId of gateway?.hostedPoolWorkerIds()??[])pushCandidate(workerId,"platform");
   // Backward compatibility: an admin's own bound Workers can still be promoted if not already registered.
   for(const row of new AccountWorkerStore(db,()=>gateway?.scheduler.config.homeWorkerId).list(auth.account.id,{includeHosted:true})){
    pushCandidate(row.workerId,"account");
   }
   return c.json({workers:hosted,candidates});
  })
  .post("/workers/:workerId",async c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const workerId=c.req.param("workerId");
   const gateway=getGateway();
   const live=gateway?.list().find(worker=>worker.workerId===workerId && !worker.revoked);
   const verifiedHostedPool=Boolean(gateway?.isHostedPool(workerId) || live?.health?.hosted);
   return c.json({worker:store.registerWorker(auth.account.id,workerId,await c.req.json(),{verifiedHostedPool})},201);
  })
  .patch("/workers/:workerId",async c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({worker:store.updateWorker(auth.account.id,c.req.param("workerId"),await c.req.json())});})
  .post("/workers/:workerId/upgrade",async c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const workerId=c.req.param("workerId");
   const gateway=getGateway();
   if(!gateway)return c.json({status:"error",code:"runtime_not_ready"},503);
   if(!store.workerIds().has(workerId) && !gateway.isHostedPool(workerId))throw new AgentError("hosted_worker_not_found",404);
   const rawText=await c.req.text();
   const body=rawText.trim()?upgradeBodySchema.parse(JSON.parse(rawText)):{};
   const result=await gateway.upgradeWorker(workerId,body);
   return c.json({ok:true,result});
  })
  .delete("/workers/:workerId",c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;store.removeWorker(c.req.param("workerId"));return c.json({ok:true});})
  .get("/instances",async c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const status=c.req.query("status")?.split(",").filter(Boolean) as never;
   const rows=store.instances(status?{status}:undefined);
   const gateway=getGateway();
   const connected=new Set((gateway?.list()??[]).filter(w=>w.connected && !w.revoked).map(w=>w.workerId));
   const pairs=new Map<string,{workerId:string;agentId:string}>();
   for(const row of rows){
    if((row.status==="active" || row.status==="releasing") && row.workerId && connected.has(row.workerId)){
     pairs.set(`${row.workerId}:${row.agentId}`,{workerId:row.workerId,agentId:row.agentId});
    }
   }
   const usageByShadow=new Map<string,number>();
   if(gateway && pairs.size>0 && typeof gateway.scheduler?.workers?.client==="function"){
    await Promise.all([...pairs.values()].map(async ({workerId,agentId})=>{
     try{
      const body=await gateway.scheduler.workers.client(workerId)
       .call<{containers:{shadowId?:string;dataDiskUsedBytes?:number}[]}>(
        "GET",`/v1/containers?agentId=${encodeURIComponent(agentId)}`,undefined,AbortSignal.timeout(4000),
       );
      for(const container of body.containers??[]){
       if(container.shadowId && typeof container.dataDiskUsedBytes==="number"){
        usageByShadow.set(`${workerId}:${container.shadowId}`,container.dataDiskUsedBytes);
       }
      }
     }catch{/* ignore unreachable worker when enriching disk usage */}
    }));
   }
   return c.json({
    instances:rows.map(row=>{
     const used=row.workerId ? usageByShadow.get(`${row.workerId}:${row.shadowId}`) : undefined;
     return used===undefined ? row : {...row,dataDiskUsedBytes:used};
    }),
   });
  })
  .post("/instances/:id/approve",async c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const input=z.object({rootAllowed:z.boolean().optional(),workerId:z.string().min(1).optional()}).strict().parse(await c.req.json().catch(()=>({})));
   return c.json({instance:store.approve(auth.account.id,c.req.param("id"),input)});
  })
  .post("/instances/:id/reject",c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({instance:store.reject(auth.account.id,c.req.param("id"))});})
  .post("/instances/:id/spec",async c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const {specId}=z.object({specId:z.string().min(1)}).strict().parse(await c.req.json());
   return c.json({instance:store.changeSpec(auth.account.id,c.req.param("id"),specId)});
  })
  .post("/instances/:id/root",async c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const {rootAllowed}=z.object({rootAllowed:z.boolean()}).strict().parse(await c.req.json());
   return c.json({instance:store.setRootAllowed(auth.account.id,c.req.param("id"),rootAllowed)});
  })
  .post("/instances/:id/release",c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({instance:store.release(auth.account.id,c.req.param("id"),true)});});
}

/** The Agent owner's view of one Shadow: request a hosted container, see its state, withdraw or release it. */
export function createShadowHostedRoutes(db:DrizzleDB){
 const store=new HostedContainerStore(db);
 return new Hono().onError(onError)
  .get("/:agentId/hosted-specs",c=>{
   const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
   return c.json({specs:store.specsWithAvailability()});
  })
  .get("/:agentId/shadows/:shadowId/hosted",c=>{
   const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
   return c.json(store.forShadow(auth.account.id,{agentId:c.req.param("agentId"),shadowId:c.req.param("shadowId")}));
  })
  .post("/:agentId/shadows/:shadowId/hosted",async c=>{
   const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
   const {specId}=z.object({specId:z.string().min(1)}).strict().parse(await c.req.json());
   return c.json({instance:store.request(auth.account.id,{agentId:c.req.param("agentId"),shadowId:c.req.param("shadowId")},specId)},201);
  })
  .delete("/:agentId/shadows/:shadowId/hosted",c=>{
   const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
   const current=store.forShadow(auth.account.id,{agentId:c.req.param("agentId"),shadowId:c.req.param("shadowId")}).instance;
   if(!current)throw new AgentError("hosted_instance_not_found",404);
   return c.json({instance:store.release(auth.account.id,current.id)});
  });
}
