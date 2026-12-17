import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { openExecutionDatabase } from "@luna/execution-store";
import { TokenAuthority } from "@luna/execution-transport";
import type { ServerWebSocket } from "bun";
import { RuntimeConfig } from "@/runtime/config";
import { RuntimeScheduler } from "@/runtime/scheduler";
import {
  WORKER_UPGRADE_CAPABILITY,
  WorkerGateway,
  type WorkerSocketData,
  type WorkerUpgradeRequest,
} from "@/runtime/worker-gateway";

function setupGateway(targetVersion: string, cooldownMs = 60_000) {
  const db = openExecutionDatabase(":memory:");
  const config = RuntimeConfig.parse({
    runtimeId: "runtime",
    serviceId: "service",
    environmentId: "environment",
    dataRoot: "/tmp/luna-auto-upgrade-test",
    homeWorkerId: "local",
    serviceToken: "s".repeat(43),
    adminToken: "a".repeat(43),
  });
  const scheduler = new RuntimeScheduler(db, config, new TokenAuthority(db));
  const gateway = new WorkerGateway(db, scheduler, undefined, undefined, {
    autoUpgradeCooldownMs: cooldownMs,
    releaseManifest: () => ({
      worker: {
        available: true,
        version: targetVersion,
        sha256: "f".repeat(64),
        size: 1234,
        downloadPath: "/api/worker/release/luna-worker.js",
      },
      images: {
        general: { variant: "general", label: "General", image: "luna-runner:latest", version: "latest", digest: null },
        developer: { variant: "developer", label: "Developer", image: "luna-runner-developer:latest", version: "latest", digest: null },
      },
    }),
  });

  const calls: Array<{ workerId: string; request: WorkerUpgradeRequest }> = [];
  gateway.upgradeWorker = async (workerId: string, request: WorkerUpgradeRequest = {}) => {
    calls.push({ workerId, request });
    return { accepted: true };
  };

  function connectWorker(workerId: string) {
    gateway.registerLocal({
      workerId,
      controlToken: randomBytes(32).toString("base64url"),
      port: 1,
      executorPortStart: 41000,
      executorPortEnd: 41010,
    });
    const sent: string[] = [];
    const ws = {
      data: { workerId, gateway },
      send(payload: string) {
        sent.push(payload);
        return payload.length;
      },
      close() {},
      terminate() {},
    } as unknown as ServerWebSocket<WorkerSocketData>;
    gateway.open(ws);
    return { ws, sent };
  }

  function sendHeartbeat(
    ws: ServerWebSocket<WorkerSocketData>,
    overrides: Partial<{
      workerVersion: string;
      managedBinary: boolean;
      occupied: number;
      capabilities: string[];
      upgrade: { state: "idle" | "pulling_image" | "downloading_worker" | "restarting" | "succeeded" | "failed"; targetVersion?: string; updatedAt: number };
    }> = {},
  ) {
    const workerId = ws.data.workerId;
    gateway.message(
      ws,
      JSON.stringify({
        type: "heartbeat",
        health: {
          workerId,
          imageDigest: `sha256:${"a".repeat(64)}`,
          workerVersion: overrides.workerVersion ?? "old000000001",
          managedBinary: overrides.managedBinary ?? true,
          capabilities: overrides.capabilities ?? [WORKER_UPGRADE_CAPABILITY],
          capacity: 4,
          occupied: overrides.occupied ?? 0,
          ready: true,
          projects: [],
          ...(overrides.upgrade ? { upgrade: overrides.upgrade } : {}),
        },
      }),
    );
  }

  return { db, gateway, calls, connectWorker, sendHeartbeat };
}

describe("WorkerGateway idle auto-upgrade", () => {
  test("triggers binary-only upgrade for idle managed remote worker with outdated version", async () => {
    const { db, calls, connectWorker, sendHeartbeat } = setupGateway("new000000002");
    try {
      const { ws } = connectWorker("worker-remote-1");
      sendHeartbeat(ws, { workerVersion: "old000000001", occupied: 0, managedBinary: true });
      await Promise.resolve();
      expect(calls).toEqual([
        { workerId: "worker-remote-1", request: { upgradeWorker: true, upgradeImage: false } },
      ]);
    } finally {
      db.close();
    }
  });

  test("skips auto-upgrade when worker is busy or unmanaged or already on latest version", async () => {
    const { db, calls, connectWorker, sendHeartbeat } = setupGateway("new000000002");
    try {
      const busy = connectWorker("worker-busy");
      sendHeartbeat(busy.ws, { workerVersion: "old000000001", occupied: 1, managedBinary: true });

      const unmanaged = connectWorker("worker-unmanaged");
      sendHeartbeat(unmanaged.ws, { workerVersion: "old000000001", occupied: 0, managedBinary: false });

      const upToDate = connectWorker("worker-current");
      sendHeartbeat(upToDate.ws, { workerVersion: "new000000002", occupied: 0, managedBinary: true });

      const upgrading = connectWorker("worker-upgrading");
      sendHeartbeat(upgrading.ws, {
        workerVersion: "old000000001",
        occupied: 0,
        managedBinary: true,
        upgrade: { state: "downloading_worker", targetVersion: "new000000002", updatedAt: Date.now() },
      });

      await Promise.resolve();
      expect(calls).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("enforces cooldown and attempt cap for the same target version", async () => {
    const { db, calls, connectWorker, sendHeartbeat } = setupGateway("new000000002", 0);
    try {
      const { ws } = connectWorker("worker-retry");
      sendHeartbeat(ws, { workerVersion: "old000000001" });
      await Promise.resolve();
      sendHeartbeat(ws, { workerVersion: "old000000001" });
      await Promise.resolve();
      sendHeartbeat(ws, { workerVersion: "old000000001" });
      await Promise.resolve();
      // Capped at 2 attempts for the same targetVersion.
      expect(calls).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});
