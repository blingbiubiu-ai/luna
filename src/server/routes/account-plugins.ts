import {Hono} from "hono";
import {and,eq,ne} from "drizzle-orm";
import {z} from "zod";
import type {DrizzleDB} from "@/data";
import {lunaAgents} from "@/data/schema";
import {AgentError} from "@/agents/agent-store";
import {AccountPluginStore,PluginConfigConflictError,accountPluginWrite} from "@/plugins/account-plugin-store";
import type {PluginRegistry} from "@/plugins/registry";
import type {ModelProviderService} from "@/model-providers/service";
import {isGuardResponse,requireDashboardOnly} from "../auth/guards";

/** The signed-in account controls activation and write-only secrets for all of its Agents; installation remains a platform operation. */
export function createAccountPluginRoutes(db:DrizzleDB,registry:PluginRegistry,models?:ModelProviderService){
 const store=new AccountPluginStore(db,registry);
 const agentIds=(accountId:string)=>db.select({id:lunaAgents.id}).from(lunaAgents)
  .where(and(eq(lunaAgents.ownerAccountId,accountId),ne(lunaAgents.status,"deleted"))).all().map(row=>row.id);
 return new Hono().onError((error,c)=>{
  if(error instanceof PluginConfigConflictError)return c.json({status:"error",code:error.code,currentRevision:error.currentRevision},409);
  if(error instanceof AgentError)return c.json({status:"error",code:error.code},error.status);
  if(error instanceof z.ZodError || error instanceof SyntaxError)return c.json({status:"error",code:"invalid_request"},400);
  throw error;
 }).get("/plugins", c => {
  const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
  return c.json({ plugins: store.list(auth.account.id) });
 }).get("/plugins/:pluginId",c=>{
  const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
  return c.json(store.get(auth.account.id,c.req.param("pluginId")));
 }).put("/plugins/:pluginId",async c=>{
  const auth=requireDashboardOnly(c);if(isGuardResponse(auth))return auth;
  const body=accountPluginWrite.parse(await c.req.json());
  const saved=store.put(auth.account.id,c.req.param("pluginId"),body);
  if(!body.enabled && models)await Promise.all(agentIds(auth.account.id).map(agentId=>models.disable(auth.account.id,agentId,c.req.param("pluginId"))));
  return c.json(saved);
 });
}
