import {SessionStore} from "@/sessions/session-store";
import {createPluginRuntimeContext} from "@/plugins/runtime-context";
import {AgentStore} from "@/agents/agent-store";
import {afterEach,beforeEach,expect,test} from "bun:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {eq} from "drizzle-orm";
import {DataConnection} from "@/data";
import * as schema from "@/data/schema";
import {setLunaHome} from "@/shared";
import {platformPluginResources,requirePlatformPlugin} from "@/plugins/platform-plugins";
import {PluginRegistry} from "@/plugins/registry";
import {OperationDispatcher} from "@/plugins/dispatcher";
import {registerPluginOperations} from "@/operations/operation-registry";
import {AuthorizationRuleStore} from "@/server/policy/authorization-rule-store";
import {fixtureScope, fixtureSessionOwnership} from "../helpers/platform-fixtures";
import {ChannelDirectoryStore} from "@/channels/directory-store";
import {feishuIdentityMetadata} from "@/identity/feishu-identity-scopes";
import type {PluginManifest,PluginRuntimeContext} from "@/plugins/manifest";
let home:string,connection:DataConnection<typeof schema>,registry:PluginRegistry;
let a:ReturnType<typeof fixtureScope>,b:ReturnType<typeof fixtureScope>,seen:PluginRuntimeContext|undefined;
const manifest:PluginManifest={id:"alpha",displayName:"Alpha",version:"1.0.0",source:"bundled",agentScopeVersion:2,
 requestedHostPermissions:[],operations:[{id:"alpha.echo",title:"Echo",description:"test",riskLevel:"low",artifactPolicy:"none",inputSchema:{type:"object"}}]};
beforeEach(()=>{
 home=mkdtempSync(join(tmpdir(),"luna-agent-plugin-"));setLunaHome(home);connection=new DataConnection(schema);
 a=fixtureScope(connection.db,"alice");b=fixtureScope(connection.db,"bob");registry=new PluginRegistry();
 registry.registerPlugin(manifest,()=>({invoke:async input=>{seen=input.runtimeContext;return {status:"success",summary:input.runtimeContext?.config,artifacts:[]};}}),{global:"must not use"});
 registerPluginOperations(connection.db,registry.listOperations(),["alpha"],registry);
 seen=undefined;
});
afterEach(()=>{connection.close();rmSync(home,{recursive:true,force:true});});

test("a loaded plugin is usable by every active Agent without any account activation",()=>{
 const second=new AgentStore(connection.db).create("alice",{name:"Second"},"second-agent");
 for(const agentId of [a.agentId,b.agentId,second.id]){
  expect(requirePlatformPlugin(connection.db,registry,agentId,"alpha").manifest.id).toBe("alpha");
  expect(platformPluginResources(connection.db,registry,agentId).map(row=>row.manifest.id)).toEqual(["alpha"]);
 }
 expect(()=>requirePlatformPlugin(connection.db,registry,a.agentId,"missing")).toThrow("plugin_not_installed");
 connection.db.update(schema.lunaAgents).set({status:"disabled"}).where(eq(schema.lunaAgents.id,b.agentId)).run();
 expect(()=>requirePlatformPlugin(connection.db,registry,b.agentId,"alpha")).toThrow("agent_disabled");
 expect(()=>platformPluginResources(connection.db,registry,b.agentId)).toThrow("agent_disabled");
});

test("legacy plugins are not usable and missing scope cannot reach runtime",async()=>{
 const {agentScopeVersion:_,...legacy}=manifest;
 registry.registerPlugin({...legacy,id:"legacy",operations:[]},()=>({invoke:async()=>({status:"success",summary:{},artifacts:[]})}),{});
 expect(()=>requirePlatformPlugin(connection.db,registry,a.agentId,"legacy")).toThrow("plugin_scope_unsupported");
 expect(platformPluginResources(connection.db,registry,a.agentId).map(row=>row.manifest.id)).toEqual(["alpha"]);
 const result=await new OperationDispatcher({db:connection.db,registry}).invoke({operationId:"alpha.echo",input:{},subject:{userId:"alice",source:"cli"}});
 expect(result.status).toBe("error");expect(result).toHaveProperty("errorCode","agent_scope_required");expect(seen).toBeUndefined();
});

test("dispatcher passes no stored configuration or secrets and checks scoped grants and ownership",async()=>{
 const dispatcher=new OperationDispatcher({db:connection.db,registry});
 const input={scope:a,operationId:"alpha.echo",input:{},subject:{userId:a.ownerUserId,source:"cli" as const}};
 expect(await dispatcher.invoke(input)).toHaveProperty("errorCode","operation_not_granted");
 new AuthorizationRuleStore(connection.db,{kind:"agent",agentId:a.agentId}).addGrant({subjectType:"user",subjectId:a.ownerUserId,target:"alpha.echo",effect:"allow"});
 expect(await dispatcher.invoke(input)).toHaveProperty("status","success");expect(seen?.config).toEqual({});expect(seen?.scope).toEqual(a);
 // After the invocation, its runtime context is inactive.
 expect(()=>seen?.secrets?.get("TOKEN")).toThrow("plugin_invocation_inactive");
 // Alice's user belongs to Agent A only; it is not a user of Agent B.
 expect(await dispatcher.invoke({...input,scope:b})).toHaveProperty("errorCode","agent_access_denied");
 // A plugin the platform no longer loads cannot run.
 const empty=new PluginRegistry();
 expect(await new OperationDispatcher({db:connection.db,registry:empty}).invoke(input)).toHaveProperty("status","error");
});

test("the same Feishu user can invoke one business operation through both Shadow bindings", async () => {
 const db = connection.db;
 const directory = new ChannelDirectoryStore(db);
 const agentStore = new AgentStore(db);
 const dispatcher = new OperationDispatcher({db, registry});
 const rules = new AuthorizationRuleStore(db, {kind: "agent", agentId: a.agentId});
 const entries = ["bot-one", "bot-two"].map(channelId => {
  fixtureSessionOwnership(db, "feishu", channelId, "alice");
  const session = new SessionStore(db).resolveByChannelSurface({channelType: "feishu", channelId, groupId: "test-group"});
  const ids = {open_id: "ou_" + channelId, user_id: "same-tenant-user"};
  const identity = directory.upsertIdentity({
   channel: {type: "feishu", id: channelId},
   identity: {externalId: ids.open_id, kind: "user",
    ...feishuIdentityMetadata({environment: "feishu", appId: "test:feishu:" + channelId, tenantKey: "tenant"}, ids)},
  });
  const binding = db.select().from(schema.channelUserBindings)
   .where(eq(schema.channelUserBindings.channelIdentityId, identity.id)).get()!;
  return {userId: binding.userId, sessionId: session.id, scope: {agentId: session.agent_id, shadowId: session.shadow_id}};
 });
 const [first, second] = entries;
 expect(second!.userId).toBe(first!.userId);
 expect(second!.scope.shadowId).not.toBe(first!.scope.shadowId);
 const userId = first!.userId;
 rules.addGrant({subjectType: "user", subjectId: userId, target: "alpha.echo", effect: "allow"});
 for (const entry of entries) {
  expect(await dispatcher.invoke({scope: entry.scope, sessionId: entry.sessionId, operationId: "alpha.echo", input: {},
   subject: {userId: entry.userId, source: "cli"}})).toMatchObject({status: "success"});
  expect(seen?.scope).toEqual(entry.scope);
  expect(seen?.config).toEqual({});
 }
 // The Feishu user exists only in Agent A, so it cannot act in Agent B.
 expect(await dispatcher.invoke({scope: b, operationId: "alpha.echo", input: {},
  subject: {userId, source: "cli"}})).toHaveProperty("errorCode", "agent_access_denied");
});


test("host execution has a scoped HOME, no inherited Service secrets, and rechecks revocation",async()=>{
 const old=process.env.LUNA_PLUGIN_TEST_SECRET;process.env.LUNA_PLUGIN_TEST_SECRET="never-inherit";
 try {
  const runtime=createPluginRuntimeContext({db:connection.db,scope:a,validate:()=>{new AgentStore(connection.db).requireScope(a.ownerUserId,a);},
   invocation:{pluginId:"alpha",operationId:"alpha.echo",invocationId:"environment",subject:{userId:a.ownerUserId,source:"cli"}},
   hostPermissions:["host.exec"],manifest:{allowedExecutables:["/usr/bin/env"],allowedEnvKeys:["EXPLICIT","HOME"]}});
  const result=await runtime.host.exec({cmd:"/usr/bin/env",args:[],env:{EXPLICIT:"allowed",HOME:"/foreign"}});
  expect(result.exitCode).toBe(0);expect(result.stdout).toContain("EXPLICIT=allowed");
  expect(result.stdout).toContain(`agents/${a.agentId}/shadows/${a.shadowId}/plugins/workspaces/alpha/environment`);
  expect(result.stdout).not.toContain("never-inherit");expect(result.stdout).not.toContain("HOME=/foreign");
  connection.db.update(schema.agentShadows).set({status:"disabled"}).where(eq(schema.agentShadows.id,a.shadowId)).run();
  await expect(runtime.host.exec({cmd:"/usr/bin/env",args:[]})).rejects.toThrow("shadow_disabled");
 }finally{if(old===undefined)delete process.env.LUNA_PLUGIN_TEST_SECRET;else process.env.LUNA_PLUGIN_TEST_SECRET=old;}
});

test("plugin artifact registration cannot use a foreign Agent owner",()=>{
 const sessions=new SessionStore(connection.db),own=sessions.createLocalSession("user:alice",a),foreign=sessions.createLocalSession("user:bob",b);
 const runtime=createPluginRuntimeContext({db:connection.db,scope:a,validate:()=>{new AgentStore(connection.db).requireScope(a.ownerUserId,a);},
  invocation:{pluginId:"alpha",operationId:"alpha.echo",invocationId:"artifacts",subject:{userId:a.ownerUserId,source:"cli"}},hostPermissions:["artifact.create"],manifest:{}});
 const input={scopeType:"session",scopeId:foreign.id,kind:"file",name:"note.txt",content:Buffer.from("test")};
 expect(()=>runtime.artifacts.registerContent(input)).toThrow("task_scope_mismatch");
 expect(connection.db.select().from(schema.managedArtifacts).all()).toHaveLength(0);
 expect(runtime.artifacts.registerContent({...input,scopeId:own.id}).name).toBe("note.txt");
});
