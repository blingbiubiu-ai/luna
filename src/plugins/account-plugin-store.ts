import {randomUUID} from "node:crypto";
import {and,eq} from "drizzle-orm";
import {z} from "zod";
import type {DrizzleDB} from "@/data";
import {accountPluginConfigs} from "@/data/schema";
import {AgentError,AgentStore} from "@/agents/agent-store";
import {AgentSecretCipher,type EncryptedSecret} from "@/agent-config/secret-cipher";
import type {PluginRegistry} from "./registry";

export const accountPluginWrite=z.object({expectedRevision:z.string().nullable(),enabled:z.boolean(),config:z.record(z.string(),z.json()),
 secrets:z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),z.string().min(1).nullable()).default({})}).strict();
export class PluginConfigConflictError extends AgentError {
 constructor(readonly currentRevision:string|null){super("plugin_config_conflict",409);}
}

/**
 * Plugin activation, configuration and secrets belong to an account and apply to all of its Agents.
 * Execution still names an Agent; its owner's configuration is used. No fallback to installation
 * config or process environment secrets.
 */
export class AccountPluginStore {
 constructor(private readonly db:DrizzleDB,private readonly registry:PluginRegistry,private readonly cipher=AgentSecretCipher.tryFromEnvironment()){}
 list(accountId:string) {
  const enabled = new Set(this.db.select({ id: accountPluginConfigs.pluginId }).from(accountPluginConfigs)
   .where(and(eq(accountPluginConfigs.accountId, accountId), eq(accountPluginConfigs.enabled, true))).all().map(row => row.id));
  return this.registry.listPlugins().map(({ manifest }) => ({
   id: manifest.id, name: manifest.displayName, version: manifest.version,
   supported: manifest.agentScopeVersion === 2, enabled: enabled.has(manifest.id),
  })).sort((a, b) => a.name.localeCompare(b.name));
 }
 get(accountId:string,pluginId:string){
  const row=this.row(accountId,pluginId);
  return row ? {pluginId,revision:row.revision,enabled:row.enabled,config:row.config,secretKeys:Object.keys(row.secrets).sort(),updatedAt:row.updatedAt} :
    {pluginId,revision:null,enabled:false,config:{},secretKeys:[],updatedAt:null};
 }
 put(accountId:string,pluginId:string,raw:z.input<typeof accountPluginWrite>){
  const input=accountPluginWrite.parse(raw);
  return this.db.transaction(()=>{
   const plugin=this.registry.getPlugin(pluginId);
   if(!plugin) throw new AgentError("plugin_not_installed",404);
   if(input.enabled && plugin.manifest.agentScopeVersion!==2) throw new AgentError("plugin_scope_unsupported",409);
   const previous=this.row(accountId,pluginId);
   if((previous?.revision??null)!==input.expectedRevision)throw new PluginConfigConflictError(previous?.revision??null);
   const revision=randomUUID(),secrets:Record<string,EncryptedSecret & {revision:string}>=Object.create(null);
   const keys=new Set([...Object.keys(previous?.secrets??{}),...Object.keys(input.secrets)]);
   for(const key of keys){
    if(input.secrets[key]===null)continue;
    const replacement=input.secrets[key];
    if(replacement===undefined){if(previous?.secrets[key])secrets[key]=previous.secrets[key]!;continue;}
    if(!this.cipher)throw new AgentError("plugin_secret_key_unavailable",409);
    secrets[key]={...this.cipher.encrypt({...this.binding(accountId,pluginId,revision,key),plaintext:replacement}),revision};
   }
   const values={accountId,pluginId,revision,enabled:input.enabled,config:input.config,secrets:{...secrets},updatedByAccountId:accountId,updatedAt:Date.now()};
   this.db.insert(accountPluginConfigs).values(values).onConflictDoUpdate({target:[accountPluginConfigs.accountId,accountPluginConfigs.pluginId],set:values}).run();
   return this.get(accountId,pluginId);
  });
 }
 /** Execution-time lookup for an Agent: its owner's configuration, only while the Agent is active. */
 requireEnabled(agentId:string,pluginId:string){
  const accountId=this.activeOwner(agentId);
  if(this.registry.getPlugin(pluginId)?.manifest.agentScopeVersion!==2)throw new AgentError("plugin_scope_unsupported",409);
  const row=this.row(accountId,pluginId);
  if(!row?.enabled)throw new AgentError("agent_plugin_disabled",403);
  return row;
 }
 /** Resource publication includes only audited, enabled plugins and opaque config revisions. */
 enabledResources(agentId:string){
  const accountId=this.activeOwner(agentId);
  return this.db.select({pluginId:accountPluginConfigs.pluginId,revision:accountPluginConfigs.revision})
   .from(accountPluginConfigs).where(and(eq(accountPluginConfigs.accountId,accountId),eq(accountPluginConfigs.enabled,true))).all()
   .sort((a,b)=>a.pluginId<b.pluginId ? -1 : a.pluginId>b.pluginId ? 1 : 0)
   .map(row=>{
    const plugin=this.registry.getPlugin(row.pluginId);
    if(!plugin)throw new AgentError("plugin_not_installed",409);
    if(plugin.manifest.agentScopeVersion!==2)throw new AgentError("plugin_scope_unsupported",409);
    return {manifest:plugin.manifest,configRevision:row.revision};
   });
 }
 secret(agentId:string,pluginId:string,revision:string,key:string):string|undefined {
  const row=this.requireEnabled(agentId,pluginId);
  if(row.revision!==revision)throw new AgentError("plugin_config_changed",409);
  const encrypted=Object.hasOwn(row.secrets,key) ? row.secrets[key] : undefined;if(!encrypted)return undefined;
  if(!this.cipher)throw new AgentError("plugin_secret_key_unavailable",409);
  return this.cipher.decrypt({...encrypted,...this.binding(row.accountId,pluginId,encrypted.revision,key)});
 }
 private activeOwner(agentId:string):string {
  const agent=new AgentStore(this.db).get(agentId);
  if(agent.status!=="active")throw new AgentError("agent_disabled",409);
  return agent.ownerAccountId;
 }
 private row(accountId:string,pluginId:string){return this.db.select().from(accountPluginConfigs).where(and(eq(accountPluginConfigs.accountId,accountId),eq(accountPluginConfigs.pluginId,pluginId))).get();}
 private binding(accountId:string,pluginId:string,revision:string,key:string){return {profileId:`plugin:${accountId}:${pluginId}`,revisionId:revision,key};}
}
