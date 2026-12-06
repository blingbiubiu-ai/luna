import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join, resolve } from "node:path";
import { seccompProfile, profileName } from "./seccomp";
import { ExecutionError, type SqlDatabase } from "@luna/execution-store";
import type { ResourceScope } from "@luna/host-runtime/scoped-runner-resources";

export type DockerRunner = (args: string[]) => Promise<string>;
export interface IsolationReadiness { dataDiskQuota: boolean; systemDiskLimit: boolean; networkIsolation: boolean; reasons: string[] }

/** First project ID handed out; lower IDs are left to the host administrator. */
const FIRST_PROJECT_ID = 100_000;
const NETWORK_ICC = "com.docker.network.bridge.enable_icc";
const USAGE_CACHE_TTL_MS = 60_000;

interface MountEntry { mountPoint: string; fsType: string; options: string[] }
interface NetworkInspectEntry { Options?: Record<string, string>; Containers?: Record<string, unknown> }

/** The mount containing `path`, from /proc/self/mountinfo (Linux only). */
export function mountFor(path: string, mountinfo: string): MountEntry | undefined {
  const target = resolve(path);
  let best: MountEntry | undefined;
  for (const line of mountinfo.split("\n")) {
    const [left, right] = line.split(" - ");
    if (!left || !right) continue;
    const fields = left.split(" ");
    const mountPoint = (fields[4] ?? "").replace(/\\040/g, " ");
    const [fsType = "", , superOptions = ""] = right.split(" ");
    if (!(target === mountPoint || target.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`))) continue;
    if (!best || mountPoint.length >= best.mountPoint.length)
      best = { mountPoint, fsType, options: [...(fields[5] ?? "").split(","), ...superOptions.split(",")] };
  }
  return best;
}

/** XFS with project quotas enabled (`prjquota`/`pquota`, reported by the kernel as `prjquota`). */
export function projectQuotaReason(path: string, mount: MountEntry | undefined): string | undefined {
  if (!mount) return `no mount found for ${path}`;
  if (mount.fsType !== "xfs") return `${path} is on ${mount.fsType}, not XFS`;
  if (!mount.options.some(option => ["prjquota", "pquota"].includes(option))) return `${mount.mountPoint} is not mounted with prjquota`;
  return undefined;
}

/**
 * Container isolation and disk-limit enforcement for every Worker. The Shadow HOME gets an XFS
 * project quota when supported and requested; setting it needs host root, so a short-lived
 * privileged helper container enters the host's namespaces and runs the host's `xfs_quota`.
 * Arguments are passed positionally, never interpolated into the script.
 */
export class DiskQuota {
  readiness: IsolationReadiness = { dataDiskQuota: false, systemDiskLimit: false, networkIsolation: false, reasons: ["not checked"] };
  private usageCache: { expiresAt: number; byProjectId: Map<number, number> } | undefined;
  private usageInFlight: Promise<Map<number, number>> | undefined;
  constructor(private readonly db: SqlDatabase, private readonly docker: DockerRunner,
    private readonly config: { dataRoot: string; imageDigest: string; network: string }) {
    db.exec(`CREATE TABLE IF NOT EXISTS worker_quota_projects (shadow_id TEXT PRIMARY KEY, project_id INTEGER NOT NULL UNIQUE)`);
  }

  /**
   * Ensure the Worker's Docker network exists with inter-container communication disabled.
   * If an existing network has ICC enabled and no containers are attached, recreate it isolated;
   * if containers are still attached, leave it alone and `check()` will report it in `reasons`.
   */
  async ensureNetwork(): Promise<void> {
    let raw: string;
    try {
      raw = await this.docker(["network", "inspect", this.config.network]);
    } catch {
      await this.docker(DiskQuota.networkCreateArgs(this.config.network));
      return;
    }
    let network: NetworkInspectEntry | undefined;
    try {
      [network] = JSON.parse(raw) as NetworkInspectEntry[];
    } catch {
      return;
    }
    if (network?.Options?.[NETWORK_ICC] === "false") return;
    const connected = Object.keys(network?.Containers ?? {});
    if (connected.length > 0) return;
    try {
      await this.docker(["network", "rm", this.config.network]);
      await this.docker(DiskQuota.networkCreateArgs(this.config.network));
    } catch {
      // Leave for `check()` to report in readiness.reasons if removal raced with a container attach.
    }
  }

  /** Check the host once at startup; a Worker that is not fully isolated still runs, and reports why. */
  async check(): Promise<IsolationReadiness> {
    const reasons: string[] = [];
    const linux = platform() === "linux" && existsSync("/proc/self/mountinfo");
    const mountinfo = linux ? readFileSync("/proc/self/mountinfo", "utf8") : "";
    const dataReason = linux ? projectQuotaReason(this.config.dataRoot, mountFor(this.config.dataRoot, mountinfo)) : "disk quotas need a Linux host";
    if (dataReason) reasons.push(`data disk: ${dataReason}`);
    let systemReason: string | undefined = linux ? undefined : "disk quotas need a Linux host";
    if (linux) {
      try {
        const info = JSON.parse(await this.docker(["info", "--format", "{{json .}}"])) as { Driver?: string; DockerRootDir?: string; DriverStatus?: [string, string][] };
        const backing = info.DriverStatus?.find(([key]) => key === "Backing Filesystem")?.[1];
        if (info.Driver !== "overlay2") systemReason = `storage driver is ${info.Driver}, not overlay2`;
        else if (backing !== "xfs") systemReason = `Docker data is on ${backing}, not XFS`;
        else systemReason = projectQuotaReason(info.DockerRootDir ?? "/var/lib/docker", mountFor(info.DockerRootDir ?? "/var/lib/docker", mountinfo));
      } catch { systemReason = "docker info failed"; }
    }
    if (systemReason) reasons.push(`system disk: ${systemReason}`);
    let networkReason: string | undefined;
    try {
      const [network] = JSON.parse(await this.docker(["network", "inspect", this.config.network])) as NetworkInspectEntry[];
      if (network?.Options?.[NETWORK_ICC] !== "false") {
        const connected = Object.keys(network?.Containers ?? {}).length;
        networkReason = connected > 0
          ? `network ${this.config.network} allows container-to-container traffic (${connected} connected container(s)); stop them and restart the Worker to recreate it isolated`
          : `network ${this.config.network} allows container-to-container traffic; remove it so the Worker recreates it isolated`;
      }
    } catch { networkReason = `network ${this.config.network} is missing`; }
    if (networkReason) reasons.push(networkReason);
    this.readiness = { dataDiskQuota: !dataReason, systemDiskLimit: !systemReason, networkIsolation: !networkReason, reasons };
    return this.readiness;
  }

  /** `docker network create` options for every Worker: no traffic between containers. */
  static networkCreateArgs(network: string): string[] { return ["network", "create", "-o", `${NETWORK_ICC}=false`, network]; }

  /**
   * `docker run` options keeping files in their quota project: a seccomp profile refusing
   * FS_IOC_FSSETXATTR. Applies on every Worker; the profile's name carries its hash, so a
   * changed profile replaces containers once idle.
   */
  seccompArgs(): string[] {
    if (!this.seccompFile) {
      const profile = seccompProfile();
      const file = join(this.config.dataRoot, profileName(profile));
      if (!existsSync(file)) writeFileSync(file, profile, { mode: 0o644 });
      this.seccompFile = file;
    }
    return ["--security-opt", `seccomp=${this.seccompFile}`];
  }
  private seccompFile: string | undefined;

  /** `docker run` options limiting the writable system layer when supported. */
  systemDiskArgs(systemDiskGib: number | undefined): string[] {
    return systemDiskGib && this.readiness.systemDiskLimit ? ["--storage-opt", `size=${systemDiskGib}G`] : [];
  }

  projectId(scope: ResourceScope): number {
    const row = this.db.prepare("SELECT project_id FROM worker_quota_projects WHERE shadow_id=?").get(scope.shadowId) as { project_id: number } | undefined;
    if (row) return row.project_id;
    const next = (this.db.prepare("SELECT MAX(project_id) AS id FROM worker_quota_projects").get() as { id: number | null }).id;
    const id = Math.max(FIRST_PROJECT_ID, (next ?? 0) + 1);
    this.db.prepare("INSERT INTO worker_quota_projects VALUES (?,?)").run(scope.shadowId, id);
    return id;
  }

  /** Tag the HOME tree with the Shadow's project and set its hard block limit. Takes effect immediately. */
  async apply(scope: ResourceScope, home: string, gib: number): Promise<void> {
    if (!this.readiness.dataDiskQuota) return;
    if (!Number.isInteger(gib) || gib < 1) throw new ExecutionError(422, "invalid_disk_limit");
    await this.quota(`mnt=$(df --output=target "$1" | tail -n 1); xfs_quota -x -c "project -s -p $1 $2" "$mnt" >/dev/null; xfs_quota -x -c "limit -p bhard=$3g $2" "$mnt"`,
      [home, String(this.projectId(scope)), String(gib)]);
  }

  /** Bytes the Shadow HOME uses under its project quota, served from a batched 60s cache. */
  async usage(scope: ResourceScope, home: string): Promise<number | undefined> {
    if (!this.readiness.dataDiskQuota) return undefined;
    const row = this.db.prepare("SELECT project_id FROM worker_quota_projects WHERE shadow_id=?").get(scope.shadowId) as { project_id: number } | undefined;
    if (!row) return undefined;
    const byProjectId = await this.batchUsage(home);
    return byProjectId.get(row.project_id);
  }

  /** Fetch all project quota usages on the filesystem in a single helper call and cache for 60s. */
  private async batchUsage(home: string): Promise<Map<number, number>> {
    const now = Date.now();
    if (this.usageCache && now < this.usageCache.expiresAt) {
      return this.usageCache.byProjectId;
    }
    if (!this.usageInFlight) {
      this.usageInFlight = this.quota(
        `mnt=$(df --output=target "$1" | tail -n 1); xfs_quota -x -c "report -p -N -b" "$mnt"`,
        [home],
      )
        .then(output => {
          const byProjectId = parseQuotaReport(output);
          this.usageCache = { expiresAt: Date.now() + USAGE_CACHE_TTL_MS, byProjectId };
          return byProjectId;
        })
        .finally(() => {
          this.usageInFlight = undefined;
        });
    }
    return this.usageInFlight;
  }

  /** Lift the limit and clear the project tag before the HOME is deleted. */
  async remove(scope: ResourceScope, home: string): Promise<void> {
    const row = this.db.prepare("SELECT project_id FROM worker_quota_projects WHERE shadow_id=?").get(scope.shadowId) as { project_id: number } | undefined;
    if (!row) return;
    if (this.readiness.dataDiskQuota && existsSync(home)) {
      await this.quota(`mnt=$(df --output=target "$1" | tail -n 1); xfs_quota -x -c "limit -p bhard=0 $2" "$mnt"; xfs_quota -x -c "project -C -p $1 $2" "$mnt" >/dev/null`,
        [home, String(row.project_id)]);
    }
    this.db.prepare("DELETE FROM worker_quota_projects WHERE shadow_id=?").run(scope.shadowId);
    this.usageCache = undefined;
  }

  private quota(script: string, args: string[]): Promise<string> {
    return this.docker(DiskQuota.helperArgs(this.config.imageDigest, script, args));
  }
  /** A privileged one-shot container in the host's PID namespace; nsenter runs the script in the host's mount namespace. */
  static helperArgs(image: string, script: string, args: string[]): string[] {
    return ["run", "--rm", "--privileged", "--pid=host", "--network", "none", "--user", "0:0", "--entrypoint", "nsenter", image,
      "-t", "1", "-m", "--", "sh", "-c", `set -e; ${script}`, "luna-quota", ...args];
  }
}

/** `xfs_quota -c "quota -p -N -b <id>"` prints `<device> <used KiB> <soft> <hard> ...`. */
export function parseQuotaUsage(output: string): number | undefined {
  const line = output.split("\n").map(item => item.trim()).find(Boolean);
  const used = line?.split(/\s+/)[1];
  return used && /^\d+$/.test(used) ? Number(used) * 1024 : undefined;
}

/** `xfs_quota -x -c "report -p -N -b"` prints `#<projectId> <used KiB> <soft> <hard> ...` per project. */
export function parseQuotaReport(output: string): Map<number, number> {
  const result = new Map<number, number>();
  for (const raw of output.split("\n")) {
    const match = /^#?(\d+)\s+(\d+)\b/.exec(raw.trim());
    if (match) result.set(Number(match[1]), Number(match[2]) * 1024);
  }
  return result;
}
