import {afterEach,expect,test} from "bun:test";
import {Database} from "bun:sqlite";
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {drizzle} from "drizzle-orm/bun-sqlite";
import {migrate} from "drizzle-orm/bun-sqlite/migrator";
import {resolveMigrationsFolder} from "@/data/data-connection";
import {ModelProviderReference} from "@luna/runner-protocol";
import {executionReferenceSchema} from "@/agent-config/execution-reference";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function migrationsBefore(tag:string):string {
 const source=resolveMigrationsFolder();
 const root=mkdtempSync(join(tmpdir(),"luna-migrations-"));roots.push(root);
 const journal=JSON.parse(readFileSync(join(source,"meta","_journal.json"),"utf8")) as {entries:{tag:string}[]};
 const entries=journal.entries.slice(0,journal.entries.findIndex(entry=>entry.tag===tag));
 mkdirSync(join(root,"meta"));
 writeFileSync(join(root,"meta","_journal.json"),JSON.stringify({...journal,entries}));
 for(const entry of entries)copyFileSync(join(source,`${entry.tag}.sql`),join(root,`${entry.tag}.sql`));
 return root;
}

test("0016 drops Worker-held login summaries and rewrites stored plugin references to the gateway form",()=>{
 const sqlite=new Database(":memory:");
 sqlite.run("PRAGMA foreign_keys = ON");
 migrate(drizzle(sqlite),{migrationsFolder:migrationsBefore("0016_model_gateway")});
 const old=JSON.stringify({kind:"worker-plugin",workerId:"w1",pluginId:"trae-provider",providerId:"trae-code-cn",accountId:"acc",credentialRevision:"rev",releaseSha256:"a".repeat(64)});
 sqlite.run("PRAGMA foreign_keys = OFF");
 sqlite.exec(`
  INSERT INTO accounts VALUES ('alice','Alice',NULL,'active',1,1);
  INSERT INTO luna_agents VALUES ('a1','alice','One','s1','active',1,1);
  INSERT INTO agent_profiles (id,account_id,name,agent_type,created_at,updated_at) VALUES ('p1','alice','TRAE','codex',1,1);
  INSERT INTO agent_profile_revisions (id,profile_id,revision_number,model,resume_on_model_change,env_json,model_provider_json,config_fingerprint,validation_state,created_at)
   VALUES ('r1','p1',1,'m',1,'{}','${old}','f1','validated',1),('r2','p1',2,'m',1,'{}',NULL,'f2','validated',1);
  INSERT INTO agent_model_provider_accounts VALUES ('a1','w1','trae-provider','trae-code-cn','rev','{}');
  INSERT INTO users (id,agent_id,kind,display_name,created_at,updated_at) VALUES ('u','a1','human','User','1','1');
 `);
 const config=JSON.stringify({agentId:"a1",profileId:"p1",revisionId:"r1",activationSequence:1,agentType:"codex",model:"m",executionDriver:"stdio",
  providerFingerprint:"pf",modelFingerprint:"mf",configFingerprint:"f1",modelProvider:JSON.parse(old)});
 sqlite.query(`INSERT INTO runner_invocations (invocation_id,runner_kind,actor_user_id,runner_context_id,origin_id,state,input_snapshot_json,context_pack_ids_json,created_at,agent_id,shadow_id,agent_config_json)
  VALUES ('inv','main','u','ctx','o','active','{}','[]',1,'a1','s1',?)`).run(config);
 sqlite.run("PRAGMA foreign_keys = ON");
 migrate(drizzle(sqlite),{migrationsFolder:resolveMigrationsFolder()});

 const tables=(sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name);
 expect(tables).not.toContain("agent_model_provider_accounts");
 const revision=sqlite.query("SELECT model_provider_json FROM agent_profile_revisions WHERE id='r1'").get() as {model_provider_json:string};
 expect(ModelProviderReference.parse(JSON.parse(revision.model_provider_json))).toEqual({kind:"gateway-plugin",pluginId:"trae-provider",providerId:"trae-code-cn",accountId:"acc",credentialRevision:"rev",releaseSha256:"a".repeat(64)});
 expect((sqlite.query("SELECT model_provider_json FROM agent_profile_revisions WHERE id='r2'").get() as {model_provider_json:null}).model_provider_json).toBeNull();
 const invocation=sqlite.query("SELECT agent_config_json FROM runner_invocations").get() as {agent_config_json:string};
 expect(executionReferenceSchema.parse(JSON.parse(invocation.agent_config_json)).modelProvider?.kind).toBe("gateway-plugin");
 // The immutability trigger is restored.
 expect(()=>sqlite.run("UPDATE runner_invocations SET agent_config_json='{}'")).toThrow("invocation_config_immutable");
 sqlite.close();
});
