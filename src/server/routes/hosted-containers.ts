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
  .get("/specs",c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({specs:store.specs(true)});})
  .post("/specs",async c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({spec:store.createSpec(auth.account.id,await c.req.json())},201);})
  .patch("/specs/:id",async c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({spec:store.updateSpec(c.req.param("id"),await c.req.json())});})
  .get("/workers",c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const gateway=getGateway();const runtime=new Map((gateway?.list()??[]).map(worker=>[worker.workerId,worker]));
   const hosted=store.workers().map(worker=>{
    const live=runtime.get(worker.workerId);
    return {...worker,connected:!!live?.connected,ready:!!live?.health?.ready,hosted:live?.health?.hosted??null};
   });
   const hostedIds=new Set(hosted.map(worker=>worker.workerId));
   // The administrator's own bound Workers that can still be registered as platform Workers.
   const candidates=new AccountWorkerStore(db,()=>gateway?.scheduler.config.homeWorkerId).list(auth.account.id,{includeHosted:true})
    .filter(row=>!hostedIds.has(row.workerId)).map(row=>({workerId:row.workerId,connected:!!runtime.get(row.workerId)?.connected}));
   return c.json({workers:hosted,candidates});
  })
  .post("/workers/:workerId",async c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({worker:store.registerWorker(auth.account.id,c.req.param("workerId"),await c.req.json())},201);})
  .patch("/workers/:workerId",async c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;return c.json({worker:store.updateWorker(auth.account.id,c.req.param("workerId"),await c.req.json())});})
  .delete("/workers/:workerId",c=>{const auth=guard(c);if(isGuardResponse(auth))return auth;store.removeWorker(c.req.param("workerId"));return c.json({ok:true});})
  .get("/instances",c=>{
   const auth=guard(c);if(isGuardResponse(auth))return auth;
   const status=c.req.query("status")?.split(",").filter(Boolean) as never;
   return c.json({instances:store.instances(status?{status}:undefined)});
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
   return c.json({specs:store.specs()});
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
