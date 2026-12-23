import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { z } from "zod";

import { ExecutionError } from "@luna/execution-store";
import type { ResourceScope } from "@luna/host-runtime/scoped-runner-resources";

export const CLI_SECRETS_CONTAINER_DIR = "/run/secrets/luna-cli";
const RELATIVE_SECRET_PATH = /^[a-z0-9][a-z0-9/_-]*\.[a-z0-9]+$/;

export const CliSecretsSyncPayload = z
  .object({
    files: z
      .array(
        z
          .object({
            relativePath: z.string().min(1).max(256),
            content: z.string().max(128 * 1024),
          })
          .strict(),
      )
      .max(64),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export type CliSecretsSyncInput = z.infer<typeof CliSecretsSyncPayload>;

/**
 * Manages per-Shadow read-only memory-backed secret directories on the Worker host.
 * On Linux Workers, files live under /dev/shm (tmpfs, never persisted to disk).
 * On macOS Docker Desktop, falls back to a volatile runtime directory under dataRoot.
 */
export class WorkerCliSecrets {
  readonly baseDir: string;

  constructor(
    dataRoot: string,
    workerId: string,
    private readonly runnerUid: number,
    private readonly runnerGid: number,
    overrideBaseDir?: string,
  ) {
    if (overrideBaseDir) {
      this.baseDir = overrideBaseDir;
    } else if (process.platform === "linux" && existsSync("/dev/shm")) {
      const workerKey = createHash("sha256").update(workerId).digest("hex").slice(0, 16);
      this.baseDir = join("/dev/shm", "luna-cli-secrets", workerKey);
    } else {
      this.baseDir = join(dataRoot, "runtime-cli-secrets");
    }
  }

  private safeSegment(value: string): string {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(value) || value === "." || value === "..") {
      throw new ExecutionError(400, "invalid_shadow_scope");
    }
    return value;
  }

  shadowDir(scope: ResourceScope): string {
    return join(this.baseDir, this.safeSegment(scope.agentId), this.safeSegment(scope.shadowId));
  }

  ensureDir(scope: ResourceScope): string {
    const dir = this.shadowDir(scope);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.tryOwner(dir, 0o700);
    return dir;
  }

  sync(scope: ResourceScope, raw: unknown): void {
    const input = CliSecretsSyncPayload.parse(raw);
    const root = this.ensureDir(scope);
    const realRoot = realpathSync(root);
    const keep = new Set<string>();

    for (const file of input.files) {
      if (!RELATIVE_SECRET_PATH.test(file.relativePath) || file.relativePath.includes("..")) {
        throw new ExecutionError(422, "invalid_cli_secret_path");
      }
      const target = join(realRoot, file.relativePath);
      const parent = dirname(target);
      if (parent !== realRoot) {
        this.ensureSubdir(realRoot, parent);
      }
      const existing = lstatSync(target, { throwIfNoEntry: false });
      if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
        throw new ExecutionError(409, "cli_secret_target_invalid");
      }
      const tmp = join(parent, `.tmp-${randomUUID()}`);
      try {
        writeFileSync(tmp, file.content, { mode: 0o600 });
        this.tryOwner(tmp, 0o600);
        renameSync(tmp, target);
      } finally {
        rmSync(tmp, { force: true });
      }
      keep.add(target);
    }

    this.pruneStale(realRoot, realRoot, keep);
  }

  /** Clear all files inside the Shadow secret dir while keeping the bind-mounted directory alive. */
  clear(scope: ResourceScope): void {
    const dir = this.shadowDir(scope);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      rmSync(join(dir, entry), { recursive: true, force: true });
    }
  }

  /** Remove the Shadow secret directory completely when the Shadow is purged. */
  purge(scope: ResourceScope): void {
    rmSync(this.shadowDir(scope), { recursive: true, force: true });
  }

  private ensureSubdir(realRoot: string, targetDir: string): void {
    if (!targetDir.startsWith(realRoot + sep)) {
      throw new ExecutionError(422, "invalid_cli_secret_path");
    }
    let current = realRoot;
    for (const part of targetDir.slice(realRoot.length + 1).split(sep)) {
      current = join(current, part);
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (info && (!info.isDirectory() || info.isSymbolicLink())) {
        throw new ExecutionError(409, "cli_secret_target_invalid");
      }
      if (!info) {
        mkdirSync(current, { mode: 0o700 });
        this.tryOwner(current, 0o700);
      }
    }
  }

  private pruneStale(realRoot: string, currentDir: string, keep: Set<string>): void {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        this.pruneStale(realRoot, fullPath, keep);
        if (readdirSync(fullPath).length === 0) {
          rmSync(fullPath, { recursive: true, force: true });
        }
      } else if (!keep.has(fullPath)) {
        rmSync(fullPath, { force: true });
      }
    }
  }

  private tryOwner(path: string, mode: number): void {
    try {
      chmodSync(path, mode);
    } catch {
      // Ignore chmod errors on restricted filesystems.
    }
    try {
      chownSync(path, this.runnerUid, this.runnerGid);
    } catch {
      // Worker may run unprivileged as the runner UID itself.
    }
  }
}
