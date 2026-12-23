import { describe, expect, test } from "bun:test";
import { openPlatformExecutionDatabase } from "@luna/execution-store";
import { AgentSettings } from "@/agents/agent-settings-store";
import { EnvironmentManager } from "../../apps/worker/src/environment-manager";
import { EnvironmentStore } from "../../apps/worker/src/environment-store";

describe("Container idle auto-stop", () => {
  test("AgentSettings defaults container.idleStopMinutes to 0 (disabled) and validates bounds", () => {
    const parsed = AgentSettings.parse({});
    expect(parsed.container.idleStopMinutes).toBe(0);
    expect(AgentSettings.parse({ container: { idleStopMinutes: 60 } }).container.idleStopMinutes).toBe(60);
    expect(() => AgentSettings.parse({ container: { idleStopMinutes: -1 } })).toThrow();
    expect(() => AgentSettings.parse({ container: { idleStopMinutes: 10081 } })).toThrow();
  });

  test("Worker EnvironmentManager stops idle running containers past threshold and skips disabled or active ones", async () => {
    const db = openPlatformExecutionDatabase(":memory:");
    const store = new EnvironmentStore(db);
    let running = true;
    let stopCalls = 0;

    const fakeDriver = {
      inspect: async () => ({ Id: "cid-1", State: { Running: running }, Config: { Labels: {} }, Mounts: [] }),
      stop: async () => {
        stopCalls++;
        running = false;
      },
      executorAddress: () => "http://127.0.0.1:9999",
      controlToken: () => "tok",
    } as unknown as ConstructorParameters<typeof EnvironmentManager>[1];

    const manager = new EnvironmentManager(store, fakeDriver);
    // Stub idle() to return true (no active executor jobs or console streams).
    (manager as unknown as { idle: () => Promise<boolean> }).idle = async () => true;

    const initialRecord = {
      id: "env-1",
      instanceId: "inst-1",
      spec: {
        protocolVersion: 2,
        scope: { agentId: "agent-1", shadowId: "shadow-1", placementGeneration: 1 },
        resourceSelection: { digest: "a".repeat(64), publicRevision: "b".repeat(64), agentToolsRevision: "c".repeat(64) },
        environmentId: "env-1",
        scopeKey: "shadow:shadow-1",
        mode: "shared",
        imageDigest: `sha256:${"b".repeat(64)}`,
        callbackRuntimeId: "rt-1",
        resources: { memory: "2g", cpus: 2, pidsLimit: 512 },
      },
      state: "ready",
      containerId: "cid-1",
      endpoint: "http://127.0.0.1:9999",
      bootId: "boot-1",
      idleSince: Date.now() - 2 * 3600_000,
    };
    db.prepare("INSERT INTO worker_environments VALUES (?, ?)").run("env-1", JSON.stringify(initialRecord));

    // Default (0 = disabled): reap does NOT stop the container.
    await manager.reap();
    expect(stopCalls).toBe(0);
    expect(running).toBe(true);

    // Enabling 60m from disabled resets grace window to now -> reap does NOT stop immediately.
    manager.setContainerIdleStop("agent-1", 60 * 60_000);
    await manager.reap();
    expect(stopCalls).toBe(0);
    expect(running).toBe(true);

    // Backdate idleSince past 60m -> reap stops the container cleanly.
    const env = store.find("env-1")!;
    env.idleSince = Date.now() - 61 * 60_000;
    store.saveEnvironment(env);
    await manager.reap();
    expect(stopCalls).toBe(1);
    expect(running).toBe(false);
    expect(store.find("env-1")?.state).toBe("stopped");
    db.close();
  });
});
