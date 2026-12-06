import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { openExecutionDatabase, type SqlDatabase } from "@luna/execution-store";
import { TokenAuthority } from "@luna/execution-transport";
import { DataConnection } from "@/data/data-connection";
import * as schema from "@/data/schema";
import { setLunaHome } from "@/shared";
import { RuntimeConfig } from "@/runtime/config";
import { RuntimeScheduler } from "@/runtime/scheduler";
import { WorkerGateway } from "@/runtime/worker-gateway";
import { ServicePlacementResolver } from "@/workers";
import {
  createPlacementRoutes,
  createShadowPlacementRoutes,
  createWorkerRoutes,
  createWorkerSpecRoutes,
} from "@/server/routes/workers";
import { fixturePlatformAdmin, fixtureScope } from "../helpers/platform-fixtures";

let home: string;
let connection: DataConnection<typeof schema>;
let runtimeDb: SqlDatabase;
let scheduler: RuntimeScheduler;
let gateway: WorkerGateway;
let alice: ReturnType<typeof fixtureScope>;
let bob: ReturnType<typeof fixtureScope>;

function app(actor: string) {
  return new Hono()
    .use("*", async (c, next) => {
      (c as any).set("dashboardAuthSession", { authenticated: true, account: { id: actor, name: actor, provider: "test" } });
      (c as any).set("lunaRequestAuthKind", "dashboard-cookie");
      (c as any).set("lunaAuthorizationDb", connection.db);
      await next();
    })
    .route("/api/workers", createWorkerRoutes(connection.db, () => gateway))
    .route("/api/worker-specs", createWorkerSpecRoutes(connection.db, () => gateway))
    .route("/api/placements", createPlacementRoutes(connection.db, () => gateway))
    .route("/api/agents", createShadowPlacementRoutes(connection.db, () => gateway));
}

function makeWorkerOnline(workerId: string, isolation: { dataDiskQuota: boolean; systemDiskLimit: boolean; networkIsolation: boolean; reasons: string[] }) {
  scheduler.workers.heartbeat(workerId, {
    workerId,
    imageDigest: `sha256:${"a".repeat(64)}`,
    workerVersion: "v1.0.0",
    imageRef: "luna-runner:latest",
    imageVariant: "general",
    managedBinary: true,
    capacity: 4,
    occupied: 0,
    ready: true,
    capabilities: ["shadow-scope-v2", "worker-upgrade-v1"],
    projects: ["shared"],
    isolation,
  });
  (gateway as any).sockets.set(workerId, { data: { workerId, gateway }, send: () => 1, close: () => {}, terminate: () => {} });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-unified-worker-routes-"));
  setLunaHome(home);
  connection = new DataConnection(schema);
  alice = fixtureScope(connection.db, "alice");
  bob = fixtureScope(connection.db, "bob");
  fixturePlatformAdmin(connection.db, "admin");

  runtimeDb = openExecutionDatabase(":memory:");
  const config = RuntimeConfig.parse({
    runtimeId: "runtime", serviceId: "service", environmentId: "env",
    dataRoot: home, homeWorkerId: "local-home",
    serviceToken: "s".repeat(43), adminToken: "a".repeat(43),
  });
  const resolver = new ServicePlacementResolver(connection.db, { homeWorkerId: "local-home" });
  scheduler = new RuntimeScheduler(runtimeDb, config, new TokenAuthority(runtimeDb), resolver);
  gateway = new WorkerGateway(runtimeDb, scheduler, undefined, resolver);
});

afterEach(() => {
  gateway.close();
  runtimeDb.close();
  connection.close();
  rmSync(home, { recursive: true, force: true });
});

test("workers routes enforce account vs platform admin authorization and support binding, capacity, pause, and unbind", async () => {
  // Non-admin cannot list platform workers or generate platform binding code
  expect((await app("alice").request("/api/workers?manager=platform")).status).toBe(403);
  expect((await app("alice").request("/api/workers/binding-code", {
    method: "POST", body: JSON.stringify({ manager: "platform" }),
  })).status).toBe(403);

  // Admin generates platform binding code and binds a platform worker
  const codeRes = await app("admin").request("/api/workers/binding-code", {
    method: "POST", body: JSON.stringify({ manager: "platform" }),
  });
  expect(codeRes.status).toBe(200);
  const { code: platCode } = await codeRes.json() as { code: string };
  const bindRes = await gateway.http(new Request("http://localhost/api/worker/bind", {
    method: "POST", body: JSON.stringify({ code: platCode }),
  }));
  expect(bindRes.status).toBe(200);
  const { workerId: platId } = await bindRes.json() as { workerId: string };
  makeWorkerOnline(platId, { dataDiskQuota: true, systemDiskLimit: true, networkIsolation: true, reasons: [] });

  // Admin lists platform workers and registers capacity
  const patchRes = await app("admin").request(`/api/workers/${platId}`, {
    method: "PATCH", body: JSON.stringify({ capacity: { cpus: 8, memoryMib: 16384, diskGib: 200 } }),
  });
  expect(patchRes.status).toBe(200);
  const patched = await patchRes.json() as { worker: { capacity: { cpus: number }; isolationReady: boolean; online: boolean } };
  expect(patched.worker.capacity.cpus).toBe(8);
  expect(patched.worker.isolationReady).toBe(true);
  expect(patched.worker.online).toBe(true);

  // Non-admin cannot patch or delete platform worker
  expect((await app("alice").request(`/api/workers/${platId}`, {
    method: "PATCH", body: JSON.stringify({ paused: true }),
  })).status).toBe(403);
  expect((await app("alice").request(`/api/workers/${platId}`, { method: "DELETE" })).status).toBe(403);

  // Alice binds her own personal worker
  const aliceCode = ((await (await app("alice").request("/api/workers/binding-code", { method: "POST" })).json()) as { code: string }).code;
  const { workerId: aliceWorkerId } = await (await gateway.http(new Request("http://localhost/api/worker/bind", {
    method: "POST", body: JSON.stringify({ code: aliceCode }),
  }))).json() as { workerId: string };
  makeWorkerOnline(aliceWorkerId, { dataDiskQuota: false, systemDiskLimit: false, networkIsolation: true, reasons: ["ext4 filesystem"] });

  const aliceList = await (await app("alice").request("/api/workers")).json() as { workers: { workerId: string }[] };
  expect(aliceList.workers.map(w => w.workerId)).toEqual([aliceWorkerId]);

  // Bob cannot patch or unbind Alice's worker
  expect((await app("bob").request(`/api/workers/${aliceWorkerId}`, {
    method: "PATCH", body: JSON.stringify({ paused: true }),
  })).status).toBe(403);
  expect((await app("bob").request(`/api/workers/${aliceWorkerId}`, { method: "DELETE" })).status).toBe(403);
});

test("shadow placement and admin placement routes handle personal disk-limit-ineffective notice and full platform lifecycle", async () => {
  // Bind 1 personal worker for Alice (no disk quota) and 1 platform worker (full isolation)
  const aliceCode = ((await (await app("alice").request("/api/workers/binding-code", { method: "POST" })).json()) as { code: string }).code;
  const { workerId: aliceWorkerId } = await (await gateway.http(new Request("http://localhost/api/worker/bind", {
    method: "POST", body: JSON.stringify({ code: aliceCode }),
  }))).json() as { workerId: string };
  makeWorkerOnline(aliceWorkerId, { dataDiskQuota: false, systemDiskLimit: false, networkIsolation: true, reasons: ["ext4 filesystem"] });

  const platCode = ((await (await app("admin").request("/api/workers/binding-code", {
    method: "POST", body: JSON.stringify({ manager: "platform" }),
  })).json()) as { code: string }).code;
  const { workerId: platId } = await (await gateway.http(new Request("http://localhost/api/worker/bind", {
    method: "POST", body: JSON.stringify({ code: platCode }),
  }))).json() as { workerId: string };
  makeWorkerOnline(platId, { dataDiskQuota: true, systemDiskLimit: true, networkIsolation: true, reasons: [] });
  await app("admin").request(`/api/workers/${platId}`, {
    method: "PATCH", body: JSON.stringify({ capacity: { cpus: 8, memoryMib: 16384, diskGib: 200 } }),
  });

  // Admin creates a spec; non-admin cannot create specs
  expect((await app("alice").request("/api/worker-specs", {
    method: "POST", body: JSON.stringify({ name: "S", cpus: 2, memoryMib: 4096, diskGib: 20 }),
  })).status).toBe(403);
  const specRes = await app("admin").request("/api/worker-specs", {
    method: "POST", body: JSON.stringify({ name: "Standard", cpus: 2, memoryMib: 4096, diskGib: 20, systemDiskGib: 10 }),
  });
  expect(specRes.status).toBe(201);
  const { spec } = await specRes.json() as { spec: { id: string } };

  // Any logged-in user can read active specs with availability
  const specsList = await (await app("alice").request("/api/worker-specs")).json() as { specs: { id: string; availableCount: number }[] };
  expect(specsList.specs[0]?.availableCount).toBe(4);

  // Alice puts personal placement with disk limits on her ext4 worker -> diskLimitIneffective reported
  const putPersonal = await app("alice").request(`/api/agents/${alice.agentId}/shadows/${alice.shadowId}/placement`, {
    method: "PUT",
    body: JSON.stringify({ manager: "account", workerId: aliceWorkerId, limits: { cpus: 2, memoryMib: 2048, dataDiskGib: 20 } }),
  });
  expect(putPersonal.status).toBe(200);
  const getPersonal = await (await app("alice").request(`/api/agents/${alice.agentId}/shadows/${alice.shadowId}/placement`)).json() as {
    placement: { status: string };
    diskLimitIneffective: { dataDisk: boolean; systemDisk: boolean; reasons: string[] } | null;
  };
  expect(getPersonal.placement.status).toBe("active");
  expect(getPersonal.diskLimitIneffective).toEqual({
    dataDisk: true,
    systemDisk: false,
    reasons: ["ext4 filesystem"],
  });

  // Release personal placement (purge=false default -> released)
  const delPersonal = await (await app("alice").request(`/api/agents/${alice.agentId}/shadows/${alice.shadowId}/placement`, { method: "DELETE" })).json() as {
    placement: { status: string };
  };
  expect(delPersonal.placement.status).toBe("released");

  // Alice requests platform placement
  const putPlat = await app("alice").request(`/api/agents/${alice.agentId}/shadows/${alice.shadowId}/placement`, {
    method: "PUT",
    body: JSON.stringify({ manager: "platform", specId: spec.id }),
  });
  expect(putPlat.status).toBe(200);
  const { placement: pending } = await putPlat.json() as { placement: { id: string; status: string } };
  expect(pending.status).toBe("pending");

  // Non-admin cannot view /api/placements or approve
  expect((await app("alice").request("/api/placements?manager=platform&status=pending")).status).toBe(403);
  expect((await app("alice").request(`/api/placements/${pending.id}/approve`, { method: "POST" })).status).toBe(403);

  // Admin lists & approves
  const queue = await (await app("admin").request("/api/placements?manager=platform&status=pending")).json() as { placements: { id: string }[] };
  expect(queue.placements.map(p => p.id)).toEqual([pending.id]);
  const approved = await (await app("admin").request(`/api/placements/${pending.id}/approve`, {
    method: "POST", body: JSON.stringify({ rootAllowed: true }),
  })).json() as { placement: { status: string; workerId: string; rootAllowed: boolean } };
  expect(approved.placement.status).toBe("active");
  expect(approved.placement.workerId).toBe(platId);
  expect(approved.placement.rootAllowed).toBe(true);

  // Agent owner (Alice) is allowed to call POST /api/placements/:id/release; Bob is not
  expect((await app("bob").request(`/api/placements/${pending.id}/release`, { method: "POST" })).status).toBe(403);
  const released = await (await app("alice").request(`/api/placements/${pending.id}/release`, { method: "POST" })).json() as {
    placement: { status: string };
  };
  expect(released.placement.status).toBe("releasing");
});
