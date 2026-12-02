import {afterEach,expect,test} from "bun:test";
import {Database} from "bun:sqlite";
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {drizzle} from "drizzle-orm/bun-sqlite";
import {migrate} from "drizzle-orm/bun-sqlite/migrator";
import {resolveMigrationsFolder} from "@/data/data-connection";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});

/** A migrations folder holding only the migrations before `tag`, to build a database in the earlier layout. */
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

test("0016 moves profiles, plugin configuration and Worker access from Agents to owner accounts", () => {
 const sqlite=new Database(":memory:");
 sqlite.run("PRAGMA foreign_keys = ON");
 migrate(drizzle(sqlite),{migrationsFolder:migrationsBefore("0018_account_resources")});
 // Seed only the rows the migration reads; Shadows and users are outside its scope.
 sqlite.run("PRAGMA foreign_keys = OFF");
 sqlite.exec(`
  INSERT INTO accounts VALUES ('alice','Alice',NULL,'active',1,1),('bob','Bob',NULL,'active',1,1);
  INSERT INTO luna_agents VALUES ('a1','alice','One','s1','active',1,1),('a2','alice','Two','s2','active',1,1),('b1','bob','Bobs','s3','active',1,1);
  INSERT INTO agent_profiles (id,name,agent_type,deleted_at,created_by_account_id,created_at,updated_at,agent_id) VALUES
   ('p1','Main','codex',NULL,'alice',1,1,'a1'),('p2','Main','codex',NULL,'alice',1,1,'a2'),('p3','Main','codex',NULL,'bob',1,1,'b1'),('p4','Solo','claude',NULL,'alice',1,1,'a1');
  INSERT INTO agent_profile_revisions (id,profile_id,revision_number,model,resume_on_model_change,env_json,config_fingerprint,validation_state,created_at) VALUES
   ('r1','p1',1,'m',1,'{}','f1','validated',1),('r2','p2',1,'m',1,'{}','f2','validated',1),('r3','p3',1,'m',1,'{}','f3','validated',1);
  INSERT INTO active_agent_config VALUES ('a1','codex','p1','r1',3,'alice',1),('a2','codex','p2','r2',1,'alice',1);
  INSERT INTO agent_plugin_configs VALUES
   ('a1','alpha','old',0,'{"label":"one"}','{"T":{"revision":"old"}}','alice',1),
   ('a2','alpha','new',1,'{"label":"two"}','{"T":{"revision":"new"}}','alice',2),
   ('b1','beta','b',1,'{}','{}','bob',1);
  INSERT INTO agent_worker_access VALUES
   ('a1','w1','active','alice',1,1),('a2','w1','active','alice',2,0),('a2','w2','disabled','alice',3,0),('b1','w3','active','bob',4,1);
 `);
 sqlite.run("PRAGMA foreign_keys = ON");
 migrate(drizzle(sqlite),{migrationsFolder:resolveMigrationsFolder()});

 // The seed omits Shadows; only the tables this migration rebuilds must be consistent.
 for(const table of ["agent_profiles","active_agent_config","shadow_model_selections","account_plugin_configs","workers","shadow_placements"])
  expect(sqlite.query(`PRAGMA foreign_key_check(${table})`).all()).toEqual([]);
 expect(sqlite.query("SELECT id,account_id,name FROM agent_profiles ORDER BY id").all()).toEqual([
  {id:"p1",account_id:"alice",name:"Main（One）"},{id:"p2",account_id:"alice",name:"Main（Two）"},
  {id:"p3",account_id:"bob",name:"Main"},{id:"p4",account_id:"alice",name:"Solo"},
 ]);
 expect(sqlite.query("SELECT agent_id,profile_id,revision_id,activation_sequence FROM active_agent_config ORDER BY agent_id").all()).toEqual([
  {agent_id:"a1",profile_id:"p1",revision_id:"r1",activation_sequence:3},{agent_id:"a2",profile_id:"p2",revision_id:"r2",activation_sequence:1},
 ]);
 // The enabled, most recently updated configuration wins; Agent-bound secrets are cleared.
 expect(sqlite.query("SELECT account_id,plugin_id,revision,enabled,config_json,secrets_json FROM account_plugin_configs ORDER BY account_id").all()).toEqual([
  {account_id:"alice",plugin_id:"alpha",revision:"new",enabled:1,config_json:'{"label":"two"}',secrets_json:"{}"},
  {account_id:"bob",plugin_id:"beta",revision:"b",enabled:1,config_json:"{}",secrets_json:"{}"},
 ]);
 // Disabled assignments are dropped; a Worker is paused only when every assignment was paused (and migrated to unified workers table in 0027).
 expect(sqlite.query("SELECT manager_account_id AS account_id,worker_id,paused FROM workers ORDER BY worker_id").all()).toEqual([
  {account_id:"alice",worker_id:"w1",paused:0},{account_id:"bob",worker_id:"w3",paused:1},
 ]);
 const tables=(sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name);
 expect(tables).not.toContain("agent_plugin_configs");expect(tables).not.toContain("agent_worker_access");

 // An Agent may only point at profiles of its owner's account.
 expect(()=>sqlite.run("INSERT INTO active_agent_config VALUES ('b1','codex','p1','r1',1,'bob',1)")).toThrow("profile_scope_mismatch");
 expect(()=>sqlite.run("UPDATE active_agent_config SET profile_id='p3',revision_id='r3' WHERE agent_id='a1'")).toThrow("profile_scope_mismatch");
 sqlite.run("INSERT INTO active_agent_config VALUES ('b1','codex','p3','r3',1,'bob',1)");
 expect(()=>sqlite.run("UPDATE agent_profiles SET account_id='bob' WHERE id='p1'")).toThrow("profile_scope_immutable");
 sqlite.close();
});
