import {afterEach,expect,test} from "bun:test";
import {Hono} from "hono";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DataConnection} from "../../src/data";
import * as schema from "../../src/data/schema";
import {setLunaHome,reloadConfig} from "../../src/shared/config";
import {ModelGatewayConfig} from "../../src/shared/config/schema";
import {fixtureScope} from "../helpers/platform-fixtures";
import {AgentProfileStore,AgentSecretCipher,ActiveAgentConfigService} from "../../src/agent-config";
import {createAgentConfigRoutes} from "../../src/server/routes/agent-config";
import {ModelProviderService} from "../../src/model-providers/service";
import {ModelJobGrants} from "../../src/model-providers/job-grants";
import {PlatformSettingsStore} from "../../src/platform/platform-settings-store";
import {containerModelBaseUrl,type ModelGatewayClient} from "../../src/model-providers/gateway-client";
import {PluginRegistry} from "../../src/plugins/registry";
import {runnerJobs} from "../../src/data/schema";
import {WorkerModelLogins} from "../../apps/model-gateway/src/logins";
import {fixtureModelRelease} from "../fixtures/worker-model-release";

const clean:(()=>void)[]=[];afterEach(()=>clean.splice(0).forEach(fn=>fn()));
const reference={kind:"gateway-plugin" as const,pluginId:"trae-provider",providerId:"trae-code-cn",accountId:"account",credentialRevision:"credential-v1",releaseSha256:"a".repeat(64)};
function setup(){const home=mkdtempSync(join(tmpdir(),"luna-profile-model-"));mkdirSync(join(home,"data"));writeFileSync(join(home,"config.yaml"),"{}\n");setLunaHome(home);reloadConfig();const connection=new DataConnection(schema);const {agentId}=fixtureScope(connection.db,"owner");const cipher=AgentSecretCipher.fromEnvironment({LUNA_AGENT_CONFIG_MASTER_KEY:Buffer.alloc(32,1).toString("base64")});clean.push(()=>{connection.close();rmSync(home,{recursive:true,force:true});});return {connection,agentId,cipher};}
/** Records gateway admin calls; `reply` answers per path. */
function gateway(reply:(path:string,body:any)=>unknown=()=>({})):ModelGatewayClient&{calls:{path:string;body:any}[]}{
 const calls:{path:string;body:any}[]=[];
 return {calls,async call(_method:string,path:string,body?:unknown){calls.push({path,body});return reply(path,body) as never;}} as never;
}
function fixtureRegistry(callbackPath?:string){
 const release=fixtureModelRelease();const root=mkdtempSync(join(tmpdir(),"model-login-release-"));clean.push(()=>rmSync(root,{recursive:true,force:true}));
 for(const file of release.files)writeFileSync(join(root,file.path),Buffer.from(file.content,"base64"));writeFileSync(join(root,"checksums.json"),release.checksums);
 const manifest=JSON.parse(Buffer.from(release.files.find(f=>f.path==="manifest.json")!.content,"base64").toString());manifest.workerModelProviders[0].login={type:"oauth",label:"Sign in",...(callbackPath?{callbackPath}:{})};
 const registry=new PluginRegistry();registry.registerPlugin(manifest,()=>({invoke:async()=>({status:"success",summary:"",artifacts:[]})}),{},undefined,{path:root,sha256:release.releaseSha256});
 return {release,registry};
}

test("Profile revisions retain the gateway source and source changes alter execution identity",()=>{
 const {connection,agentId,cipher}=setup();const store=new AgentProfileStore(connection.db,cipher,"owner");
 const profile=store.createProfile({name:"TRAE",agentType:"codex",model:"fixture",modelProvider:reference});
 const revision=store.createRevision(profile.id,{model:"fixture"});expect(revision.modelProvider).toEqual(reference);
 const active=new ActiveAgentConfigService(connection.db,cipher);const first=active.resolveRevisionSnapshot(agentId,profile.latestRevision.id);
 expect(first.env.OPENAI_API_KEY).toBeUndefined();expect(first.modelProvider).toEqual(reference);
 const updated=store.createRevision(profile.id,{model:"fixture",modelProvider:{...reference,credentialRevision:"credential-v2"}});
 expect(active.resolveRevisionSnapshot(agentId,updated.id).providerFingerprint).not.toBe(first.providerFingerprint);
 const claudeProfile=store.createProfile({name:"TRAE Claude",agentType:"claude",model:"fixture",modelProvider:reference});
 expect(claudeProfile.agentType).toBe("claude");
 expect(claudeProfile.latestRevision.modelProvider).toEqual(reference);
 expect(()=>store.createProfile({name:"invalid",agentType:"claude",model:"fixture",modelProvider:reference,env:{ANTHROPIC_BASE_URL:"http://example.test"}})).toThrow();
});
test("gateway-to-plugin revision explicitly clears the retained API key",()=>{
 const {connection,cipher}=setup();const store=new AgentProfileStore(connection.db,cipher,"owner");
 const p=store.createProfile({name:"gateway",agentType:"codex",model:"fixture",env:{CODEX_PROVIDER_MODE:"gateway",OPENAI_BASE_URL:"http://example.test/v1"},secrets:{OPENAI_API_KEY:{set:"old-gateway-secret"}}});
 expect(()=>store.createRevision(p.id,{model:"fixture",modelProvider:reference})).toThrow("cannot retain");
 expect(store.createRevision(p.id,{model:"fixture",modelProvider:reference,secrets:{OPENAI_API_KEY:{clear:true}}}).secrets).toEqual({});
});
test("a plugin Profile is tested by the ordinary tester with a short gateway key; failed tests cannot activate",async()=>{
 const {connection,agentId,cipher}=setup();let success=false;const seen:Record<string,string>[]=[];
 const service={validateReference:async(_actor:string,ref:unknown)=>ref,
  test:async(_actor:string,ref:unknown,_model:string,run:(env:Record<string,string>)=>Promise<unknown>)=>{expect(ref).toEqual(reference);return run({CODEX_PROVIDER_MODE:"gateway",OPENAI_BASE_URL:"http://host.docker.internal:8095/model/v1",OPENAI_API_KEY:"short-key"});}} as unknown as ModelProviderService;
 const app=new Hono().use("*",async(c,next)=>{(c as any).set("lunaAuthorizationDb",connection.db);(c as any).set("lunaRequestAuthKind","dashboard-cookie");(c as any).set("dashboardAuthSession",{authenticated:true,account:{id:"owner",name:"Owner",provider:"fixture"}});await next();})
  .route("/api",createAgentConfigRoutes({db:connection.db,cipher,modelProviders:service,connectionExecutor:{execute:async request=>{seen.push({...request.env});return {success,output:success?"LUNA_AGENT_PROFILE_OK":"failed"};}}}));
 const call=(path:string,body?:unknown)=>app.request(`/api/${path}?agentId=${agentId}`,{method:"POST",headers:{"content-type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});
 const created=await (await call("profiles",{name:"Plugin",agentType:"codex",model:"fixture",modelProvider:reference})).json() as any;const id=created.profile.latestRevision.id;
 expect((await call(`revisions/${id}/test`)).status).toBe(422);expect((await call(`revisions/${id}/activate`)).status).toBe(409);
 success=true;expect((await call(`revisions/${id}/test`)).status).toBe(200);expect((await call(`revisions/${id}/activate`)).status).toBe(200);
 expect(seen.at(-1)).toMatchObject({OPENAI_API_KEY:"short-key",OPENAI_BASE_URL:"http://host.docker.internal:8095/model/v1"});
});
test("validateReference allows existing login references across plugin release upgrades",async()=>{
 const {connection}=setup();const {release,registry}=fixtureRegistry();
 const client=gateway(path=>path==="/v1/check"?{valid:true}:{});
 const service=new ModelProviderService(connection.db,registry,client);
 const oldReleaseRef={kind:"gateway-plugin" as const,pluginId:release.pluginId,providerId:release.providerId,accountId:"account",credentialRevision:"credential-v1",releaseSha256:"b".repeat(64)};
 expect(oldReleaseRef.releaseSha256).not.toBe(release.releaseSha256);
 expect(await service.validateReference("owner",oldReleaseRef,"fixture-model")).toEqual(oldReleaseRef);
 expect(client.calls).toEqual([{path:"/v1/check",body:{ownerId:"owner",reference:oldReleaseRef,model:"fixture-model"}}]);
});

test("logins need only a platform-loaded provider and are scoped to the signed-in account in every gateway call",async()=>{
 const {connection}=setup();const {release,registry}=fixtureRegistry();const client=gateway(path=>path==="/v1/account"?null:{});
 const service=new ModelProviderService(connection.db,registry,client);
 await expect(service.account("owner","missing-plugin",release.providerId)).rejects.toThrow("model_provider_not_installed");
 expect(client.calls).toEqual([]);
 await service.account("owner",release.pluginId,release.providerId);
 expect(client.calls.at(-1)).toEqual({path:"/v1/account",body:{ownerId:"owner",pluginId:release.pluginId,providerId:release.providerId}});
 // A gateway that answers with someone else's login is rejected.
 const foreign=gateway(path=>path==="/v1/import"?{ownerId:"stranger",pluginId:release.pluginId,providerId:release.providerId,accountId:"a",credentialRevision:"r",releaseSha256:release.releaseSha256,name:"n",expiresAt:null,state:"ready",models:[]}:{});
 await expect(new ModelProviderService(connection.db,registry,foreign).importAccount("owner",{pluginId:release.pluginId,providerId:release.providerId,requestId:"i2",expectedRevision:null,credential:{}})).rejects.toThrow("model_account_scope_mismatch");
});
test("logout disables only the signed-in owner's login; startup reconcile disables plugins the platform no longer loads",async()=>{
 const {connection}=setup();const {release,registry}=fixtureRegistry();
 const client=gateway(path=>path==="/v1/plugins"?{pluginIds:[release.pluginId,"retired-plugin"]}:{});
 const service=new ModelProviderService(connection.db,registry,client);
 expect(service.providers()).toEqual([expect.objectContaining({pluginId:release.pluginId,providerId:release.providerId,enabled:true})]);
 expect(await service.logout("owner",release.pluginId,release.providerId)).toEqual({loggedOut:true});
 expect(client.calls.at(-1)).toEqual({path:"/v1/disable",body:{ownerId:"owner",pluginId:release.pluginId}});
 await expect(service.logout("owner","retired-plugin","p")).rejects.toThrow("model_provider_not_installed");
 expect(await service.reconcilePlugins()).toEqual({disabled:["retired-plugin"]});
 expect(client.calls.filter(call=>call.path==="/v1/install")).toEqual([expect.objectContaining({path:"/v1/install",body:expect.objectContaining({pluginId:release.pluginId,providerId:release.providerId,releaseSha256:release.releaseSha256})})]);
 expect(client.calls.filter(call=>call.path==="/v1/disable-plugin")).toEqual([{path:"/v1/disable-plugin",body:{pluginId:"retired-plugin"}}]);
});
for(const callbackPath of [undefined,"/oauth/fixture/return","/authorize"]){
test(`Service login uses ${callbackPath??"the default callback"} and rejects a different owner or path`,async()=>{
 const {connection}=setup();const {release,registry}=fixtureRegistry(callbackPath);
 const summary:any={ownerId:"owner",pluginId:release.pluginId,providerId:release.providerId,accountId:"account",credentialRevision:"credential",releaseSha256:release.releaseSha256,name:"OAuth account",expiresAt:null,state:"ready",models:[{id:"model",name:"Model"}]};
 let accepted=false;
 const logins=new WorkerModelLogins(async(_input,path)=>Response.json(path==="/login/start"?{id:"plugin-flow",authorizationUrl:"https://sso.example/authorize"}:path==="/login/poll"?accepted?{state:"ready",credential:{access:"private-secret"}}:{state:"pending"}:{accepted:accepted=true}),async()=>summary);
 const client=gateway((path,body)=>{
  if(path==="/v1/login/start"){expect(body.ownerId).toBe("owner");const callback=new URL(body.callbackUrl);expect(callback.hostname).toBe("127.0.0.1");expect(callback.pathname).toBe(callbackPath??"/api/model-providers/login/callback");expect(callback.search).toBe("");return logins.start(body);}
  if(path==="/v1/login/callback")return logins.callback(body.flowId,body.ownerId,body.params);
  if(path==="/v1/login/poll")return logins.poll(body.flowId,body.ownerId);
  return {};
 });
 const service=new ModelProviderService(connection.db,registry,client);
 const started:any=await service.startLogin("owner",{pluginId:release.pluginId,providerId:release.providerId,expectedRevision:null},"https://luna.example");
 expect(service.callbackPaths()).toContain(callbackPath??"/api/model-providers/login/callback");
 expect((await service.pollLogin("owner",started.flowId)).state).toBe("pending");
 await expect(service.loginCallback("owner",started.flowId,{},"/wrong-provider-callback")).rejects.toThrow("model_login_callback_mismatch");expect(accepted).toBe(false);
 await expect(service.loginCallback("stranger",started.flowId,{},callbackPath??"/api/model-providers/login/callback")).rejects.toThrow();
 expect(started.manualCallbackRecommended).toBe(true);
 const expectedPath=callbackPath??"/api/model-providers/login/callback";
 await expect(service.submitCallbackUrl("owner",started.flowId,`http://127.0.0.1:51121/wrong?flowId=${started.flowId}&code=ok`)).rejects.toThrow("model_login_callback_mismatch");
 expect(await service.submitCallbackUrl("owner",started.flowId,`http://127.0.0.1:51121${expectedPath}?code=ok&client_state=abc`)).toEqual({accepted:true});
 const ready=await service.pollLogin("owner",started.flowId);
 expect(ready.state).toBe("ready");expect(JSON.stringify(ready)).not.toContain("private-secret");
});
}
test("Job keys use the Agent owner's login and the context session, and reconciliation revokes ended Jobs",async()=>{
 const {connection,agentId}=setup();
 const client=gateway(path=>path==="/v1/grants"?{apiKey:"job-key"}:path==="/v1/grants"?{}:{grantIds:["live-job","ended-job","deleted-job"]});
 const grants=new ModelJobGrants(connection.db,client);
 const env=await grants.issue({jobId:"live-job",agentId,runnerContextId:"ctx",reference,model:"fixture",expiresAt:Date.now()+60_000,prepared:{env:{},local:true}});
 expect(env).toEqual({CODEX_PROVIDER_MODE:"gateway",OPENAI_BASE_URL:"http://host.docker.internal:8095/model/v1",OPENAI_API_KEY:"job-key",CODEX_WEB_SEARCH_MODE:"disabled"});
 const claudeEnv=await grants.issue({jobId:"live-job",agentId,runnerContextId:"ctx",reference,model:"fixture",agentType:"claude",expiresAt:Date.now()+60_000,prepared:{env:{},local:true}});
 expect(claudeEnv).toEqual({ANTHROPIC_BASE_URL:"http://host.docker.internal:8095/model",ANTHROPIC_AUTH_TOKEN:"job-key"});
 expect(client.calls[0]!.body).toMatchObject({grantId:"live-job",ownerId:"owner",reference,model:"fixture",sessionId:`${agentId}:ctx`});
 // Remote Workers rely on Service's configured public gateway URL; Worker-reported env is ignored.
 await expect(grants.issue({jobId:"x",agentId,runnerContextId:"ctx",reference,model:"fixture",expiresAt:Date.now()+60_000,prepared:{env:{LUNA_MODEL_GATEWAY_URL:"https://luna.example.com/"},local:false}})).rejects.toThrow("model_gateway_not_configured_for_worker");
 const job=(id:string,state:"active"|"terminal")=>({id,runtimeId:"rt",invocationId:"inv",request:{} as never,requestHash:"h",state,createdAt:1,updatedAt:1});
 connection.db.$client.run("PRAGMA foreign_keys=OFF");
 connection.db.insert(runnerJobs).values([job("live-job","active"),job("ended-job","terminal")] as never).run();
 const revoking=gateway(path=>path==="/v1/grants"?{grantIds:["live-job","ended-job","deleted-job"]}:{});
 expect(await new ModelJobGrants(connection.db,revoking).reconcile()).toEqual({revoked:2});
 expect(revoking.calls.filter(c=>c.path==="/v1/grants/revoke").map(c=>c.body.grantId)).toEqual(["ended-job","deleted-job"]);
});

test("modelGateway.publicUrl supplies the gateway origin for remote Workers while local Workers use host gateway",()=>{
 const home=mkdtempSync(join(tmpdir(),"luna-gateway-public-url-"));
 const previousEnv=process.env.LUNA_MODEL_GATEWAY_PUBLIC_URL;
 delete process.env.LUNA_MODEL_GATEWAY_PUBLIC_URL;
 clean.push(()=>{
  if(previousEnv===undefined)delete process.env.LUNA_MODEL_GATEWAY_PUBLIC_URL;
  else process.env.LUNA_MODEL_GATEWAY_PUBLIC_URL=previousEnv;
  rmSync(home,{recursive:true,force:true});
 });
 writeFileSync(join(home,"config.yaml"),"modelGateway:\n  publicUrl: http://10.37.108.127:8095/\n");
 setLunaHome(home);reloadConfig();
 // Remote Workers always use Service's configured gateway URL; legacy Worker env is ignored.
 expect(containerModelBaseUrl({env:{},local:false})).toBe("http://10.37.108.127:8095/model/v1");
 expect(containerModelBaseUrl({env:{LUNA_MODEL_GATEWAY_URL:"https://relay.example.com"},local:false})).toBe("http://10.37.108.127:8095/model/v1");
 // Local Worker keeps using the host gateway modelUrl instead of routing through publicUrl.
 expect(containerModelBaseUrl({env:{},local:true})).toBe("http://host.docker.internal:8095/model/v1");
 // Undefined preparation still fails fast.
 expect(()=>containerModelBaseUrl(undefined)).toThrow("model_gateway_not_configured_for_worker");
 // Environment variable fallback works when config.yaml omits publicUrl.
 writeFileSync(join(home,"config.yaml"),"{}\n");
 reloadConfig();
 process.env.LUNA_MODEL_GATEWAY_PUBLIC_URL="https://luna.example.com";
 expect(containerModelBaseUrl({env:{},local:false})).toBe("https://luna.example.com/model/v1");
 // Invalid origins are rejected by the schema.
 expect(()=>ModelGatewayConfig.parse({publicUrl:"https://luna.example.com?foo=bar"})).toThrow();
 expect(()=>ModelGatewayConfig.parse({publicUrl:"ftp://luna.example.com"})).toThrow();
});

test("platform settings general.modelGatewayPublicUrl supplies the gateway origin for remote Workers",async()=>{
 const {connection,agentId}=setup();
 const client=gateway(()=>({apiKey:"job-key"}));
 const grants=new ModelJobGrants(connection.db,client);
 new PlatformSettingsStore(connection.db).patch({general:{modelGatewayPublicUrl:"http://10.37.108.127:8095/"}});
 // Remote Workers use platform settings' modelGatewayPublicUrl; legacy Worker env is ignored.
 const remoteEnv=await grants.issue({jobId:"remote-1",agentId,runnerContextId:"ctx",reference,model:"fixture",expiresAt:Date.now()+60_000,prepared:{env:{},local:false}});
 expect(remoteEnv.OPENAI_BASE_URL).toBe("http://10.37.108.127:8095/model/v1");
 const legacyEnv=await grants.issue({jobId:"remote-2",agentId,runnerContextId:"ctx",reference,model:"fixture",expiresAt:Date.now()+60_000,prepared:{env:{LUNA_MODEL_GATEWAY_URL:"https://relay.example.com"},local:false}});
 expect(legacyEnv.OPENAI_BASE_URL).toBe("http://10.37.108.127:8095/model/v1");
 // Same-host local Worker keeps using the Docker host gateway.
 const localEnv=await grants.issue({jobId:"local-1",agentId,runnerContextId:"ctx",reference,model:"fixture",expiresAt:Date.now()+60_000,prepared:{env:{},local:true}});
 expect(localEnv.OPENAI_BASE_URL).toBe("http://host.docker.internal:8095/model/v1");
});
