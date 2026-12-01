import {afterEach,beforeEach,expect,test} from "bun:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Hono} from "hono";
import {eq} from "drizzle-orm";
import {DataConnection} from "@/data";
import * as schema from "@/data/schema";
import {setLunaHome} from "@/shared";
import {fixturePlatformAdmin,fixtureScope} from "../helpers/platform-fixtures";
import {AccountWorkerStore} from "@/agents/account-worker-store";
import {ShadowRootAccessStore} from "@/agents/shadow-root-access-store";
import {ShadowWorkerRoutingStore} from "@/agents/shadow-worker-routing-store";
import {HostedContainerStore} from "@/hosted/hosted-container-store";
import {renderWorkerInstallScript} from "@/runtime/worker-release";
import {createHostedAdminRoutes,createShadowHostedRoutes} from "@/server/routes/hosted-containers";

let home:string,connection:DataConnection<typeof schema>,store:HostedContainerStore;
let alice:ReturnType<typeof fixtureScope>,bob:ReturnType<typeof fixtureScope>;
beforeEach(()=>{
 home=mkdtempSync(join(tmpdir(),"luna-hosted-"));setLunaHome(home);connection=new DataConnection(schema);
 alice=fixtureScope(connection.db,"alice");bob=fixtureScope(connection.db,"bob");fixturePlatformAdmin(connection.db,"admin");
 store=new HostedContainerStore(connection.db);
 const workers=new AccountWorkerStore(connection.db);workers.add("admin","pool-1");workers.add("admin","pool-2");workers.add("alice","alice-own");
});
afterEach(()=>{connection.close();rmSync(home,{recursive:true,force:true});});
const small={name:"S",cpus:2,memoryMib:4096,diskGib:20,systemDiskGib:20};
function pool(cpus=4,memoryMib=8192,diskGib=80,workerId="pool-1"){return store.registerWorker("admin",workerId,{cpus,memoryMib,diskGib});}

test("approval reserves capacity, counting data plus system disk, and refuses an approval that would overcommit",()=>{
 const spec=store.createSpec("admin",small);pool(4,8192,80);
 const first=store.request("alice",alice,spec.id);
 expect(()=>store.request("alice",alice,spec.id)).toThrow("hosted_instance_exists");
 expect(store.approve("admin",first.id,{rootAllowed:true})).toMatchObject({status:"active",workerId:"pool-1",rootAllowed:true});
 // 2C/4G/(20+20)G used: one more fits by CPU and memory, but disk (40+40) reaches exactly 80.
 expect(store.specsWithAvailability()[0]?.availableCount).toBe(1);
 const second=store.request("bob",bob,spec.id);
 expect(store.approve("admin",second.id).workerId).toBe("pool-1");
 expect(store.specsWithAvailability()[0]?.availableCount).toBe(0);
 const charlie=fixtureScope(connection.db,"charlie");const third=store.request("charlie",charlie,spec.id);
 expect(()=>store.approve("admin",third.id)).toThrow("hosted_capacity_unavailable");
 pool(2,4096,40,"pool-2");expect(store.approve("admin",third.id).workerId).toBe("pool-2");
 expect(store.workers().find(w=>w.workerId==="pool-1")).toMatchObject({instances:2,allocated:{cpus:4,memoryMib:8192,diskGib:80}});
 expect(()=>store.updateWorker("admin","pool-1",{cpus:3})).toThrow("hosted_capacity_below_allocated");
 expect(()=>store.removeWorker("pool-1")).toThrow("hosted_worker_in_use");
});

test("specs in use cannot be resized; a resize of an instance must still fit its Worker",()=>{
 const spec=store.createSpec("admin",{...small,systemDiskGib:15});const big=store.createSpec("admin",{name:"L",cpus:8,memoryMib:16384,diskGib:100,systemDiskGib:30});
 pool(4,8192,80);const instance=store.request("alice",alice,spec.id);store.approve("admin",instance.id);
 expect(store.limits(alice.shadowId)?.systemDiskGib).toBe(15);
 expect(()=>store.updateSpec(spec.id,{cpus:4})).toThrow("hosted_spec_in_use");
 expect(()=>store.updateSpec(spec.id,{systemDiskGib:25})).toThrow("hosted_spec_in_use");
 expect(store.updateSpec(spec.id,{name:"Small"}).name).toBe("Small");
 expect(store.updateSpec(big.id,{systemDiskGib:25}).systemDiskGib).toBe(25);
 expect(()=>store.changeSpec("admin",instance.id,big.id)).toThrow("hosted_capacity_unavailable");
 const medium=store.createSpec("admin",{name:"M",cpus:4,memoryMib:8192,diskGib:40,systemDiskGib:25});
 expect(store.changeSpec("admin",instance.id,medium.id).specId).toBe(medium.id);
 expect(store.limits(alice.shadowId)?.systemDiskGib).toBe(25);
 store.updateSpec(big.id,{status:"disabled"});
 expect(()=>store.request("bob",bob,big.id)).toThrow("hosted_spec_disabled");
 expect(store.specs().map(s=>s.name)).not.toContain("L");
});

test("an active instance pins admission and the bound Worker; hosted Workers never serve ordinary Agents",()=>{
 const spec=store.createSpec("admin",small);pool();
 const workers=new AccountWorkerStore(connection.db);
 expect(workers.list("admin").map(r=>r.workerId)).toEqual(["pool-2"]);
 expect(workers.allowed(fixtureScope(connection.db,"admin").agentId)).toEqual(["pool-2"]);
 expect(workers.list("admin",{includeHosted:true}).map(r=>r.workerId)).toEqual(["pool-1","pool-2"]);
 expect(store.limits(alice.shadowId)).toBeUndefined();
 const instance=store.request("alice",alice,spec.id);expect(store.limits(alice.shadowId)).toBeUndefined();
 store.approve("admin",instance.id);
 expect(store.limits(alice.shadowId)).toEqual({workerId:"pool-1",cpus:2,memoryMib:4096,dataDiskGib:20,systemDiskGib:20,rootAllowed:false});
 expect(store.agentWorkerIds(alice.agentId)).toEqual(["pool-1"]);
 // Owner routing is fixed while hosted.
 expect(()=>new ShadowWorkerRoutingStore(connection.db).save("alice",alice,{mode:"bound",workerId:"alice-own"})).toThrow("hosted_instance_routes_shadow");
});

test("a Worker reporting hosted mode serves no ordinary Agent even before it is registered",()=>{
 const agentId=fixtureScope(connection.db,"admin").agentId;
 expect(new AccountWorkerStore(connection.db,undefined,()=>["pool-1"]).allowed(agentId)).toEqual(["pool-2"]);
 expect(new AccountWorkerStore(connection.db,undefined,()=>["pool-1"]).list("admin").map(r=>r.workerId)).toEqual(["pool-2"]);
 expect(new AccountWorkerStore(connection.db).allowed(agentId)).toEqual(["pool-1","pool-2"]);
});

test("root needs the owner's switch and, when hosted, the administrator's allowance",()=>{
 const spec=store.createSpec("admin",small);pool();
 connection.db.insert(schema.shadowRootAccess).values({shadowId:alice.shadowId,agentId:alice.agentId,enabled:true,updatedByAccountId:"alice",updatedAt:1}).run();
 const root=new ShadowRootAccessStore(connection.db);expect(root.enabled(alice.shadowId)).toBe(true);
 const instance=store.request("alice",alice,spec.id);store.approve("admin",instance.id);
 expect(root.enabled(alice.shadowId)).toBe(false);
 store.setRootAllowed("admin",instance.id,true);expect(root.enabled(alice.shadowId)).toBe(true);
});

test("release: pending is withdrawn, active keeps capacity while releasing, and a deleted Shadow is released",()=>{
 const spec=store.createSpec("admin",small);pool();
 const pending=store.request("alice",alice,spec.id);
 expect(()=>store.release("bob",pending.id)).toThrow();
 expect(store.release("alice",pending.id).status).toBe("released");
 const instance=store.request("alice",alice,spec.id);store.approve("admin",instance.id);
 expect(store.release("alice",instance.id).status).toBe("releasing");
 expect(store.limits(alice.shadowId)).toBeUndefined();
 expect(store.workers()[0]!.instances).toBe(1);
 expect(store.releasing().map(i=>i.id)).toEqual([instance.id]);
 store.finishRelease(instance.id);expect(store.workers()[0]!.instances).toBe(0);
 const again=store.request("alice",alice,spec.id);store.approve("admin",again.id);
 connection.db.update(schema.agentShadows).set({status:"deleted"}).where(eq(schema.agentShadows.id,alice.shadowId)).run();
 expect(store.releasing().map(i=>i.id)).toEqual([again.id]);
 const rejected=store.request("bob",bob,spec.id);expect(store.reject("admin",rejected.id).status).toBe("rejected");
});

test("administration requires a platform administrator; the Shadow view requires its owner",async()=>{
 const app=(actor:string)=>new Hono().use("*",async(c,next)=>{
  (c as any).set("dashboardAuthSession",{authenticated:true,account:{id:actor,name:actor,provider:"test"}});
  (c as any).set("lunaRequestAuthKind","dashboard-cookie");(c as any).set("lunaAuthorizationDb",connection.db);await next();
 }).route("/hosted",createHostedAdminRoutes(connection.db,()=>undefined)).route("/agents",createShadowHostedRoutes(connection.db));
 const json={method:"POST",headers:{"content-type":"application/json"}};
 expect((await app("alice").request("/hosted/specs",{...json,body:JSON.stringify(small)})).status).toBe(403);
 const created=await app("admin").request("/hosted/specs",{...json,body:JSON.stringify(small)});expect(created.status).toBe(201);
 const {spec}=await created.json() as any;
 expect((await app("admin").request("/hosted/workers/pool-1",{...json,body:JSON.stringify({cpus:4,memoryMib:8192,diskGib:80})})).status).toBe(201);
 expect(await (await app("admin").request("/hosted/workers")).json()).toMatchObject({workers:[{workerId:"pool-1",connected:false}],candidates:[{workerId:"pool-2"}]});
 const path=`/agents/${alice.agentId}/shadows/${alice.shadowId}/hosted`;
 expect((await app("bob").request(path)).status).toBe(403);
 expect((await app("alice").request(path,{...json,body:JSON.stringify({specId:spec.id})})).status).toBe(201);
 const view=await (await app("alice").request(path)).json() as any;expect(view.instance.status).toBe("pending");expect(view.specs).toHaveLength(1);
 const pending=await (await app("admin").request("/hosted/instances?status=pending")).json() as any;
 expect(pending.instances.map((i:any)=>i.shadowName)).toHaveLength(1);
 expect((await app("alice").request(`/hosted/instances/${view.instance.id}/approve`,{...json,body:"{}"})).status).toBe(403);
 expect(await (await app("admin").request(`/hosted/instances/${view.instance.id}/approve`,{...json,body:JSON.stringify({rootAllowed:false})})).json()).toMatchObject({instance:{status:"active",workerId:"pool-1"}});
 expect(await (await app("alice").request(path,{method:"DELETE"})).json()).toMatchObject({instance:{status:"releasing"}});
});

test("hosted binding codes, platform pool visibility across admins, upgrade route, and install.sh --hosted",async()=>{
 fixturePlatformAdmin(connection.db,"admin-2");
 const hostedPool=new Set<string>(["hosted-node-1"]);
 const upgraded:unknown[]=[];
 const createdTargets:unknown[]=[];
 const fakeGateway={
  scheduler:{config:{homeWorkerId:"local"}},
  createCode(target:unknown){createdTargets.push(target);return {code:"hosted-code-123",expiresAt:Date.now()+60_000};},
  hostedPoolWorkerIds:()=>[...hostedPool],
  isHostedPool:(id:string)=>hostedPool.has(id),
  list:()=>[{workerId:"hosted-node-1",connected:true,revoked:false,health:{ready:true,workerVersion:"1.2.3",capabilities:["worker-upgrade-v1"],hosted:{dataDiskQuota:true,systemDiskLimit:true,networkIsolation:true,reasons:[]}},lastHeartbeatAt:1234}],
  upgradeWorker:async(workerId:string,body:unknown)=>{upgraded.push({workerId,body});return {accepted:true};},
 } as any;
 const app=(actor:string)=>new Hono().use("*",async(c,next)=>{
  (c as any).set("dashboardAuthSession",{authenticated:true,account:{id:actor,name:actor,provider:"test"}});
  (c as any).set("lunaRequestAuthKind","dashboard-cookie");(c as any).set("lunaAuthorizationDb",connection.db);await next();
 }).route("/hosted",createHostedAdminRoutes(connection.db,()=>fakeGateway));

 // Non-admin cannot issue hosted binding codes.
 expect((await app("alice").request("/hosted/workers/binding-code",{method:"POST"})).status).toBe(403);
 const codeRes=await app("admin").request("/hosted/workers/binding-code",{method:"POST"});
 expect(codeRes.status).toBe(200);
 expect(createdTargets).toEqual([{accountId:"admin",hosted:true}]);

 // Second platform admin sees the platform-bound hosted candidate and can register it without owning it in account_workers.
 const workersBefore=await (await app("admin-2").request("/hosted/workers")).json() as any;
 expect(workersBefore.candidates).toEqual([expect.objectContaining({workerId:"hosted-node-1",source:"platform",connected:true})]);
 const regRes=await app("admin-2").request("/hosted/workers/hosted-node-1",{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({cpus:8,memoryMib:16384,diskGib:200}),
 });
 expect(regRes.status).toBe(201);

 // Admin can trigger upgrade on registered hosted worker.
 const upRes=await app("admin-2").request("/hosted/workers/hosted-node-1/upgrade",{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({upgradeWorker:true,upgradeImage:false}),
 });
 expect(upRes.status).toBe(200);
 expect(upgraded).toEqual([{workerId:"hosted-node-1",body:{upgradeWorker:true,upgradeImage:false}}]);

 // install.sh supports --hosted flag.
 const script=renderWorkerInstallScript();
 expect(script).toContain("--hosted) HOSTED=\"1\"; shift ;;");
 expect(script).toContain("INIT_ARGS+=(--hosted)");
});

test("spec maxInstances caps availableCount, blocks approval over cap, and remains editable while in use",()=>{
 const spec=store.createSpec("admin",{...small,maxInstances:1});
 pool(8,16384,200);
 // Physical capacity fits 4, but maxInstances caps availableCount to 1.
 expect(store.specsWithAvailability()[0]?.availableCount).toBe(1);
 const first=store.request("alice",alice,spec.id);
 store.approve("admin",first.id);
 expect(store.specsWithAvailability()[0]?.availableCount).toBe(0);
 const second=store.request("bob",bob,spec.id);
 expect(()=>store.approve("admin",second.id)).toThrow("hosted_spec_quota_reached");
 // Admin can raise maxInstances even while spec is in use.
 expect(store.updateSpec(spec.id,{maxInstances:2}).maxInstances).toBe(2);
 expect(store.specsWithAvailability()[0]?.availableCount).toBe(1);
 expect(store.approve("admin",second.id).status).toBe("active");
 // Clearing maxInstances (null) restores pure physical capacity calculation.
 expect(store.updateSpec(spec.id,{maxInstances:null}).maxInstances).toBeNull();
 expect(store.specsWithAvailability()[0]?.availableCount).toBe(2);
});
