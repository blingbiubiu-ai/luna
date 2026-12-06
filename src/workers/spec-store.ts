import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDB } from "@/data";
import { workerSpecs } from "@/data/schema";
import { AgentError } from "@/agents/agent-store";

const SpecBase = {
  name: z.string().trim().min(1).max(64),
  cpus: z.number().positive().max(256),
  memoryMib: z.number().int().min(256).max(4 * 1024 * 1024),
  diskGib: z.number().int().min(1).max(64 * 1024),
  systemDiskGib: z.number().int().min(1).max(4096),
  maxInstances: z.number().int().min(0).max(10000).nullable(),
};

export const WorkerSpecCreateInput = z.object({
  ...SpecBase,
  systemDiskGib: SpecBase.systemDiskGib.default(10),
  maxInstances: SpecBase.maxInstances.optional().default(null),
}).strict();

export const WorkerSpecUpdateInput = z.object(SpecBase)
  .partial()
  .extend({ status: z.enum(["active", "disabled"]).optional() })
  .strict();

export type WorkerSpec = typeof workerSpecs.$inferSelect;

/** Platform-maintained container size catalog. Placements snapshot limits, so specs are freely editable. */
export class WorkerSpecStore {
  constructor(private readonly db: DrizzleDB) {}

  list(includeDisabled = false): WorkerSpec[] {
    return this.db.select().from(workerSpecs)
      .where(includeDisabled ? undefined : eq(workerSpecs.status, "active"))
      .orderBy(asc(workerSpecs.cpus), asc(workerSpecs.memoryMib))
      .all();
  }

  get(id: string): WorkerSpec | undefined {
    return this.db.select().from(workerSpecs).where(eq(workerSpecs.id, id)).get();
  }

  require(id: string): WorkerSpec {
    const spec = this.get(id);
    if (!spec) throw new AgentError("worker_spec_not_found", 404);
    return spec;
  }

  create(actor: string, raw: unknown): WorkerSpec {
    const input = WorkerSpecCreateInput.parse(raw);
    const now = Date.now();
    if (this.db.select().from(workerSpecs).where(eq(workerSpecs.name, input.name)).get()) {
      throw new AgentError("worker_spec_name_taken", 409);
    }
    const row: WorkerSpec = {
      id: randomUUID(),
      ...input,
      status: "active",
      createdByAccountId: actor,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(workerSpecs).values(row).run();
    return row;
  }

  update(id: string, raw: unknown): WorkerSpec {
    const input = WorkerSpecUpdateInput.parse(raw);
    return this.db.transaction(() => {
      const spec = this.require(id);
      if (input.name && input.name !== spec.name && this.db.select().from(workerSpecs).where(eq(workerSpecs.name, input.name)).get()) {
        throw new AgentError("worker_spec_name_taken", 409);
      }
      const changes = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      this.db.update(workerSpecs).set({ ...changes, updatedAt: Date.now() }).where(eq(workerSpecs.id, id)).run();
      return this.require(id);
    });
  }
}
