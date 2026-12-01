import {randomUUID} from "node:crypto";
import {and,asc,desc,eq,inArray} from "drizzle-orm";
import {z} from "zod";
import type {DrizzleDB} from "@/data";
import {accountWorkers,agentShadows,hostedInstances,hostedSpecs,hostedWorkers,lunaAgents} from "@/data/schema";
import {AgentError,AgentStore,type AgentScope} from "@/agents/agent-store";

const HOLDING=["active","releasing"] as const;
const OPEN=["pending","active","releasing"] as const;

const SpecBase={
 name:z.string().trim().min(1).max(64),
 cpus:z.number().positive().max(256),
 memoryMib:z.number().int().min(256).max(4*1024*1024),
 diskGib:z.number().int().min(1).max(64*1024),
 systemDiskGib:z.number().int().min(1).max(4096),
 maxInstances:z.number().int().min(0).max(10000).nullable(),
};
export const SpecInput=z.object({...SpecBase,systemDiskGib:SpecBase.systemDiskGib.default(10),maxInstances:SpecBase.maxInstances.optional().default(null)}).strict();
const SpecUpdateInput=z.object(SpecBase).partial().extend({status:z.enum(["active","disabled"]).optional()}).strict();
export const HostedWorkerInput=z.object({
 cpus:z.number().positive().max(4096),
 memoryMib:z.number().int().positive(),
 diskGib:z.number().int().positive(),
}).strict();

export type HostedSpec=typeof hostedSpecs.$inferSelect;
export type HostedWorker=typeof hostedWorkers.$inferSelect;
export type HostedInstance=typeof hostedInstances.$inferSelect;
export interface Capacity{cpus:number;memoryMib:number;diskGib:number}

/** The limits a hosted Shadow's container runs with. Data disk is the spec size; the system disk is per Worker. */
export interface HostedLimits{workerId:string;cpus:number;memoryMib:number;dataDiskGib:number;systemDiskGib:number;rootAllowed:boolean}

/**
 * Hosted containers: preset specs, platform Workers with allocatable capacity, and one instance per
 * Shadow. Capacity is reserved when an administrator approves and returned when release finishes,
 * so the sum of holding instances on a Worker never exceeds what it was registered with.
 */
export class HostedContainerStore {
 constructor(private readonly db:DrizzleDB){}

 // Specs
 specs(includeDisabled=false):HostedSpec[]{
  return this.db.select().from(hostedSpecs).where(includeDisabled?undefined:eq(hostedSpecs.status,"active")).orderBy(asc(hostedSpecs.cpus),asc(hostedSpecs.memoryMib)).all();
 }
 /** How many additional instances of each spec can currently fit across accepting hosted Workers, bounded by optional maxInstances. */
 availableCounts(specs:Pick<HostedSpec,"id"|"cpus"|"memoryMib"|"diskGib"|"systemDiskGib"|"maxInstances">[]):Map<string,number>{
  const accepting=this.workers().filter(worker=>worker.accepting);
  const holding=this.holdingCountsBySpec();
  const counts=new Map<string,number>();
  for(const spec of specs){
   let physical=0;
   for(const worker of accepting){
    const remCpus=Math.max(0,worker.cpus-worker.allocated.cpus);
    const remMem=Math.max(0,worker.memoryMib-worker.allocated.memoryMib);
    const remDisk=Math.max(0,worker.diskGib-worker.allocated.diskGib);
    const diskCost=spec.diskGib+spec.systemDiskGib;
    const fits=Math.floor(Math.min((remCpus+1e-9)/spec.cpus,remMem/spec.memoryMib,remDisk/diskCost));
    if(fits>0)physical+=fits;
   }
   const limit=spec.maxInstances;
   const total=limit===null || limit===undefined ? physical : Math.min(physical,Math.max(0,limit-(holding.get(spec.id)??0)));
   counts.set(spec.id,total);
  }
  return counts;
 }
 private holdingCountsBySpec(exceptInstanceId?:string):Map<string,number>{
  const rows=this.db.select({id:hostedInstances.id,specId:hostedInstances.specId}).from(hostedInstances).where(inArray(hostedInstances.status,[...HOLDING])).all();
  const counts=new Map<string,number>();
  for(const row of rows){
   if(row.id===exceptInstanceId)continue;
   counts.set(row.specId,(counts.get(row.specId)??0)+1);
  }
  return counts;
 }
 specsWithAvailability(includeDisabled=false):(HostedSpec & {availableCount:number})[]{
  const list=this.specs(includeDisabled);
  const counts=this.availableCounts(list);
  return list.map(spec=>({...spec,availableCount:counts.get(spec.id)??0}));
 }
 specUsageCounts():Map<string,number>{
  const rows=this.db.select({specId:hostedInstances.specId}).from(hostedInstances).where(inArray(hostedInstances.status,[...OPEN])).all();
  const counts=new Map<string,number>();
  for(const row of rows)counts.set(row.specId,(counts.get(row.specId)??0)+1);
  return counts;
 }
 createSpec(actor:string,raw:unknown):HostedSpec{
  const input=SpecInput.parse(raw);const now=Date.now();
  if(this.db.select().from(hostedSpecs).where(eq(hostedSpecs.name,input.name)).get())throw new AgentError("hosted_spec_name_taken",409);
  const row={id:randomUUID(),...input,status:"active" as const,createdByAccountId:actor,createdAt:now,updatedAt:now};
  this.db.insert(hostedSpecs).values(row).run();
  return row;
 }
 /** Sizes are immutable once any instance uses the spec; disable it and create another instead. */
 updateSpec(id:string,raw:unknown):HostedSpec{
  const input=SpecUpdateInput.parse(raw);
  return this.db.transaction(()=>{
   const spec=this.requireSpec(id);
   const resized=(["cpus","memoryMib","diskGib","systemDiskGib"] as const).some(key=>input[key]!==undefined && input[key]!==spec[key]);
   if(resized && this.db.select({id:hostedInstances.id}).from(hostedInstances).where(and(eq(hostedInstances.specId,id),inArray(hostedInstances.status,[...OPEN]))).get())
    throw new AgentError("hosted_spec_in_use",409);
   if(input.name && input.name!==spec.name && this.db.select().from(hostedSpecs).where(eq(hostedSpecs.name,input.name)).get())throw new AgentError("hosted_spec_name_taken",409);
   this.db.update(hostedSpecs).set({...input,updatedAt:Date.now()}).where(eq(hostedSpecs.id,id)).run();
   return this.requireSpec(id);
  });
 }
 private requireSpec(id:string):HostedSpec{
  const spec=this.db.select().from(hostedSpecs).where(eq(hostedSpecs.id,id)).get();
  if(!spec)throw new AgentError("hosted_spec_not_found",404);
  return spec;
 }

 // Hosted Workers
 workerIds():Set<string>{return new Set(this.db.select({id:hostedWorkers.workerId}).from(hostedWorkers).all().map(row=>row.id));}
 workers():(HostedWorker & {allocated:Capacity;instances:number})[]{
  return this.db.select().from(hostedWorkers).orderBy(asc(hostedWorkers.workerId)).all().map(worker=>({...worker,...this.allocated(worker.workerId)}));
 }
 /** A platform-bound Worker (or an administrator's bound Worker) becomes a registered hosted Worker. */
 registerWorker(actor:string,workerId:string,raw:unknown,options?:{verifiedHostedPool?:boolean}):HostedWorker{
  const input=HostedWorkerInput.parse(raw);
  return this.db.transaction(()=>{
   if(!options?.verifiedHostedPool && !this.db.select().from(accountWorkers).where(and(eq(accountWorkers.accountId,actor),eq(accountWorkers.workerId,workerId))).get())
    throw new AgentError("worker_assignment_not_found",404);
   if(this.db.select().from(hostedWorkers).where(eq(hostedWorkers.workerId,workerId)).get())throw new AgentError("hosted_worker_exists",409);
   const row={workerId,...input,accepting:true,updatedByAccountId:actor,updatedAt:Date.now()};
   this.db.insert(hostedWorkers).values(row).run();
   return row;
  });
 }
 updateWorker(actor:string,workerId:string,raw:unknown):HostedWorker{
  const input=HostedWorkerInput.partial().extend({accepting:z.boolean().optional()}).strict().parse(raw);
  return this.db.transaction(()=>{
   const worker=this.requireWorker(workerId);
   const changes=Object.fromEntries(Object.entries(input).filter(([,value])=>value!==undefined)) as Partial<HostedWorker>;
   const next={...worker,...changes};
   const used=this.allocated(workerId).allocated;
   if(used.cpus>next.cpus || used.memoryMib>next.memoryMib || used.diskGib>next.diskGib)throw new AgentError("hosted_capacity_below_allocated",409);
   this.db.update(hostedWorkers).set({...changes,updatedByAccountId:actor,updatedAt:Date.now()}).where(eq(hostedWorkers.workerId,workerId)).run();
   return this.requireWorker(workerId);
  });
 }
 removeWorker(workerId:string):void{
  this.db.transaction(()=>{
   this.requireWorker(workerId);
   if(this.db.select({id:hostedInstances.id}).from(hostedInstances).where(and(eq(hostedInstances.workerId,workerId),inArray(hostedInstances.status,[...HOLDING]))).get())
    throw new AgentError("hosted_worker_in_use",409);
   this.db.delete(hostedWorkers).where(eq(hostedWorkers.workerId,workerId)).run();
  });
 }
 private requireWorker(workerId:string):HostedWorker{
  const worker=this.db.select().from(hostedWorkers).where(eq(hostedWorkers.workerId,workerId)).get();
  if(!worker)throw new AgentError("hosted_worker_not_found",404);
  return worker;
 }
 /** Each holding instance takes its spec's CPU, memory, data disk, and system disk. */
 private allocated(workerId:string,except?:string):{allocated:Capacity;instances:number}{
  const rows=this.db.select({id:hostedInstances.id,cpus:hostedSpecs.cpus,memoryMib:hostedSpecs.memoryMib,diskGib:hostedSpecs.diskGib,systemDiskGib:hostedSpecs.systemDiskGib})
   .from(hostedInstances).innerJoin(hostedSpecs,eq(hostedSpecs.id,hostedInstances.specId))
   .where(and(eq(hostedInstances.workerId,workerId),inArray(hostedInstances.status,[...HOLDING]))).all().filter(row=>row.id!==except);
  return {instances:rows.length,allocated:rows.reduce((sum,row)=>({cpus:sum.cpus+row.cpus,memoryMib:sum.memoryMib+row.memoryMib,diskGib:sum.diskGib+row.diskGib+row.systemDiskGib}),{cpus:0,memoryMib:0,diskGib:0})};
 }
 private fits(worker:HostedWorker,spec:HostedSpec,except?:string):boolean{
  const {allocated}=this.allocated(worker.workerId,except);
  return allocated.cpus+spec.cpus<=worker.cpus+1e-9 && allocated.memoryMib+spec.memoryMib<=worker.memoryMib
   && allocated.diskGib+spec.diskGib+spec.systemDiskGib<=worker.diskGib;
 }

 // Instances
 instances(filter?:{status?:HostedInstance["status"][]}):(HostedInstance & {spec:HostedSpec;agentName:string;shadowName:string;ownerAccountId:string})[]{
  return this.db.select({instance:hostedInstances,spec:hostedSpecs,agentName:lunaAgents.name,ownerAccountId:lunaAgents.ownerAccountId,shadowName:agentShadows.name})
   .from(hostedInstances).innerJoin(hostedSpecs,eq(hostedSpecs.id,hostedInstances.specId))
   .innerJoin(lunaAgents,eq(lunaAgents.id,hostedInstances.agentId)).innerJoin(agentShadows,eq(agentShadows.id,hostedInstances.shadowId))
   .where(filter?.status ? inArray(hostedInstances.status,filter.status) : undefined).orderBy(desc(hostedInstances.createdAt)).all()
   .map(row=>({...row.instance,spec:row.spec,agentName:row.agentName,shadowName:row.shadowName,ownerAccountId:row.ownerAccountId}));
 }
 /** The Shadow's open request or instance, if any, with the specs its owner may choose from. */
 forShadow(actor:string,scope:AgentScope){
  this.authorizeOwner(actor,scope);
  const instance=this.open(scope.shadowId);
  return {instance:instance ? {...instance,spec:this.requireSpec(instance.specId)} : null,specs:this.specsWithAvailability()};
 }
 private open(shadowId:string):HostedInstance|undefined{
  return this.db.select().from(hostedInstances).where(and(eq(hostedInstances.shadowId,shadowId),inArray(hostedInstances.status,[...OPEN]))).get();
 }
 request(actor:string,scope:AgentScope,specId:string):HostedInstance{
  return this.db.transaction(()=>{
   this.authorizeOwner(actor,scope);
   const spec=this.requireSpec(specId);
   if(spec.status!=="active")throw new AgentError("hosted_spec_disabled",409);
   if(this.open(scope.shadowId))throw new AgentError("hosted_instance_exists",409);
   const now=Date.now();
   const row={id:randomUUID(),...scope,specId,workerId:null,rootAllowed:false,status:"pending" as const,requestedByAccountId:actor,decidedByAccountId:null,createdAt:now,updatedAt:now};
   this.db.insert(hostedInstances).values(row).run();
   return row;
  });
 }
 /** Reserve capacity on the named or the first fitting accepting Worker. */
 approve(admin:string,id:string,input:{rootAllowed?:boolean|undefined;workerId?:string|undefined}={}):HostedInstance{
  return this.db.transaction(()=>{
   const instance=this.requireInstance(id);
   if(instance.status!=="pending")throw new AgentError("hosted_instance_not_pending",409);
   const spec=this.requireSpec(instance.specId);
   if(spec.maxInstances!==null && (this.holdingCountsBySpec().get(spec.id)??0)>=spec.maxInstances)throw new AgentError("hosted_spec_quota_reached",409);
   const candidates=this.db.select().from(hostedWorkers).where(eq(hostedWorkers.accepting,true)).orderBy(asc(hostedWorkers.workerId)).all()
    .filter(worker=>!input.workerId || worker.workerId===input.workerId);
   const worker=candidates.find(candidate=>this.fits(candidate,spec));
   if(!worker)throw new AgentError("hosted_capacity_unavailable",409);
   this.db.update(hostedInstances).set({status:"active",workerId:worker.workerId,rootAllowed:input.rootAllowed??false,decidedByAccountId:admin,updatedAt:Date.now()})
    .where(eq(hostedInstances.id,id)).run();
   return this.requireInstance(id);
  });
 }
 reject(admin:string,id:string):HostedInstance{
  const instance=this.requireInstance(id);
  if(instance.status!=="pending")throw new AgentError("hosted_instance_not_pending",409);
  this.db.update(hostedInstances).set({status:"rejected",decidedByAccountId:admin,updatedAt:Date.now()}).where(eq(hostedInstances.id,id)).run();
  return this.requireInstance(id);
 }
 /** Resizing stays on the same Worker; it must still fit there. */
 changeSpec(admin:string,id:string,specId:string):HostedInstance{
  return this.db.transaction(()=>{
   const instance=this.requireInstance(id);
   if(instance.status!=="active" && instance.status!=="pending")throw new AgentError("hosted_instance_not_open",409);
   const spec=this.requireSpec(specId);
   if(spec.status!=="active")throw new AgentError("hosted_spec_disabled",409);
   if(instance.status==="active" && spec.maxInstances!==null && (this.holdingCountsBySpec(id).get(spec.id)??0)>=spec.maxInstances)
    throw new AgentError("hosted_spec_quota_reached",409);
   if(instance.workerId && !this.fits(this.requireWorker(instance.workerId),spec,id))throw new AgentError("hosted_capacity_unavailable",409);
   this.db.update(hostedInstances).set({specId,decidedByAccountId:admin,updatedAt:Date.now()}).where(eq(hostedInstances.id,id)).run();
   return this.requireInstance(id);
  });
 }
 setRootAllowed(admin:string,id:string,rootAllowed:boolean):HostedInstance{
  const instance=this.requireInstance(id);
  if(instance.status!=="active")throw new AgentError("hosted_instance_not_active",409);
  this.db.update(hostedInstances).set({rootAllowed,decidedByAccountId:admin,updatedAt:Date.now()}).where(eq(hostedInstances.id,id)).run();
  return this.requireInstance(id);
 }
 /** Owner or administrator. A pending request is withdrawn; an active instance starts releasing (its data is purged). */
 release(actor:string,id:string,admin=false):HostedInstance{
  return this.db.transaction(()=>{
   const instance=this.requireInstance(id);
   if(!admin)this.authorizeOwner(actor,{agentId:instance.agentId,shadowId:instance.shadowId});
   if(instance.status==="pending")this.db.update(hostedInstances).set({status:"released",updatedAt:Date.now()}).where(eq(hostedInstances.id,id)).run();
   else if(instance.status==="active")this.db.update(hostedInstances).set({status:"releasing",updatedAt:Date.now()}).where(eq(hostedInstances.id,id)).run();
   else if(instance.status!=="releasing")throw new AgentError("hosted_instance_not_open",409);
   return this.requireInstance(id);
  });
 }
 /** Instances whose Shadow or Agent was deleted or disabled start releasing; returns the ones still to purge. */
 releasing():HostedInstance[]{
  this.db.transaction(()=>{
   const gone=this.db.select({id:hostedInstances.id,status:hostedInstances.status}).from(hostedInstances)
    .innerJoin(agentShadows,eq(agentShadows.id,hostedInstances.shadowId)).innerJoin(lunaAgents,eq(lunaAgents.id,hostedInstances.agentId))
    .where(and(inArray(hostedInstances.status,["pending","active"]),inArray(agentShadows.status,["deleted"]))).all()
    .concat(this.db.select({id:hostedInstances.id,status:hostedInstances.status}).from(hostedInstances).innerJoin(lunaAgents,eq(lunaAgents.id,hostedInstances.agentId))
     .where(and(inArray(hostedInstances.status,["pending","active"]),eq(lunaAgents.status,"deleted"))).all());
   for(const row of gone)this.db.update(hostedInstances).set({status:row.status==="pending"?"released":"releasing",updatedAt:Date.now()}).where(eq(hostedInstances.id,row.id)).run();
  });
  return this.db.select().from(hostedInstances).where(eq(hostedInstances.status,"releasing")).all();
 }
 finishRelease(id:string):void{
  this.db.update(hostedInstances).set({status:"released",updatedAt:Date.now()}).where(and(eq(hostedInstances.id,id),eq(hostedInstances.status,"releasing"))).run();
 }
 /** Hosted Workers holding this Agent's active or releasing instances, so its owner can open those containers. */
 agentWorkerIds(agentId:string):string[]{
  return [...new Set(this.db.select({id:hostedInstances.workerId}).from(hostedInstances)
   .where(and(eq(hostedInstances.agentId,agentId),inArray(hostedInstances.status,[...HOLDING]))).all().map(row=>row.id!))];
 }
 /** The running placement and limits of a Shadow with an active instance. */
 limits(shadowId:string):HostedLimits|undefined{
  const row=this.db.select({instance:hostedInstances,spec:hostedSpecs,worker:hostedWorkers}).from(hostedInstances)
   .innerJoin(hostedSpecs,eq(hostedSpecs.id,hostedInstances.specId)).innerJoin(hostedWorkers,eq(hostedWorkers.workerId,hostedInstances.workerId))
   .where(and(eq(hostedInstances.shadowId,shadowId),eq(hostedInstances.status,"active"))).get();
  if(!row)return;
  return {workerId:row.worker.workerId,cpus:row.spec.cpus,memoryMib:row.spec.memoryMib,dataDiskGib:row.spec.diskGib,systemDiskGib:row.spec.systemDiskGib,rootAllowed:row.instance.rootAllowed};
 }
 requireInstance(id:string):HostedInstance{
  const row=this.db.select().from(hostedInstances).where(eq(hostedInstances.id,id)).get();
  if(!row)throw new AgentError("hosted_instance_not_found",404);
  return row;
 }
 private authorizeOwner(actor:string,scope:AgentScope):void{
  const agents=new AgentStore(this.db);agents.requireOwner(actor,scope.agentId);
  const shadow=agents.shadow(scope.shadowId);
  if(shadow.agentId!==scope.agentId)throw new AgentError("scope_mismatch",409);
  if(shadow.status==="deleted")throw new AgentError("shadow_deleted",409);
 }
}
