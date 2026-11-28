import {z} from "zod";
import {ExecutionClient,type TokenAuthority} from "@luna/execution-transport";
import {ExecutionError} from "@luna/execution-store";
import {Id} from "@luna/runner-protocol";
import type {EnvironmentManager} from "./environment-manager";

/** Relays Runtime's private Executor calls for reverse-connected Workers; only Executor Job routes pass. */
export async function proxyExecutor(manager:EnvironmentManager,grants:TokenAuthority,raw:unknown):Promise<unknown>{
 const call=z.object({environmentId:Id,method:z.enum(["GET","POST","PUT","DELETE"]),path:z.string(),body:z.unknown().optional(),token:z.string()}).parse(raw);
 const environment=manager.store.require(call.environmentId);
 if(!/^\/v1\/(health|contexts|ingest-credentials|jobs)(\/|$)/.test(call.path))throw new ExecutionError(403,"executor_route_denied");
 if(call.path==="/v1/ingest-credentials" && call.method==="PUT"){
  const body=z.object({credentialId:Id,token:z.string(),runtimeId:Id}).parse(call.body);
  grants.register(body.credentialId,body.token,{role:"executor",id:environment.instanceId});
 }
 return new ExecutionClient(manager.driver.endpoint(call.environmentId),call.token).call(call.method,call.path,call.body);
}
