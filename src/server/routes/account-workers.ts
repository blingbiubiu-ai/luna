import {Hono} from "hono";
import type {ContentfulStatusCode} from "hono/utils/http-status";
import {z} from "zod";
import {ExecutionError} from "@luna/execution-store";
import type {DrizzleDB} from "@/data";
import {AgentError} from "@/agents/agent-store";
import {AccountWorkerStore} from "@/agents/account-worker-store";
import {isGuardResponse,requireDashboardOnly} from "../auth/guards";
import {getKernel} from "./kernel";

const workerGateway = () => getKernel().executionRuntime?.gateway;
const upgradeBodySchema = z.object({
 upgradeWorker: z.boolean().optional(),
 upgradeImage: z.boolean().optional(),
 imageRef: z.string().min(1).max(512).optional(),
}).strict();

/** Workers bound to the signed-in account; every Agent of the account can use them. */
export function createAccountWorkerRoutes(db: DrizzleDB, getGateway = workerGateway) {
 const store=new AccountWorkerStore(
  db,
  ()=>getGateway()?.scheduler.config.homeWorkerId,
  ()=>(getGateway()?.list()??[]).filter(worker=>worker.health?.hosted).map(worker=>worker.workerId),
 );
 return new Hono().onError((error,c)=>{
  if(error instanceof AgentError)return c.json({status:"error",code:error.code},error.status);
  if(error instanceof ExecutionError)return c.json({status:"error",code:error.code},error.status as ContentfulStatusCode);
  if(error instanceof z.ZodError || error instanceof SyntaxError)return c.json({status:"error",code:"invalid_request"},400);
  throw error;
 }).get("/workers",c=>{
  const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
  const assignments=store.list(auth.account.id).map(({workerId,paused,updatedAt})=>({workerId,paused,updatedAt}));
  const assignedIds=new Set(assignments.map(row=>row.workerId));
  const gateway=getGateway();
  const workers=gateway?.list().flatMap(worker=>{
   if(!assignedIds.has(worker.workerId))return [];
   const {workerId,connected,revoked,draining,health}=worker;
   return [{workerId,connected,revoked,draining,health,owned:gateway.owner(workerId)===auth.account.id,local:gateway.isLocal(workerId),lastHeartbeatAt:worker.lastHeartbeatAt ?? worker.lastSeen}];
  }) ?? [];
  return c.json({assignments,workers,canManageWorkers:true});
 }).post("/workers/binding-code",c=>{
  const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
  const gateway=getGateway();
  if(!gateway)return c.json({status:"error",code:"runtime_not_ready"},503);
  c.header("Cache-Control","no-store");
  return c.json(gateway.createCode({accountId:auth.account.id}));
 }).delete("/workers/:workerId",c=>{
  const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
  const workerId=c.req.param("workerId");
  const gateway=getGateway();
  if(!gateway)return c.json({status:"error",code:"runtime_not_ready"},503);
  store.requireWorkerAccess(auth.account.id,workerId);
  if(gateway.isLocal(workerId))throw new AgentError("local_worker_cannot_unbind",409);
  if(gateway.owner(workerId)!==auth.account.id)throw new AgentError("worker_access_denied",403);
  store.remove(auth.account.id,workerId);
  return c.json({ok:true});
 }).post("/workers/:workerId/upgrade", async c => {
  const auth = requireDashboardOnly(c);
  if (isGuardResponse(auth)) return auth;
  const workerId = c.req.param("workerId");
  store.requireOwned(auth.account.id,workerId);
  const gateway = getGateway();
  if (!gateway) return c.json({status:"error",code:"runtime_not_ready"},503);
  if (gateway.owner(workerId) !== auth.account.id && !gateway.isLocal(workerId)) {
   throw new AgentError("worker_access_denied", 403);
  }
  const rawText = await c.req.text();
  const body = rawText.trim() ? upgradeBodySchema.parse(JSON.parse(rawText)) : {};
  const result = await gateway.upgradeWorker(workerId, body);
  return c.json({ ok: true, result });
 }).post("/workers/:workerId/:action", c => {
  const auth = requireDashboardOnly(c);
  if (isGuardResponse(auth)) return auth;
  const workerId = c.req.param("workerId");
  const action = z.enum(["drain", "resume"]).parse(c.req.param("action"));
  store.requireOwned(auth.account.id,workerId);
  const gateway = getGateway();
  if (!gateway) return c.json({status:"error",code:"runtime_not_ready"},503);
  const worker = gateway.list().find(row => row.workerId === workerId && !row.revoked);
  if (!worker) throw new AgentError("worker_not_registered", 409);
  // Pausing stops new placements for every Agent of this account; assigned Jobs can finish.
  store.setPaused(auth.account.id, workerId, action === "drain");
  return c.json({ok:true});
 });
}
