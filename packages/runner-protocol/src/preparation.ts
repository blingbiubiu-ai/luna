import {z} from "zod";
import {AccountId,Id,RunnerKind} from "./job.js";
import {absoluteRunnerPath} from "./runner-assets.js";

import {AgentScope,ExecutionScope,ResourceSelection} from "./scope.js";
export {AgentScope,ExecutionScope,ResourceSelection} from "./scope.js";
/** Who a Shadow is, rendered first in every instruction file. Read from Service, never from files. */
export const RunnerSoul=z.object({
 name:z.string().max(256),agent:z.string().max(256),
 owner:z.object({id:AccountId,name:z.string().max(256)}).strict(),
 team:z.object({id:Id,name:z.string().max(256)}).strict().optional(),
 persona:z.array(z.string().max(64*1024)).max(32),
}).strict();
export type RunnerSoul=z.infer<typeof RunnerSoul>;
export const ContextPreparation=z.object({
 protocolVersion:z.literal(2),scope:AgentScope,resources:ResourceSelection,
 invocationId:Id,contextId:Id,
 /** The context's directory under runners/: its owner's (`session-<id>`, `task-<id>`), shared by the owner's contexts. */
 runnerId:Id,scopeKey:z.string().min(1).max(512),runnerKind:RunnerKind,
 context:z.record(z.string(),z.unknown()).optional(),projectId:Id.optional(),
 /** The Shadow's root switch: Worker adds the Root Access rules to Runner instructions. */
 rootAccess:z.boolean().optional(),
 /** Who the Shadow is, rendered at the top of Runner instructions. */
 soul:RunnerSoul.optional(),
}).strict();
export const WorkerContextPreparation=ContextPreparation.extend({scope:ExecutionScope}).strict();
export const WorkerPreparedContext=z.object({
 protocolVersion:z.literal(2),scope:ExecutionScope,workerId:Id,home:absoluteRunnerPath,cwd:absoluteRunnerPath,
 /** The working directory on the Worker host (`cwd` is where the container sees it); used only when Service shares that host. */
 hostCwd:absoluteRunnerPath.optional(),
 instructionFingerprint:z.string().min(1),resources:ResourceSelection,resourceRevision:ResourceSelection.shape.digest,env:z.record(z.string(),z.string()),
}).strict().refine(value=>value.resourceRevision===value.resources.digest,"Resource revision mismatch");
export const PreparedContext=WorkerPreparedContext.safeExtend({local:z.boolean()});
export type ContextPreparation=z.infer<typeof ContextPreparation>;
export type WorkerContextPreparation=z.infer<typeof WorkerContextPreparation>;
export type PreparedContext=z.infer<typeof PreparedContext>;
export type ExecutionScope=z.infer<typeof ExecutionScope>;

export const ContextPreparationRelease=z.object({invocationId:Id,contextId:Id,scope:ExecutionScope,resourceRevision:ResourceSelection.shape.digest}).strict();
