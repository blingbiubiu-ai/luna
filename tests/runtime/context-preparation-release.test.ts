import {expect,test} from "bun:test";
import {Database} from "bun:sqlite";
import {ContextPreparationManager} from "../../src/runtime/context-preparation";

const scope={agentId:"agent",shadowId:"shadow"};
const resources={publicRevision:"a".repeat(64),agentToolsRevision:"b".repeat(64),digest:"c".repeat(64)};
const input=(id:string,extra:Record<string,unknown>={})=>JSON.stringify({protocolVersion:2,invocationId:id,scope,resources,contextId:`ctx-${id}`,runnerId:`ctx-${id}`,scopeKey:`session:${id}`,runnerKind:"main",...extra});

test("preparations stored before the model gateway are cleaned once and every settled one is released",async()=>{
 const db=new Database(":memory:");
 const releases:{invocationId:string}[]=[];
 const scheduler={preparationSettled:()=>true,jobs:{list:()=>[]},
  workers:{reachable:()=>true,client:()=>({call:async(_m:string,_p:string,body:{invocationId:string})=>{releases.push(body);}})}} as unknown as ConstructorParameters<typeof ContextPreparationManager>[1];
 new ContextPreparationManager(db,scheduler);// creates the tables, as an older Service did
 const insert=db.prepare("INSERT INTO runtime_preparation_intents VALUES (?,?,'worker',1,'active',NULL)");
 // Written by a release before the model gateway (e.g. ca446239): carries modelProvider.
 insert.run("old",input("old",{modelProvider:{kind:"worker-plugin",pluginId:"trae-provider",providerId:"trae-code-cn"}}));
 insert.run("broken",JSON.stringify({protocolVersion:2,invocationId:"broken"}));
 insert.run("new",input("new"));
 db.prepare("INSERT INTO runtime_prepared_contexts VALUES ('ctx-old','{}',?)").run(input("old",{modelProvider:{kind:"worker-plugin"}}));

 const preparation=new ContextPreparationManager(db,scheduler);// startup of the new Service
 expect(db.query("SELECT count(*) AS n FROM runtime_preparation_intents WHERE json_type(input_json,'$.modelProvider') IS NOT NULL").get()).toEqual({n:0});
 expect(db.query("SELECT count(*) AS n FROM runtime_prepared_contexts WHERE json_type(input_json,'$.modelProvider') IS NOT NULL").get()).toEqual({n:0});
 expect(preparation.input("ctx-old")?.invocationId).toBe("old");

 await preparation.releaseSettled();
 expect(releases.map(r=>r.invocationId).sort()).toEqual(["new","old"]);
 const states=Object.fromEntries((db.query("SELECT invocation_id AS id,state,error FROM runtime_preparation_intents").all() as {id:string;state:string;error:string|null}[]).map(r=>[r.id,[r.state,r.error]]));
 expect(states).toEqual({old:["released",null],new:["released",null],broken:["active","invalid_preparation_record"]});
});

test("preparations on an unreachable Worker are skipped without writes, and released once it reconnects",async()=>{
 const db=new Database(":memory:");
 let online=false,calls=0;
 const scheduler={preparationSettled:()=>true,jobs:{list:()=>[]},
  workers:{reachable:()=>online,client:()=>({call:async()=>{calls++;}})}} as unknown as ConstructorParameters<typeof ContextPreparationManager>[1];
 const preparation=new ContextPreparationManager(db,scheduler);
 db.prepare("INSERT INTO runtime_preparation_intents VALUES ('p',?,'away',1,'active','worker_disconnected')").run(input("p"));
 const changes=()=>(db.query("SELECT total_changes() AS n").get() as {n:number}).n;
 const before=changes();
 for(let i=0;i<50;i++)await preparation.releaseSettled();
 expect(calls).toBe(0);expect(changes()).toBe(before);
 online=true;
 await preparation.releaseSettled();
 expect(calls).toBe(1);
 expect(db.query("SELECT state,error FROM runtime_preparation_intents").get()).toEqual({state:"released",error:null});
});

test("a release that keeps failing records its error once, not on every tick",async()=>{
 const db=new Database(":memory:");
 const scheduler={preparationSettled:()=>true,jobs:{list:()=>[]},
  workers:{reachable:()=>true,client:()=>({call:async()=>{throw new Error("refused");}})}} as unknown as ConstructorParameters<typeof ContextPreparationManager>[1];
 const preparation=new ContextPreparationManager(db,scheduler);
 db.prepare("INSERT INTO runtime_preparation_intents VALUES ('p',?,'w',1,'active',NULL)").run(input("p"));
 const changes=()=>(db.query("SELECT total_changes() AS n").get() as {n:number}).n;
 await preparation.releaseSettled();
 const after=changes();
 for(let i=0;i<20;i++)await preparation.releaseSettled();
 expect(changes()).toBe(after);
 expect(db.query("SELECT state,error FROM runtime_preparation_intents").get()).toEqual({state:"active",error:"preparation_release_unavailable"});
});
