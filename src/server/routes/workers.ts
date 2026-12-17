import { TeamStore } from "@/teams/team-store";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { ExecutionError } from "@luna/execution-store";
import type { DrizzleDB } from "@/data";
import type { PlacementStatus, WorkerManagerKind } from "@/data/schema";
import { AgentError, AgentStore } from "@/agents/agent-store";
import type { WorkerGateway } from "@/runtime/worker-gateway";
import {
  isIsolationReady,
  PlacementStore,
  WorkerSpecStore,
  WorkerStore,
  type WorkerLiveStateProvider,
  type WorkerWithUsage,
} from "@/workers";
import { isGuardResponse, requireAdmin, requireDashboardOnly } from "../auth/guards";
import { isPlatformAdministrator } from "../policy/platform-administrator";
import { getKernel } from "./kernel";

const defaultGateway = () => getKernel().executionRuntime?.gateway;

const upgradeBodySchema = z.object({
  upgradeWorker: z.boolean().optional(),
  upgradeImage: z.boolean().optional(),
  imageRef: z.string().min(1).max(512).optional(),
}).strict();

const bindingCodeBodySchema = z.object({
  manager: z.enum(["account", "platform", "team"]).default("account"),
  teamId: z.string().min(1).max(128).optional(),
}).strict();

function onError(error: Error, c: any) {
  if (error instanceof AgentError) return c.json({ status: "error", code: error.code }, error.status);
  if (error instanceof ExecutionError) return c.json({ status: "error", code: error.code }, error.status as ContentfulStatusCode);
  if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ status: "error", code: "invalid_request" }, 400);
  throw error;
}

function liveStateProvider(getGateway: () => WorkerGateway | undefined): WorkerLiveStateProvider {
  return (workerId: string) => {
    const gateway = getGateway();
    if (!gateway) return undefined;
    const live = gateway.list().find(w => w.workerId === workerId && !w.revoked);
    if (!live) return undefined;
    return {
      online: Boolean(live.connected),
      ready: Boolean(live.health?.ready),
      isolation: live.health?.isolation,
    };
  };
}

function enrichWorker(worker: WorkerWithUsage, gateway: WorkerGateway | undefined) {
  const live = gateway?.list().find(item => item.workerId === worker.workerId);
  const isolation = live?.health?.isolation ?? null;
  return {
    workerId: worker.workerId,
    managerKind: worker.managerKind,
    managerAccountId: worker.managerAccountId,
    paused: worker.paused,
    capacity: worker.cpus !== null && worker.memoryMib !== null && worker.diskGib !== null
      ? { cpus: worker.cpus, memoryMib: worker.memoryMib, diskGib: worker.diskGib }
      : null,
    allocated: worker.allocated,
    activePlacements: worker.activePlacements,
    updatedByAccountId: worker.updatedByAccountId,
    updatedAt: worker.updatedAt,
    connected: Boolean(live?.connected),
    online: Boolean(live?.connected),
    ready: Boolean(live?.health?.ready),
    revoked: Boolean(live?.revoked),
    draining: Boolean(live?.draining),
    local: Boolean(gateway?.isLocal(worker.workerId)),
    isolation,
    isolationReady: isIsolationReady(isolation ?? undefined),
    workerVersion: live?.health?.workerVersion ?? null,
    imageRef: live?.health?.imageRef ?? null,
    imageVariant: live?.health?.imageVariant ?? null,
    imageDigest: live?.health?.imageDigest ?? null,
    managedBinary: Boolean(live?.health?.managedBinary),
    upgrade: live?.health?.upgrade ?? null,
    capabilities: live?.health?.capabilities ?? [],
    health: live?.health ?? null,
    lastHeartbeatAt: live ? (live.lastHeartbeatAt ?? live.lastSeen ?? null) : null,
  };
}

async function fetchDiskUsageByShadow(
  gateway: WorkerGateway | undefined,
  rows: { workerId: string | null; agentId: string; shadowId: string; status: string }[],
): Promise<Map<string, number>> {
  const usageByShadow = new Map<string, number>();
  if (!gateway || typeof gateway.scheduler?.workers?.client !== "function") return usageByShadow;
  const connected = new Set(gateway.list().filter(w => w.connected && !w.revoked).map(w => w.workerId));
  const pairs = new Map<string, { workerId: string; agentId: string }>();
  for (const row of rows) {
    if ((row.status === "active" || row.status === "releasing") && row.workerId && connected.has(row.workerId)) {
      pairs.set(`${row.workerId}:${row.agentId}`, { workerId: row.workerId, agentId: row.agentId });
    }
  }
  if (!pairs.size) return usageByShadow;
  await Promise.all([...pairs.values()].map(async ({ workerId, agentId }) => {
    try {
      const body = await gateway.scheduler.workers.client(workerId)
        .call<{ containers: { shadowId?: string; dataDiskUsedBytes?: number }[] }>(
          "GET",
          `/v1/containers?agentId=${encodeURIComponent(agentId)}`,
          undefined,
          AbortSignal.timeout(4000),
        );
      for (const container of body.containers ?? []) {
        if (container.shadowId && typeof container.dataDiskUsedBytes === "number") {
          usageByShadow.set(`${workerId}:${container.shadowId}`, container.dataDiskUsedBytes);
        }
      }
    } catch { /* ignore unreachable worker when enriching disk usage */ }
  }));
  return usageByShadow;
}

/** Unified Worker management routes: mounted at `/api/workers`. */
export function createWorkerRoutes(db: DrizzleDB, getGateway: () => WorkerGateway | undefined = defaultGateway) {
  const workerStore = new WorkerStore(db, () => getGateway()?.scheduler.config.homeWorkerId);

  return new Hono()
    .onError(onError)
    .get("/", c => {
      const manager = (c.req.query("manager") ?? "account") as WorkerManagerKind;
      if (manager !== "account" && manager !== "platform" && manager !== "team") {
        return c.json({ status: "error", code: "invalid_request" }, 400);
      }
      const auth = manager === "platform" ? requireAdmin(c) : requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const gateway = getGateway();
      const teamId = c.req.query("teamId");
      // A team's Workers are listed for its owners and admins.
      if (manager === "team" && (!teamId || !new TeamStore(db).isManager(auth.account.id, teamId))) throw new AgentError("team_manager_required", 403);
      const rows = manager === "platform"
        ? workerStore.list({ manager: "platform" })
        : manager === "team"
        ? workerStore.list({ manager: "team", teamId: teamId! })
        : workerStore.list({ manager: "account", accountId: auth.account.id });
      return c.json({ workers: rows.map(row => enrichWorker(row, gateway)) });
    })
    .post("/binding-code", async c => {
      const rawText = await c.req.text();
      const { manager, teamId } = bindingCodeBodySchema.parse(rawText.trim() ? JSON.parse(rawText) : {});
      const auth = manager === "platform" ? requireAdmin(c) : requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      if (manager === "team" && (!teamId || !new TeamStore(db).isManager(auth.account.id, teamId))) throw new AgentError("team_manager_required", 403);
      const gateway = getGateway();
      if (!gateway) return c.json({ status: "error", code: "runtime_not_ready" }, 503);
      c.header("Cache-Control", "no-store");
      const target = manager === "team" ? { accountId: auth.account.id, manager, teamId: teamId! } : { accountId: auth.account.id, manager };
      return c.json({ ...gateway.createCode(target), manager, ...(manager === "team" ? { teamId } : {}) });
    })
    .patch("/:id", async c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const updated = workerStore.update(auth.account.id, c.req.param("id"), await c.req.json());
      return c.json({ worker: enrichWorker(updated, getGateway()) });
    })
    .post("/:id/upgrade", async c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const workerId = c.req.param("id");
      workerStore.requireUpgradeAccess(auth.account.id, workerId);
      const gateway = getGateway();
      if (!gateway) return c.json({ status: "error", code: "runtime_not_ready" }, 503);
      const rawText = await c.req.text();
      const body = rawText.trim() ? upgradeBodySchema.parse(JSON.parse(rawText)) : {};
      const result = await gateway.upgradeWorker(workerId, body);
      return c.json({ ok: true, result });
    })
    .delete("/:id", c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const workerId = c.req.param("id");
      const gateway = getGateway();
      if (gateway?.isLocal(workerId)) throw new AgentError("local_worker_cannot_unbind", 409);
      workerStore.unbind(auth.account.id, workerId);
      return c.json({ ok: true });
    });
}

/** Platform container spec catalog routes: mounted at `/api/worker-specs`. */
export function createWorkerSpecRoutes(db: DrizzleDB, getGateway: () => WorkerGateway | undefined = defaultGateway) {
  const specStore = new WorkerSpecStore(db);
  const workerStore = new WorkerStore(db, () => getGateway()?.scheduler.config.homeWorkerId);
  const placements = () => new PlacementStore(db, { workerStore, specStore, liveState: liveStateProvider(getGateway) });

  return new Hono()
    .onError(onError)
    .get("/", c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const wantDisabled = c.req.query("includeDisabled") === "true";
      const includeDisabled = wantDisabled && isPlatformAdministrator(db, auth.account.id);
      return c.json({ specs: placements().specsWithAvailability(includeDisabled) });
    })
    .post("/", async c => {
      const auth = requireAdmin(c);
      if (isGuardResponse(auth)) return auth;
      return c.json({ spec: specStore.create(auth.account.id, await c.req.json()) }, 201);
    })
    .patch("/:id", async c => {
      const auth = requireAdmin(c);
      if (isGuardResponse(auth)) return auth;
      return c.json({ spec: specStore.update(c.req.param("id"), await c.req.json()) });
    });
}

/** Platform placement approval & administration routes: mounted at `/api/placements`. */
export function createPlacementRoutes(db: DrizzleDB, getGateway: () => WorkerGateway | undefined = defaultGateway) {
  const workerStore = new WorkerStore(db, () => getGateway()?.scheduler.config.homeWorkerId);
  const placements = () => new PlacementStore(db, { workerStore, liveState: liveStateProvider(getGateway) });

  return new Hono()
    .onError(onError)
    .get("/", async c => {
      const auth = requireAdmin(c);
      if (isGuardResponse(auth)) return auth;
      const managerParam = c.req.query("manager");
      if (managerParam && managerParam !== "account" && managerParam !== "platform") {
        return c.json({ status: "error", code: "invalid_request" }, 400);
      }
      const statusParam = c.req.query("status");
      const status = statusParam ? statusParam.split(",").filter(Boolean) as PlacementStatus[] : undefined;
      const rows = placements().list({
        ...(managerParam ? { manager: managerParam as WorkerManagerKind } : {}),
        ...(status?.length ? { status } : {}),
      });
      const usageByShadow = await fetchDiskUsageByShadow(getGateway(), rows);
      return c.json({
        placements: rows.map(row => {
          const used = row.workerId ? usageByShadow.get(`${row.workerId}:${row.shadowId}`) : undefined;
          return used === undefined ? row : { ...row, dataDiskUsedBytes: used };
        }),
      });
    })
    .post("/:id/approve", async c => {
      const auth = requireAdmin(c);
      if (isGuardResponse(auth)) return auth;
      const rawText = await c.req.text();
      const body = rawText.trim() ? JSON.parse(rawText) : {};
      return c.json({ placement: placements().approve(auth.account.id, c.req.param("id"), body) });
    })
    .post("/:id/reject", c => {
      const auth = requireAdmin(c);
      if (isGuardResponse(auth)) return auth;
      return c.json({ placement: placements().reject(auth.account.id, c.req.param("id")) });
    })
    .post("/:id/resize", async c => {
      const auth = requireAdmin(c);
      if (isGuardResponse(auth)) return auth;
      return c.json({ placement: placements().resize(auth.account.id, c.req.param("id"), await c.req.json()) });
    })
    .post("/:id/root", async c => {
      const auth = requireAdmin(c);
      if (isGuardResponse(auth)) return auth;
      const { rootAllowed } = z.object({ rootAllowed: z.boolean() }).strict().parse(await c.req.json());
      return c.json({ placement: placements().setRoot(auth.account.id, c.req.param("id"), rootAllowed) });
    })
    .post("/:id/release", async c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const admin = isPlatformAdministrator(db, auth.account.id);
      const rawText = await c.req.text();
      const body = rawText.trim() ? z.object({ purge: z.boolean().optional() }).strict().parse(JSON.parse(rawText)) : {};
      const queryPurge = c.req.query("purge");
      const purge = body.purge ?? (queryPurge === "true" ? true : queryPurge === "false" ? false : undefined);
      const store = placements();
      const existing = store.require(c.req.param("id"));
      const gateway = getGateway();
      const runtimeWorkerId = gateway?.scheduler.placements.find({ agentId: existing.agentId, shadowId: existing.shadowId })?.workerId ?? null;
      return c.json({
        placement: store.release(auth.account.id, existing.id, { admin, purge, runtimeWorkerId }),
      });
    });
}

/** Shadow-scoped placement routes: mounted inside `/api/agents`. */
export function createShadowPlacementRoutes(db: DrizzleDB, getGateway: () => WorkerGateway | undefined = defaultGateway) {
  const workerStore = new WorkerStore(db, () => getGateway()?.scheduler.config.homeWorkerId);
  const placements = () => new PlacementStore(db, { workerStore, liveState: liveStateProvider(getGateway) });

  return new Hono()
    .onError(onError)
    .get("/:agentId/shadows/:shadowId/placement", async c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const scope = { agentId: c.req.param("agentId"), shadowId: c.req.param("shadowId") };
      const agents = new AgentStore(db);
      const agent = agents.requirePermission(auth.account.id, scope.agentId, "container_ops");
      const shadow = agents.shadow(scope.shadowId);
      if (shadow.agentId !== scope.agentId) throw new AgentError("scope_mismatch", 409);
      if (shadow.status === "deleted") throw new AgentError("shadow_deleted", 409);

      const gateway = getGateway();
      const store = placements();
      const open = store.openForShadow(scope.shadowId);
      const spec = open?.specId ? store.specs.get(open.specId) ?? null : null;
      const usageMap = open ? await fetchDiskUsageByShadow(gateway, [open]) : new Map<string, number>();
      const dataDiskUsedBytes = open?.workerId ? usageMap.get(`${open.workerId}:${open.shadowId}`) : undefined;

      // The Workers this Agent may be pinned to: its team's, or its owner's own.
      const ownerWorkers = (agent.teamId
        ? workerStore.list({ manager: "team", teamId: agent.teamId })
        : workerStore.list({ manager: "account", accountId: auth.account.id })).map(w => enrichWorker(w, gateway));
      const specs = store.specsWithAvailability(false);

      // Compute disk-limit-ineffective notice for personal placements with disk limits on a Worker without quota support.
      let diskLimitIneffective: { dataDisk: boolean; systemDisk: boolean; reasons: string[] } | null = null;
      if (open && open.managerKind !== "platform" && open.status === "active" && (open.dataDiskGib !== null || open.systemDiskGib !== null)) {
        const effectiveWorkerId = open.workerId ?? gateway?.scheduler.placements.find(scope)?.workerId ?? null;
        if (effectiveWorkerId) {
          const live = gateway?.list().find(w => w.workerId === effectiveWorkerId && !w.revoked);
          const iso = live?.health?.isolation;
          const dataDisk = open.dataDiskGib !== null && !iso?.dataDiskQuota;
          const systemDisk = open.systemDiskGib !== null && !iso?.systemDiskLimit;
          if (dataDisk || systemDisk) {
            diskLimitIneffective = {
              dataDisk,
              systemDisk,
              reasons: iso?.reasons?.length ? iso.reasons : ["Worker 未上报磁盘配额能力"],
            };
          }
        }
      }

      return c.json({
        placement: open ? { ...open, spec, ...(dataDiskUsedBytes !== undefined ? { dataDiskUsedBytes } : {}) } : null,
        workerManager: agent.teamId ? "team" : "account",
        teamId: agent.teamId,
        workers: ownerWorkers,
        specs,
        diskLimitIneffective,
      });
    })
    .put("/:agentId/shadows/:shadowId/placement", async c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const scope = { agentId: c.req.param("agentId"), shadowId: c.req.param("shadowId") };
      const store = placements();
      const result = store.request(auth.account.id, scope, await c.req.json());
      const spec = result?.specId ? store.specs.get(result.specId) ?? null : null;
      return c.json({ placement: result ? { ...result, spec } : null });
    })
    .delete("/:agentId/shadows/:shadowId/placement", c => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const scope = { agentId: c.req.param("agentId"), shadowId: c.req.param("shadowId") };
      const queryPurge = c.req.query("purge");
      const purge = queryPurge === "true" ? true : queryPurge === "false" ? false : undefined;
      const gateway = getGateway();
      const runtimeWorkerId = gateway?.scheduler.placements.find(scope)?.workerId ?? null;
      const result = placements().release(auth.account.id, scope, { purge, runtimeWorkerId });
      return c.json({ placement: result });
    });
}
