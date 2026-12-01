import {and,asc,eq} from "drizzle-orm";
import type {DrizzleDB} from "@/data";
import {accountWorkers,hostedWorkers} from "@/data/schema";
import {AgentError,AgentStore} from "./agent-store";
import {existsSync} from "node:fs";
import {join} from "node:path";
import {readPrivateJson} from "@luna/execution-store";
import {RuntimeConfig} from "@/runtime/config";
import {config} from "@/shared/config";
import {isPlatformAdministrator} from "@/server/policy/platform-administrator";

/** Runtime topology is deployment-owned; a client cannot mark its Worker as local. */
function configuredHomeWorkerId(): string | undefined {
 const file=config.sandbox.runtimeConfigFile ?? join(config.paths.home,"runtime","runtime.json");
 return existsSync(file) ? RuntimeConfig.parse(readPrivateJson(file)).homeWorkerId : undefined;
}

/** Workers bound to an account; every Agent of the account may use them. */
export class AccountWorkerStore {
 private readonly configuredHomeWorkerId=configuredHomeWorkerId();
 /** `hostedModeWorkers`: Workers reporting hosted mode (`--hosted`), excluded from admission even before registration. */
 constructor(private readonly db:DrizzleDB,private readonly homeWorkerId?:string|(()=>string|undefined),private readonly hostedModeWorkers?:()=>Iterable<string>){}
 /** The deployment's same-host Worker is reserved for platform administrators. */
 canUse(accountId:string,workerId:string):boolean {
  const localId=(typeof this.homeWorkerId==="function" ? this.homeWorkerId() : this.homeWorkerId) ?? this.configuredHomeWorkerId;
  return workerId!==localId || isPlatformAdministrator(this.db,accountId);
 }
 requireWorkerAccess(accountId:string,workerId:string):void {
  if(!this.canUse(accountId,workerId))throw new AgentError("local_worker_admin_required",403);
 }
 /** Platform Workers registered for hosted containers serve only hosted instances, never the owner's Agents. */
 private hosted():Set<string>{return new Set(this.db.select({id:hostedWorkers.workerId}).from(hostedWorkers).all().map(row=>row.id));}
 list(accountId:string,options?:{includeHosted?:boolean}){
  const hosted=options?.includeHosted ? new Set<string>() : this.hosted();
  if(!options?.includeHosted){for(const id of this.hostedModeWorkers?.()??[])hosted.add(id);}
  return this.db.select().from(accountWorkers).where(eq(accountWorkers.accountId,accountId)).orderBy(asc(accountWorkers.workerId)).all()
   .filter(row=>this.canUse(accountId,row.workerId) && !hosted.has(row.workerId));
 }
 owns(accountId:string,workerId:string):boolean {
  return this.canUse(accountId,workerId) && !!this.row(accountId,workerId) && !this.hosted().has(workerId);
 }
 requireOwned(accountId:string,workerId:string):void {
  this.requireWorkerAccess(accountId,workerId);
  if(!this.row(accountId,workerId))throw new AgentError("worker_assignment_not_found",404);
 }
 /** Only call with the Worker owner verified by the Runtime or the pairing code. */
 add(accountId:string,workerId:string):void {
  this.requireWorkerAccess(accountId,workerId);
  this.db.insert(accountWorkers).values({accountId,workerId,paused:false,updatedByAccountId:accountId,updatedAt:Date.now()})
   .onConflictDoNothing().run();
 }
 remove(accountId:string,workerId:string):void {
  this.requireOwned(accountId,workerId);
  this.db.delete(accountWorkers).where(and(eq(accountWorkers.accountId,accountId),eq(accountWorkers.workerId,workerId))).run();
 }
 setPaused(accountId:string,workerId:string,paused:boolean):void {
  this.requireOwned(accountId,workerId);
  this.db.update(accountWorkers).set({paused,updatedByAccountId:accountId,updatedAt:Date.now()})
   .where(and(eq(accountWorkers.accountId,accountId),eq(accountWorkers.workerId,workerId))).run();
 }
 /** Internal admission lookup: the owner's Workers, never a default grant to local/global Workers. */
 allowed(agentId:string,options?:{includePaused?:boolean}):string[] {
  const agent=new AgentStore(this.db).get(agentId);
  if(agent.status!=="active")throw new AgentError("agent_disabled",409);
  const ids=this.db.select({id:accountWorkers.workerId}).from(accountWorkers)
   .where(and(eq(accountWorkers.accountId,agent.ownerAccountId),options?.includePaused ? undefined : eq(accountWorkers.paused,false)))
   .orderBy(asc(accountWorkers.workerId)).all().map(row=>row.id).filter(id=>this.canUse(agent.ownerAccountId,id));
  const hosted=this.hosted();
  for(const id of this.hostedModeWorkers?.()??[])hosted.add(id);
  return ids.filter(id=>!hosted.has(id));
 }
 private row(accountId:string,workerId:string){
  return this.db.select().from(accountWorkers).where(and(eq(accountWorkers.accountId,accountId),eq(accountWorkers.workerId,workerId))).get();
 }
}
