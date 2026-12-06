import { Hono, type Context } from "hono";
import { z } from "zod";
import { AgentError } from "@/agents/agent-store";
import { AgentTaskDefaultModelStore } from "@/agents/agent-task-default-model-store";
import { AgentTaskRoleStore } from "@/agents/agent-task-role-store";
import type { DrizzleDB } from "@/data";
import { isGuardResponse, requireDashboardOnly } from "../auth/guards";

const taskDefaultModelInput = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit") }).strict(),
  z.object({ mode: z.literal("fixed"), revisionId: z.string().trim().min(1).max(128) }).strict(),
]);

const createTaskRoleInput = z
  .object({
    slug: z.string().trim().min(1).max(48),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(500),
    revisionId: z.string().trim().min(1).max(128),
    promptInstructions: z.string().max(8000).nullable().optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  })
  .strict();

const updateTaskRoleInput = z
  .object({
    slug: z.string().trim().min(1).max(48).optional(),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().min(1).max(500).optional(),
    revisionId: z.string().trim().min(1).max(128).optional(),
    promptInstructions: z.string().max(8000).nullable().optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  })
  .strict();

export function createAgentTaskRoleRoutes(db: DrizzleDB) {
  const store = new AgentTaskRoleStore(db);
  const defaultModelStore = new AgentTaskDefaultModelStore(db);
  const actor = (c: Context) => {
    const auth = requireDashboardOnly(c);
    if (isGuardResponse(auth)) throw new Error("authenticated middleware required");
    return auth.account.id;
  };

  return new Hono()
    .use("/:agentId/task-roles*", async (c, next) => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      await next();
    })
    .onError((error, c) => {
      if (error instanceof AgentError) {
        return c.json({ status: "error", code: error.code }, error.status);
      }
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        return c.json({ status: "error", code: "invalid_request" }, 400);
      }
      throw error;
    })
    .get("/:agentId/task-roles", (c) => {
      const agentId = c.req.param("agentId");
      const actorId = actor(c);
      const roles = store.listForOwner(actorId, agentId);
      const defaultModel = defaultModelStore.view(agentId);
      return c.json({ roles, defaultModel });
    })
    .get("/:agentId/task-roles/default-model", (c) => {
      const defaultModel = defaultModelStore.read(actor(c), c.req.param("agentId"));
      return c.json({ defaultModel });
    })
    .put("/:agentId/task-roles/default-model", async (c) => {
      const input = taskDefaultModelInput.parse(await c.req.json());
      const defaultModel = defaultModelStore.save(actor(c), c.req.param("agentId"), input);
      return c.json({ defaultModel });
    })
    .post("/:agentId/task-roles", async (c) => {
      const input = createTaskRoleInput.parse(await c.req.json());
      const role = store.create(actor(c), c.req.param("agentId"), input);
      return c.json({ role }, 201);
    })
    .patch("/:agentId/task-roles/:roleId", async (c) => {
      const input = updateTaskRoleInput.parse(await c.req.json());
      const role = store.update(actor(c), c.req.param("agentId"), c.req.param("roleId"), input);
      return c.json({ role });
    })
    .delete("/:agentId/task-roles/:roleId", (c) => {
      store.delete(actor(c), c.req.param("agentId"), c.req.param("roleId"));
      return c.json({ ok: true });
    });
}
