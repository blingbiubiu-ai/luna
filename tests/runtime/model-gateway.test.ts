import {afterEach,expect,test} from "bun:test";
import {Database} from "bun:sqlite";
import {existsSync,mkdtempSync,rmSync,statSync,symlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {canonicalJson} from "../../src/plugins/marketplace/checksums";
import type {ModelProviderReference} from "@luna/runner-protocol";
import {fixtureModelRelease} from "../fixtures/worker-model-release";
import {ModelGatewayManager} from "../../apps/model-gateway/src/manager";
import {installModelRelease} from "../../apps/model-gateway/src/release";
import {adminHandler,startGateway} from "../../apps/model-gateway/src/server";
import {WorkerModelLogins} from "../../apps/model-gateway/src/logins";
import {anthropicRequestToResponses,streamResponsesToAnthropicSse} from "../../apps/model-gateway/src/anthropic-bridge";

const cleanup:(()=>Promise<void>|void)[]=[];
afterEach(async()=>{for(const close of cleanup.splice(0))await close();});
function harness(idleMs?:number){
 const home=mkdtempSync(join(tmpdir(),"luna-gateway-")),db=new Database(":memory:");
 const manager=new ModelGatewayManager(db as never,home,idleMs);
 cleanup.push(async()=>{await manager.close();db.close();rmSync(home,{recursive:true,force:true});});
 return {home,db,manager};
}
async function account(manager:ModelGatewayManager,ownerId="alice",expectedRevision:string|null=null,requestId=crypto.randomUUID(),release=fixtureModelRelease()){
 manager.install(release);
 const summary=await manager.importAccount({ownerId,pluginId:release.pluginId,providerId:release.providerId,releaseSha256:release.releaseSha256,expectedRevision,requestId,credential:{token:"fixture-secret"}});
 const reference:ModelProviderReference={kind:"gateway-plugin",pluginId:release.pluginId,providerId:release.providerId,accountId:summary.accountId,credentialRevision:summary.credentialRevision,releaseSha256:release.releaseSha256};
 return {summary,reference};
}
const grant=(manager:ModelGatewayManager,reference:ModelProviderReference,overrides:Record<string,unknown>={})=>manager.grant({
 grantId:"job-1",ownerId:"alice",reference,model:"fixture-model",sessionId:"agent:context",expiresAt:Date.now()+60_000,...overrides});
const request=(key:string,body:unknown)=>new Request("http://gateway/model/v1/responses",{method:"POST",headers:{authorization:`Bearer ${key}`,"content-type":"application/json"},body:JSON.stringify(body)});

test("release validation rejects tampering, path escape, symlinks and mutated cache",()=>{
 const {home}=harness();const release=fixtureModelRelease();installModelRelease(home,release);
 const broken=structuredClone(release);broken.files[0]!.content=Buffer.from("bad").toString("base64");expect(()=>installModelRelease(home,broken)).toThrow("model_release_files_invalid");
 const escaped=structuredClone(release);escaped.files[0]!.path="../outside";expect(()=>installModelRelease(home,escaped)).toThrow("model_release_path_invalid");
 symlinkSync(tmpdir(),join(home,"plugins","releases","other"));expect(()=>installModelRelease(home,{...release,pluginId:"other"})).toThrow("model_release_symlink");
});

test("logins are encrypted at rest, owned by one account, immutable per revision and import is CAS/idempotent",async()=>{
 const {manager,db,home}=harness();const id=crypto.randomUUID();const first=await account(manager,"alice",null,id);
 expect((statSync(join(home,"secrets","master.key")).mode&0o077)).toBe(0);
 expect(JSON.stringify(db.query("SELECT * FROM model_accounts").all())).not.toContain("fixture-secret");
 expect((await account(manager,"alice",null,id)).summary.credentialRevision).toBe(first.summary.credentialRevision);
 await expect(account(manager,"alice",null)).rejects.toThrow("model_account_conflict");
 // Another account cannot use Alice's login, even with her exact reference.
 expect(()=>manager.accounts.credential("bob",first.reference)).toThrow();
 expect(()=>grant(manager,first.reference,{ownerId:"bob"})).toThrow();
 const second=await account(manager,"alice",first.summary.credentialRevision);
 expect(second.summary.credentialRevision).not.toBe(first.summary.credentialRevision);
 expect(manager.accounts.credential("alice",first.reference)).toEqual({token:"fixture-secret"});
 // A release digest change for the same owner/plugin/provider/account/revision still decrypts cleanly.
 expect(manager.accounts.credential("alice",{...first.reference,releaseSha256:"b".repeat(64)})).toEqual({token:"fixture-secret"});
 db.query("UPDATE model_accounts SET tag=? WHERE revision=?").run(Buffer.alloc(16).toString("base64"),first.summary.credentialRevision);
 expect(()=>manager.accounts.credential("alice",first.reference)).toThrow();
});

test("a Job key names one owner login and model, streams Responses and renews to the same key",async()=>{
 const {manager}=harness();const {reference}=await account(manager);
 const issued=grant(manager,reference);
 expect(grant(manager,reference,{expiresAt:Date.now()+120_000}).apiKey).toBe(issued.apiKey);
 expect((await manager.fetch(new Request("http://gateway/model/v1/models"))).status).toBe(401);
 expect(await (await manager.fetch(new Request("http://gateway/model/v1/models",{headers:{authorization:`Bearer ${issued.apiKey}`}}))).json()).toMatchObject({data:[{id:"fixture-model"}]});
 expect((await manager.fetch(request(issued.apiKey,{model:"other"}))).status).toBe(403);
 expect((await manager.fetch(new Request("http://gateway/v1/import",{method:"POST",headers:{authorization:`Bearer ${issued.apiKey}`}}))).status).toBe(404);
 const streamed=await manager.fetch(request(issued.apiKey,{model:"fixture-model",stream:true,input:[{type:"function_call_output",call_id:"c",output:"ok"}],tools:[{type:"function",name:"tool",parameters:{}}]}));
 expect(streamed.headers.get("content-type")).toBe("text/event-stream");expect(await streamed.text()).toContain("response.completed");
 const plain=await (await manager.fetch(request(issued.apiKey,{model:"fixture-model",input:"hello"}))).json() as any;
 expect(plain.received.input).toBe("hello");expect(plain.sessionId).toBe("agent:context");
 expect(()=>grant(manager,reference,{model:"missing"})).toThrow("model_not_available");
});

test("revocation, expiry and plugin disable end a key; the live grant list feeds Service reconciliation",async()=>{
 const {manager}=harness();const {reference}=await account(manager);
 const a=grant(manager,reference,{grantId:"job-a"}),b=grant(manager,reference,{grantId:"job-b",expiresAt:Date.now()+40});
 expect(manager.grantIds()).toEqual(["job-a","job-b"]);
 await Bun.sleep(60);
 expect((await manager.fetch(request(b.apiKey,{model:"fixture-model"}))).status).toBe(401);
 expect(manager.grantIds()).toEqual(["job-a"]);
 const slow=await manager.fetch(request(a.apiKey,{model:"fixture-model",input:"slow"}));const reader=slow.body!.getReader();await reader.read();
 expect(manager.revoke("job-a")).toEqual({revoked:1});
 await expect((async()=>{for(;;){const next=await reader.read();if(next.done)return "done";}})()).rejects.toThrow();
 expect((await manager.fetch(request(a.apiKey,{model:"fixture-model"}))).status).toBe(401);
 const c=grant(manager,reference,{grantId:"job-c"});manager.disable("alice",reference.pluginId);
 expect((await manager.fetch(request(c.apiKey,{model:"fixture-model"}))).status).toBe(401);
});

test("disabling a plugin ends every owner's login and key; a new login enables it again",async()=>{
 const {manager}=harness();const alice=await account(manager,"alice"),bob=await account(manager,"bob");
 const a=grant(manager,alice.reference,{grantId:"job-alice"}),b=grant(manager,bob.reference,{grantId:"job-bob",ownerId:"bob"});
 expect(manager.accounts.enabledPluginIds()).toEqual([alice.reference.pluginId]);
 const admin=adminHandler(manager,"admin-token");
 const call=(method:string,path:string,body?:unknown)=>admin(new Request(`http://admin${path}`,{method,headers:{authorization:"Bearer admin-token","content-type":"application/json"},...(body?{body:JSON.stringify(body)}:{})}));
 expect(await (await call("GET","/v1/plugins")).json()).toEqual({pluginIds:[alice.reference.pluginId]});
 expect((await call("POST","/v1/disable-plugin",{pluginId:alice.reference.pluginId})).status).toBe(200);
 for(const key of [a.apiKey,b.apiKey])expect((await manager.fetch(request(key,{model:"fixture-model"}))).status).toBe(401);
 expect(manager.grantIds()).toEqual([]);
 expect(()=>grant(manager,alice.reference,{grantId:"job-again"})).toThrow("model_provider_disabled");
 expect(await (await call("GET","/v1/plugins")).json()).toEqual({pluginIds:[]});
 const again=await account(manager,"alice",alice.summary.credentialRevision);
 expect(grant(manager,again.reference,{grantId:"job-new"}).apiKey).toBeTruthy();
 expect(manager.accounts.enabledPluginIds()).toEqual([alice.reference.pluginId]);
});

test("concurrent requests of one login are all served; a crash fails once and the next request rebuilds the child",async()=>{
 const {manager}=harness();const {reference}=await account(manager);
 const keys=["j1","j2","j3"].map(grantId=>grant(manager,reference,{grantId}).apiKey);
 const slow=await manager.fetch(request(keys[0]!,{model:"fixture-model",input:"slow"}));const reader=slow.body!.getReader();await reader.read();
 // While one stream is open, more requests of the same owner are not refused with 429.
 const results=await Promise.all(keys.map(key=>manager.fetch(request(key,{model:"fixture-model",input:"hello"}))));
 expect(results.map(r=>r.status)).toEqual([200,200,200]);await Promise.all(results.map(r=>r.text()));await reader.cancel();
 expect((await manager.fetch(request(keys[1]!,{model:"fixture-model",input:"crash"}))).status).toBe(502);
 await Bun.sleep(50);const next=await manager.fetch(request(keys[1]!,{model:"fixture-model"}));expect(next.status).toBe(200);await next.text();
});

test("an idle adapter child is stopped and the next request starts it again",async()=>{
 const {manager}=harness(1);const {reference}=await account(manager);const {apiKey}=grant(manager,reference);
 expect((await (await manager.fetch(request(apiKey,{model:"fixture-model"}))).text())).toContain("LUNA_AGENT_PROFILE_OK");
 await Bun.sleep(20);
 const processes=(manager as any).processes as Map<string,{reapIfIdle(ms:number):Promise<boolean>}>;
 expect((await Promise.all([...processes.values()].map(child=>child.reapIfIdle(1)))).some(Boolean)).toBe(true);
 expect((await (await manager.fetch(request(apiKey,{model:"fixture-model"}))).text())).toContain("LUNA_AGENT_PROFILE_OK");
});

test("the admin listener requires the gateway token and keys keep working through listeners without Service",async()=>{
 const {manager}=harness();const token="t".repeat(43);const {reference}=await account(manager);
 const admin=adminHandler(manager,token);
 expect((await admin(new Request("http://127.0.0.1/v1/health"))).status).toBe(401);
 expect((await admin(new Request("http://127.0.0.1/v1/health",{headers:{authorization:"Bearer "+"x".repeat(43)}}))).status).toBe(401);
 const issued=await (await admin(new Request("http://127.0.0.1/v1/grants",{method:"POST",headers:{authorization:`Bearer ${token}`},
  body:JSON.stringify({grantId:"job-9",ownerId:"alice",reference,model:"fixture-model",sessionId:"agent:ctx",expiresAt:Date.now()+60_000})}))).json() as {apiKey:string};
 const listeners=startGateway(manager,token,{modelHost:"127.0.0.1",modelPort:0,adminPort:0});
 cleanup.push(()=>{listeners.model.stop(true);listeners.admin.stop(true);});
 // Only the gateway is involved: this is the path a container uses while Service restarts.
 const response=await fetch(`http://127.0.0.1:${listeners.model.port}/model/v1/responses`,{method:"POST",headers:{authorization:`Bearer ${issued.apiKey}`,"content-type":"application/json"},body:JSON.stringify({model:"fixture-model",input:"hi"})});
 expect(response.status).toBe(200);expect(await response.text()).toContain("LUNA_AGENT_PROFILE_OK");
 // Large model payloads (>16 MiB, e.g. multi-screenshot contexts) are not capped by the gateway or adapter child.
 const large=await fetch(`http://127.0.0.1:${listeners.model.port}/model/v1/responses`,{method:"POST",headers:{authorization:`Bearer ${issued.apiKey}`,"content-type":"application/json"},body:JSON.stringify({model:"fixture-model",input:"a".repeat(17*1024*1024)})});
 expect(large.status).toBe(200);expect(await large.text()).toContain("LUNA_AGENT_PROFILE_OK");
 expect((await fetch(`http://127.0.0.1:${listeners.model.port}/v1/grants`,{headers:{authorization:`Bearer ${token}`}})).status).toBe(401);
});

test("the gateway forwards cache usage and retry-after while filtering unrelated response headers",async()=>{
 const {manager}=harness();const release=fixtureModelRelease();const file=release.files.find(f=>f.path==="worker.js")!;
 let code=Buffer.from(file.content,"base64").toString().replace('const input=await request.json();','const input=await request.json();if(input.input==="rate-limit")return Response.json({error:{type:"rate_limit_error"}},{status:429,headers:{"retry-after":"7","set-cookie":"private-provider-cookie"}});');
 code=code.replace('usage:{input_tokens:5,output_tokens:5,total_tokens:10}','usage:{input_tokens:1200,output_tokens:40,total_tokens:1240,input_tokens_details:{cached_tokens:1000,cache_write_tokens:100},output_tokens_details:{reasoning_tokens:12}}');
 file.content=Buffer.from(code).toString("base64");const sums=JSON.parse(release.checksums);sums.files.find((f:any)=>f.path==="worker.js").sha256=createHash("sha256").update(code).digest("hex");release.checksums=canonicalJson(sums);release.releaseSha256=createHash("sha256").update(release.checksums).digest("hex");
 const {reference}=await account(manager,"alice",null,crypto.randomUUID(),release);const {apiKey}=grant(manager,reference);
 const limited=await manager.fetch(request(apiKey,{model:"fixture-model",input:"rate-limit"}));expect(limited.status).toBe(429);expect(limited.headers.get("retry-after")).toBe("7");expect(limited.headers.get("set-cookie")).toBeNull();await limited.text();
 const stream=await (await manager.fetch(request(apiKey,{model:"fixture-model",stream:true,input:"hello"}))).text();
 const event=stream.split("\n").filter(l=>l.startsWith("data: ")).map(l=>JSON.parse(l.slice(6))).find((e:any)=>e.type==="response.completed");
 expect(event.response.usage.input_tokens_details).toEqual({cached_tokens:1000,cache_write_tokens:100});expect(event.response.usage.output_tokens_details.reasoning_tokens).toBe(12);
});

test("gateway login owns flow scope, imports exactly once and never returns the credential to Service",async()=>{
 const input={ownerId:"alice",pluginId:"plugin",providerId:"provider",releaseSha256:"a".repeat(64),flowId:"flow",expectedRevision:null,callbackUrl:"https://luna.example/callback"};
 let accepted=false,saves=0,cancelled=false;const summary:any={name:"account",credentialRevision:"revision"};
 const logins=new WorkerModelLogins(async(_input,path)=>{
  if(path==="/login/start")return Response.json({id:"plugin-flow",authorizationUrl:"https://sso.example/authorize"});
  if(path==="/login/callback"){accepted=true;return Response.json({accepted:true});}
  if(path==="/login/cancel"){cancelled=true;return Response.json({cancelled:true});}
  return Response.json(accepted?{state:"ready",credential:{access:"private-token"}}:{state:"pending"});
 },async(_input,credential:any)=>{expect(credential.access).toBe("private-token");saves++;return summary;});
 expect((await logins.start(input)).flowId).toBe("flow");
 expect(await logins.poll("flow","alice")).toEqual({state:"pending"});
 await expect(logins.callback("flow","bob",{})).rejects.toThrow("model_login_inactive");
 await logins.callback("flow","alice",{});const [a,b]=await Promise.all([logins.poll("flow","alice"),logins.poll("flow","alice")]);
 expect(a).toEqual({state:"ready",account:summary});expect(b).toEqual(a);expect(JSON.stringify(a)).not.toContain("private-token");expect(saves).toBe(1);expect(cancelled).toBe(true);
 await expect(logins.start({...input,ownerId:"bob"})).rejects.toThrow("model_login_conflict");
});

test("Anthropic /model/v1/messages translates requests, streaming SSE, tool_use, cache usage and count_tokens over Responses adapters",async()=>{
 const {manager}=harness();
 const release=fixtureModelRelease();
 const file=release.files.find(f=>f.path==="worker.js")!;
 const code=Buffer.from(file.content,"base64").toString().replace(
  'usage:{input_tokens:5,output_tokens:5,total_tokens:10}',
  'usage:{input_tokens:1200,output_tokens:40,total_tokens:1240,input_tokens_details:{cached_tokens:1000,cache_write_tokens:100},output_tokens_details:{reasoning_tokens:12}}',
 );
 file.content=Buffer.from(code).toString("base64");
 const sums=JSON.parse(release.checksums);
 sums.files.find((f:any)=>f.path==="worker.js").sha256=createHash("sha256").update(code).digest("hex");
 release.checksums=canonicalJson(sums);
 release.releaseSha256=createHash("sha256").update(release.checksums).digest("hex");

 const {reference}=await account(manager,"alice",null,crypto.randomUUID(),release);
 const {apiKey}=grant(manager,reference);

 // count_tokens works with x-api-key auth
 const countRes=await manager.fetch(new Request("http://gateway/model/v1/messages/count_tokens",{
  method:"POST",headers:{"x-api-key":apiKey,"content-type":"application/json"},
  body:JSON.stringify({model:"fixture-model",system:"Be helpful.",messages:[{role:"user",content:"hello world"}]}),
 }));
 expect(countRes.status).toBe(200);
 expect((await countRes.json() as any).input_tokens).toBeGreaterThan(0);

 // non-streaming /v1/messages with x-api-key auth
 const plainRes=await manager.fetch(new Request("http://gateway/model/v1/messages",{
  method:"POST",headers:{"x-api-key":apiKey,"content-type":"application/json"},
  body:JSON.stringify({
   model:"fixture-model",
   max_tokens:512,
   system:[{type:"text",text:"You are Claude."}],
   tools:[{name:"read_file",description:"Read file",input_schema:{type:"object",properties:{path:{type:"string"}}}}],
   messages:[
    {role:"user",content:[{type:"text",text:"hi"}]},
    {role:"assistant",content:[{type:"thinking",thinking:"plan",signature:"sig-1"},{type:"tool_use",id:"call_1",name:"read_file",input:{path:"a.ts"}}]},
    {role:"user",content:[{type:"tool_result",tool_use_id:"call_1",content:"file-body"}]},
   ],
  }),
 }));
 expect(plainRes.status).toBe(200);
 const plainBody=await plainRes.json() as any;
 expect(plainBody.type).toBe("message");
 expect(plainBody.role).toBe("assistant");
 expect(plainBody.content[0]).toMatchObject({type:"text",text:"LUNA_AGENT_PROFILE_OK"});
 expect(plainBody.usage).toEqual({input_tokens:100,output_tokens:40,cache_read_input_tokens:1000,cache_creation_input_tokens:100});

 // streaming /v1/messages with Bearer auth and exact cache subtraction
 const streamRes=await manager.fetch(new Request("http://gateway/model/v1/messages",{
  method:"POST",headers:{authorization:`Bearer ${apiKey}`,"content-type":"application/json"},
  body:JSON.stringify({model:"fixture-model",max_tokens:512,stream:true,messages:[{role:"user",content:"hello"}]}),
 }));
 expect(streamRes.status).toBe(200);
 expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
 const sseText=await streamRes.text();
 expect(sseText).toContain("event: message_start");
 expect(sseText).toContain("event: content_block_delta");
 expect(sseText).toContain("LUNA_AGENT_PROFILE_OK");
 expect(sseText).toContain('"input_tokens":100');
 expect(sseText).toContain('"cache_read_input_tokens":1000');
 expect(sseText).toContain('"cache_creation_input_tokens":100');
 expect(sseText).toContain("event: message_stop");

 // wrong model returns Anthropic error envelope
 const badModel=await manager.fetch(new Request("http://gateway/model/v1/messages",{
  method:"POST",headers:{"x-api-key":apiKey,"content-type":"application/json"},
  body:JSON.stringify({model:"other-model",max_tokens:64,messages:[{role:"user",content:"hi"}]}),
 }));
 expect(badModel.status).toBe(403);
 expect(await badModel.json()).toMatchObject({type:"error",error:{type:"permission_error",message:"model_not_allowed"}});

 // Magpie-aligned edge cases: reasoning_text replay, multimodal tool_result, empty-arg tool_use, thinking signature, output_text.done fallback
 const translated=anthropicRequestToResponses({
  model:"fixture-model",
  messages:[
   {role:"assistant",content:[{type:"thinking",thinking:"step 1",signature:"sig-x"},{type:"tool_use",id:"call_empty",name:"ping",input:{}}]},
   {role:"user",content:[{type:"tool_result",tool_use_id:"call_empty",content:[{type:"text",text:"shot"},{type:"image",source:{type:"base64",media_type:"image/png",data:"AAAA"}}]}]},
  ],
 },"fixture-model") as any;
 expect(translated.input[0]).toMatchObject({type:"reasoning",content:[{type:"reasoning_text",text:"step 1"}],encrypted_content:"sig-x"});
 expect(translated.input[2]).toMatchObject({type:"function_call_output",call_id:"call_empty",output:[{type:"input_text",text:"shot"},{type:"input_image",image_url:"data:image/png;base64,AAAA"}]});

 const rawSse=[
  'data: {"type":"response.reasoning_text.delta","item_id":"r1","delta":"hmm"}\n\n',
  'data: {"type":"response.output_item.done","item":{"type":"reasoning","id":"r1","encrypted_content":"sig-2"}}\n\n',
  'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc1","call_id":"call_0","name":"ping"}}\n\n',
  'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc1","call_id":"call_0","name":"ping","arguments":""}}\n\n',
  'data: {"type":"response.output_text.done","text":"done-fallback"}\n\n',
  'data: {"type":"response.completed","response":{"id":"r_1","model":"fixture-model","usage":{"input_tokens":50,"output_tokens":5}}}\n\n',
 ].join("");
 const converted=await new Response(streamResponsesToAnthropicSse(new ReadableStream({
  start(c){c.enqueue(new TextEncoder().encode(rawSse));c.close();},
 }),"fixture-model",{onFinish(){},onAbort(){}})).text();
 expect(converted).toContain('"content_block":{"type":"thinking","thinking":"","signature":""}');
 expect(converted).toContain('"signature_delta","signature":"sig-2"');
 expect(converted).toContain('"partial_json":"{}"');
 expect(converted).toContain('"text":"done-fallback"');
 expect(converted).toContain('"stop_reason":"tool_use"');
});

test("native anthropic providers pass /model/v1/messages straight through without Responses translation",async()=>{
 const {manager}=harness();
 const release=fixtureModelRelease();
 const manifestFile=release.files.find(f=>f.path==="manifest.json")!;
 const manifest=JSON.parse(Buffer.from(manifestFile.content,"base64").toString());
 manifest.workerModelProviders[0].protocols=["anthropic"];
 const manifestText=JSON.stringify(manifest);
 manifestFile.content=Buffer.from(manifestText).toString("base64");
 const workerFile=release.files.find(f=>f.path==="worker.js")!;
 const workerCode=Buffer.from(workerFile.content,"base64").toString().replace(
  "async respond(",
  'async messages(_cred,request){const body=await request.json();return Response.json({id:"msg_native",type:"message",role:"assistant",model:body.model,content:[{type:"text",text:"NATIVE_ANTHROPIC:"+body.messages[0].content}],stop_reason:"end_turn",stop_sequence:null,usage:{input_tokens:7,output_tokens:3,cache_read_input_tokens:42}});},async respond(',
 );
 workerFile.content=Buffer.from(workerCode).toString("base64");
 const sums=JSON.parse(release.checksums);
 sums.files.find((f:any)=>f.path==="manifest.json").sha256=createHash("sha256").update(manifestText).digest("hex");
 sums.files.find((f:any)=>f.path==="worker.js").sha256=createHash("sha256").update(workerCode).digest("hex");
 release.checksums=canonicalJson(sums);
 release.releaseSha256=createHash("sha256").update(release.checksums).digest("hex");

 const {reference}=await account(manager,"alice",null,crypto.randomUUID(),release);
 const {apiKey}=grant(manager,reference);
 const res=await manager.fetch(new Request("http://gateway/model/v1/messages",{
  method:"POST",headers:{"x-api-key":apiKey,"content-type":"application/json"},
  body:JSON.stringify({model:"fixture-model",max_tokens:64,messages:[{role:"user",content:"direct"}]}),
 }));
 expect(res.status).toBe(200);
 expect(await res.json()).toMatchObject({id:"msg_native",content:[{type:"text",text:"NATIVE_ANTHROPIC:direct"}],usage:{input_tokens:7,output_tokens:3,cache_read_input_tokens:42}});
 // Calling /v1/responses on an anthropic-only provider fails cleanly with 422.
 const respRes=await manager.fetch(request(apiKey,{model:"fixture-model",input:"hi"}));
 expect(respRes.status).toBe(422);
});

test("upgrading a plugin release makes existing logins run the newly installed adapter automatically",async()=>{
 const {manager}=harness();
 const first=await account(manager);
 const {apiKey}=grant(manager,first.reference);
 const v2=fixtureModelRelease();
 const worker=v2.files.find(f=>f.path==="worker.js")!;
 const code=Buffer.from(worker.content,"base64").toString().replace("LUNA_AGENT_PROFILE_OK","LUNA_AGENT_PROFILE_V2");
 worker.content=Buffer.from(code).toString("base64");
 const sums=JSON.parse(v2.checksums);
 sums.files.find((f:any)=>f.path==="worker.js").sha256=createHash("sha256").update(code).digest("hex");
 v2.checksums=canonicalJson(sums);
 v2.releaseSha256=createHash("sha256").update(v2.checksums).digest("hex");
 expect(v2.releaseSha256).not.toBe(first.reference.releaseSha256);
 manager.install(v2);
 expect(manager.activeRelease(v2.pluginId,v2.providerId)).toBe(v2.releaseSha256);
 const reply=await manager.fetch(request(apiKey,{model:"fixture-model",input:"hi"}));
 expect(reply.status).toBe(200);
 expect(await reply.text()).toContain("LUNA_AGENT_PROFILE_V2");
});

test("provider-prefixed account IDs (e.g. feishu:on_...) work across admin routes, logins, grants and owner home paths",async()=>{
 const {manager,home}=harness();const token="t".repeat(43);const admin=adminHandler(manager,token);
 const release=fixtureModelRelease();const file=release.files.find(f=>f.path==="worker.js")!;
 const code=Buffer.from(file.content,"base64").toString().replace("export default ()=>({",`export default ()=>({login:{async start(){return {id:"p-flow",authorizationUrl:"https://sso.example/authorize"};},async callback(){return {accepted:true};},async poll(){return {state:"ready",credential:{token:"fixture-secret"}};},async cancel(){return {cancelled:true};}},`);
 file.content=Buffer.from(code).toString("base64");const sums=JSON.parse(release.checksums);sums.files.find((f:any)=>f.path==="worker.js").sha256=createHash("sha256").update(code).digest("hex");release.checksums=canonicalJson(sums);release.releaseSha256=createHash("sha256").update(release.checksums).digest("hex");
 const ownerId="feishu:on_9f1cf61f4682ec2137a1ed84f40fe8bd";
 const post=(path:string,body:unknown)=>admin(new Request(`http://127.0.0.1${path}`,{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify(body)}));
 expect((await post("/v1/install",release)).status).toBe(200);
 const before=await post("/v1/account",{ownerId,pluginId:release.pluginId,providerId:release.providerId});
 expect(before.status).toBe(200);expect(await before.json()).toBeNull();
 const started=await post("/v1/login/start",{ownerId,pluginId:release.pluginId,providerId:release.providerId,releaseSha256:release.releaseSha256,flowId:"flow-feishu",expectedRevision:null,callbackUrl:"http://127.0.0.1:51121/authorize"});
 expect(started.status).toBe(200);
 expect((await post("/v1/login/callback",{ownerId,flowId:"flow-feishu",params:{code:"ok"}})).status).toBe(200);
 const polled=await post("/v1/login/poll",{ownerId,flowId:"flow-feishu"});
 expect(polled.status).toBe(200);const {account:summary}=await polled.json() as any;expect(summary.ownerId).toBe(ownerId);
 const after=await post("/v1/account",{ownerId,pluginId:release.pluginId,providerId:release.providerId});
 expect(after.status).toBe(200);expect((await after.json() as any).ownerId).toBe(ownerId);
 const reference:ModelProviderReference={kind:"gateway-plugin",pluginId:release.pluginId,providerId:release.providerId,accountId:summary.accountId,credentialRevision:summary.credentialRevision,releaseSha256:release.releaseSha256};
 const granted=await post("/v1/grants",{grantId:"job-feishu",ownerId,reference,model:"fixture-model",sessionId:"agent:ctx",expiresAt:Date.now()+60_000});
 expect(granted.status).toBe(200);const {apiKey}=await granted.json() as {apiKey:string};
 const reply=await manager.fetch(request(apiKey,{model:"fixture-model",input:"hi"}));
 expect(reply.status).toBe(200);expect(await reply.text()).toContain("LUNA_AGENT_PROFILE_OK");
 expect(existsSync(join(home,"owners",encodeURIComponent(ownerId),release.pluginId))).toBe(true);
 expect((await post("/v1/account",{ownerId:"../escape",pluginId:release.pluginId,providerId:release.providerId})).status).toBe(400);
 expect((await post("/v1/account",{ownerId:"a/b",pluginId:release.pluginId,providerId:release.providerId})).status).toBe(400);
});
