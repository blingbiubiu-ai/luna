import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskQuota, mountFor, parseQuotaReport, parseQuotaUsage, projectQuotaReason } from "../../apps/worker/src/disk-quota";
import { FS_IOC_FSSETXATTR, seccompProfile, type SeccompRule } from "../../apps/worker/src/seccomp";
import { DockerEnvironmentDriver } from "../../apps/worker/src/docker-driver";
import { WorkerConfig } from "../../apps/worker/src/config";
import { EnvironmentStore } from "../../apps/worker/src/environment-store";
import { createScopedResources } from "@luna/host-runtime/scoped-runner-resources";
import { ScopedResourceStore } from "@luna/host-runtime/scoped-resource-store";
import { ExecutionError } from "@luna/execution-store";

// Unit tests only: commands are captured, never run. Real quota behaviour is verified on a Linux XFS host.
const mountinfo = [
  "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "30 22 8:16 / /data rw,relatime shared:2 - xfs /dev/sdb rw,attr2,inode64,prjquota",
  "31 22 8:32 / /data/docker rw,relatime shared:3 - xfs /dev/sdc rw,attr2,inode64,noquota",
  "32 22 8:48 / /srv/with\\040space rw - xfs /dev/sdd rw,pquota",
].join("\n");

test("the longest matching mount decides whether project quotas apply", () => {
  expect(projectQuotaReason("/data/luna-worker", mountFor("/data/luna-worker", mountinfo))).toBeUndefined();
  expect(projectQuotaReason("/data/docker/overlay2", mountFor("/data/docker/overlay2", mountinfo))).toBe("/data/docker is not mounted with prjquota");
  expect(projectQuotaReason("/home/luna", mountFor("/home/luna", mountinfo))).toBe("/home/luna is on ext4, not XFS");
  expect(mountFor("/dataset", mountinfo)?.mountPoint).toBe("/");
  expect(projectQuotaReason("/srv/with space/w", mountFor("/srv/with space/w", mountinfo))).toBeUndefined();
});

test("quota usage is read from xfs_quota's used-blocks column in KiB", () => {
  expect(parseQuotaUsage("/dev/sdb   2048   0   20971520   00 [--------] /data\n")).toBe(2048 * 1024);
  expect(parseQuotaUsage("")).toBeUndefined();
  const report = parseQuotaReport("#0 100 0 0 00 [--------]\n#100000 2048 0 20971520 00 [--------]\n#100001 4096 0 104857600 00 [--------]\n");
  expect(report.get(100000)).toBe(2048 * 1024);
  expect(report.get(100001)).toBe(4096 * 1024);
});

test("quota commands run in a privileged helper and pass paths as arguments, never inside the script", async () => {
  const calls: string[][] = [];
  const db = new Database(":memory:");
  const disk = new DiskQuota(db as never, async args => { calls.push(args); return "#100000 1024 0 20 00 [--]\n#100001 2048 0 20 00 [--]\n"; }, { dataRoot: "/data/w", imageDigest: "sha256:img", network: "luna-execution" });
  const scope = { agentId: "a", shadowId: "s" };
  const scope2 = { agentId: "a", shadowId: "t" };
  await disk.apply(scope, "/data/w/home", 20);
  expect(calls).toHaveLength(0); // not ready: nothing runs
  disk.readiness = { dataDiskQuota: true, systemDiskLimit: true, networkIsolation: true, reasons: [] };
  const evil = "/data/w/home; rm -rf /";
  await disk.apply(scope, evil, 20);
  const args = calls[0]!;
  expect(args.slice(0, 9)).toEqual(["run", "--rm", "--privileged", "--pid=host", "--network", "none", "--user", "0:0", "--entrypoint"]);
  expect(args.at(-4)).toBe("luna-quota");
  expect(args.slice(-3)).toEqual([evil, "100000", "20"]);
  expect(args.find(a => a.startsWith("set -e"))).not.toContain(evil);
  expect(disk.projectId(scope)).toBe(100000);
  expect(disk.projectId(scope2)).toBe(100001);
  // Concurrent and repeated usage reads share a single batched xfs_quota report helper call.
  const [u1, u2] = await Promise.all([disk.usage(scope, "/data/w/home"), disk.usage(scope2, "/data/w/home2")]);
  expect(u1).toBe(1024 * 1024);
  expect(u2).toBe(2048 * 1024);
  expect(await disk.usage(scope, "/data/w/home")).toBe(1024 * 1024);
  expect(calls).toHaveLength(2); // 1 apply + 1 batched report
  await disk.remove(scope, "/nonexistent");
  expect(disk.projectId(scope)).toBe(100002);
  await expect(disk.apply(scope, "/x", 0)).rejects.toThrow("invalid_disk_limit");
});

test("system disk and network options apply only where the host supports them", async () => {
  const disk = new DiskQuota(new Database(":memory:") as never, async () => "", { dataRoot: "/d", imageDigest: "sha256:i", network: "n" });
  expect(disk.systemDiskArgs(20)).toEqual([]);
  disk.readiness = { ...disk.readiness, systemDiskLimit: true };
  expect(disk.systemDiskArgs(20)).toEqual(["--storage-opt", "size=20G"]);
  expect(disk.systemDiskArgs(undefined)).toEqual([]);
  expect(DiskQuota.networkCreateArgs("n")).toEqual(["network", "create", "-o", "com.docker.network.bridge.enable_icc=false", "n"]);
});

test("ensureNetwork creates isolated network when missing", async () => {
  const calls: string[][] = [];
  const disk = new DiskQuota(new Database(":memory:") as never, async args => {
    calls.push(args);
    if (args[1] === "inspect") throw new Error("No such network");
    return "net-id\n";
  }, { dataRoot: "/d", imageDigest: "sha256:i", network: "luna-execution" });
  await disk.ensureNetwork();
  expect(calls).toEqual([
    ["network", "inspect", "luna-execution"],
    ["network", "create", "-o", "com.docker.network.bridge.enable_icc=false", "luna-execution"],
  ]);
});

test("ensureNetwork recreates an existing network with ICC enabled when no containers are connected", async () => {
  const calls: string[][] = [];
  const disk = new DiskQuota(new Database(":memory:") as never, async args => {
    calls.push(args);
    if (args[1] === "inspect") return JSON.stringify([{ Options: {}, Containers: {} }]);
    return "";
  }, { dataRoot: "/d", imageDigest: "sha256:i", network: "luna-execution" });
  await disk.ensureNetwork();
  expect(calls).toEqual([
    ["network", "inspect", "luna-execution"],
    ["network", "rm", "luna-execution"],
    ["network", "create", "-o", "com.docker.network.bridge.enable_icc=false", "luna-execution"],
  ]);
});

test("ensureNetwork leaves an existing ICC-enabled network alone when containers are connected and check() reports it", async () => {
  const calls: string[][] = [];
  const disk = new DiskQuota(new Database(":memory:") as never, async args => {
    calls.push(args);
    if (args[0] === "network" && args[1] === "inspect") {
      return JSON.stringify([{ Options: {}, Containers: { c1: { Name: "luna-exec-1" } } }]);
    }
    return JSON.stringify({ Driver: "overlay2", DockerRootDir: "/var/lib/docker", DriverStatus: [["Backing Filesystem", "extfs"]] });
  }, { dataRoot: "/d", imageDigest: "sha256:i", network: "luna-execution" });
  await disk.ensureNetwork();
  expect(calls).toEqual([["network", "inspect", "luna-execution"]]);
  const readiness = await disk.check();
  expect(readiness.networkIsolation).toBe(false);
  expect(readiness.reasons.some(r => r.includes("container-to-container") && r.includes("1 connected container"))).toBe(true);
});

test("ensureNetwork is a no-op when network already has enable_icc=false", async () => {
  const calls: string[][] = [];
  const disk = new DiskQuota(new Database(":memory:") as never, async args => {
    calls.push(args);
    return JSON.stringify([{ Options: { "com.docker.network.bridge.enable_icc": "false" }, Containers: {} }]);
  }, { dataRoot: "/d", imageDigest: "sha256:i", network: "luna-execution" });
  await disk.ensureNetwork();
  expect(calls).toEqual([["network", "inspect", "luna-execution"]]);
});

test("readiness reports each unmet guarantee instead of failing the Worker", async () => {
  const disk = new DiskQuota(new Database(":memory:") as never, async args => {
    if (args[0] === "network") return JSON.stringify([{ Options: {} }]);
    return JSON.stringify({ Driver: "overlay2", DockerRootDir: "/var/lib/docker", DriverStatus: [["Backing Filesystem", "extfs"]] });
  }, { dataRoot: "/d", imageDigest: "sha256:i", network: "luna-execution" });
  const readiness = await disk.check();
  expect(readiness.networkIsolation).toBe(false);
  expect(readiness.reasons.some(r => r.includes("container-to-container"))).toBe(true);
  expect(readiness.dataDiskQuota).toBe(false);
  expect(readiness.systemDiskLimit).toBe(false);
});

test("the seccomp profile refuses only FS_IOC_FSSETXATTR, including with upper bits set", () => {
  const profile = JSON.parse(seccompProfile(), (_k, v, ctx?: { source: string }) => typeof v === "number" && ctx && !Number.isSafeInteger(v) ? BigInt(ctx.source) : typeof v === "number" ? BigInt(v) : v) as { syscalls: SeccompRule[] };
  const ioctl = profile.syscalls.filter(rule => rule.names.includes("ioctl"));
  expect(ioctl.every(rule => rule.action === "SCMP_ACT_ALLOW" && rule.args?.length === 1)).toBe(true); // no unconditional allow left
  const args = ioctl.map(rule => rule.args![0]!);
  const allowed = (cmd: bigint) => args.some(a => a.op === "SCMP_CMP_LT" ? cmd < a.value : (cmd & a.value) === a.valueTwo);
  const X = FS_IOC_FSSETXATTR;
  for (const cmd of [0n, 0x5413n, 0x801c581fn, X - 1n, X + 1n, 0x40086602n, 0xc0185879n, 0xffffffffn]) expect(allowed(cmd)).toBe(true);
  for (const cmd of [X, X | 1n << 32n, X | 0xffffffff00000000n, 0x5413n | 1n << 40n, 1n << 32n]) expect(allowed(cmd)).toBe(false);
  // The MASKED_EQ blocks tile (X, 2^32) exactly once.
  const blocks = args.filter(a => a.op === "SCMP_CMP_MASKED_EQ").map(a => [a.valueTwo!, a.valueTwo! + (~a.value & ((1n << 64n) - 1n))] as const).sort((p, q) => p[0] < q[0] ? -1 : 1);
  let next = X + 1n;
  for (const [from, to] of blocks) { expect(from).toBe(next); next = to + 1n; }
  expect(next).toBe(1n << 32n);
  expect(profile.syscalls.length).toBeGreaterThan(20); // the rest of Docker's default is kept
});

test("containers launch with the seccomp profile, written once under the data root", () => {
  const root = mkdtempSync(join(tmpdir(), "luna-seccomp-"));
  try {
    const disk = new DiskQuota(new Database(":memory:") as never, async () => "", { dataRoot: root, imageDigest: "sha256:i", network: "n" });
    const [flag, value] = disk.seccompArgs();
    expect(flag).toBe("--security-opt");
    expect(value).toMatch(new RegExp(`^seccomp=${root}/luna-seccomp-[0-9a-f]{12}\\.json$`));
    expect(readFileSync(value!.slice("seccomp=".length), "utf8")).toBe(seccompProfile());
    expect(disk.seccompArgs()).toEqual([flag!, value!]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("DockerEnvironmentDriver always enables isolation, skips unsupported disk limits gracefully, and injects resource env vars", async () => {
  const root = mkdtempSync(join(tmpdir(), "luna-driver-iso-"));
  const db = new Database(":memory:");
  try {
    const home = join(root, "worker");
    mkdirSync(home, { recursive: true });
    const imageDigest = `sha256:${"a".repeat(64)}`;
    const driver = new DockerEnvironmentDriver(db, WorkerConfig.parse({
      workerId: "w1", runtimeId: "rt1", dataRoot: home, controlToken: "t".repeat(43),
      imageDigest, runtimeEndpoint: "http://127.0.0.1:8091",
    }));
    const calls: string[][] = [];
    // Stub private docker() to capture commands without invoking the real Docker daemon.
    (driver as unknown as { docker: (args: string[]) => Promise<string> }).docker = async (args: string[]) => {
      calls.push(args);
      if (args[0] === "container" && args[1] === "inspect") throw new ExecutionError(503, "docker_object_missing");
      if (args[0] === "info" && args[2] === "{{.NCPU}}") return "8\n";
      if (args[0] === "info" && args[2] === "{{.MemTotal}}") return `${32 * 1024 ** 3}\n`;
      if (args[0] === "run") return "cid-123\n";
      return "";
    };
    const store = new EnvironmentStore(db);
    const scope = { agentId: "agent1", shadowId: "shadow1", placementGeneration: 1 };
    const bundle = createScopedResources(scope, []);
    new ScopedResourceStore(home).publish(bundle, scope, bundle.selection);
    const { environment } = store.prepare({
      requestId: "req1",
      occupant: { kind: "maintenance", scope, operationId: "op1", operationHash: "b".repeat(64), contextId: "ctx1" },
      spec: {
        protocolVersion: 2, scope, resourceSelection: bundle.selection, environmentId: "luna",
        scopeKey: "session:1", mode: "shared", imageDigest, callbackRuntimeId: "rt1",
        resources: { memory: "4g", cpus: 2, pidsLimit: 256, dataDiskGib: 20, systemDiskGib: 10 },
      },
    });

    // Readiness defaults to unsupported (like macOS/ext4): ensure() must still succeed without xfs_quota or --storage-opt.
    const cid = await driver.ensure(environment);
    expect(cid).toBe("cid-123");
    const runArgs = calls.find(c => c[0] === "run")!;
    expect(runArgs).toBeDefined();
    // No xfs_quota helper container was run
    expect(calls.filter(c => c[0] === "run")).toHaveLength(1);
    // Seccomp profile is always passed
    const seccompIdx = runArgs.findIndex(a => a.startsWith("seccomp="));
    expect(seccompIdx).toBeGreaterThan(0);
    expect(runArgs[seccompIdx - 1]).toBe("--security-opt");
    expect(runArgs[seccompIdx]).toMatch(/luna-seccomp-[0-9a-f]{12}\.json$/);
    // --storage-opt is omitted because systemDiskLimit is false
    expect(runArgs).not.toContain("--storage-opt");
    // Resource awareness env vars are injected
    const envPairs = new Map<string, string>();
    for (let i = 0; i < runArgs.length - 1; i++) {
      if (runArgs[i] === "-e") {
        const eq = runArgs[i + 1]!.indexOf("=");
        envPairs.set(runArgs[i + 1]!.slice(0, eq), runArgs[i + 1]!.slice(eq + 1));
      }
    }
    expect(envPairs.get("LUNA_CPUS")).toBe("2");
    expect(envPairs.get("LUNA_MEMORY_BYTES")).toBe(String(4 * 1024 ** 3));
    expect(envPairs.get("OMP_NUM_THREADS")).toBe("2");
    expect(envPairs.get("MAKEFLAGS")).toBe("-j2");
    expect(envPairs.get("UV_THREADPOOL_SIZE")).toBe("4");
    expect(envPairs.get("GOMAXPROCS")).toBe("2");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
