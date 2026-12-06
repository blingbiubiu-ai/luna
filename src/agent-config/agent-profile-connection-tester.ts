import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentExecutionSnapshot } from "./active-agent-config-service";
import type { ExecutionDriver } from "./types";

const EXPECTED_REPLY = "LUNA_AGENT_PROFILE_OK";
const CONNECTION_TEST_RUNNER_ROOT = "/luna-runner/agent-profile-test";
const CONNECTION_TEST_RUNTIME_MOUNT = "/opt/luna-runtime/current";
const CONNECTION_TEST_SEED_MOUNT = "/opt/luna-test-seed";
const DEFAULT_CONNECTION_TEST_IMAGE = "luna-runner:latest";
const FALLBACK_CONNECTION_TEST_IMAGES = ["luna-runner-developer:latest", "luna-runner-android:latest"] as const;

export interface AgentConnectionTestRequest {
  readonly image: string;
  readonly runnerType: string;
  readonly model: string;
  readonly executionDriver?: ExecutionDriver;
  readonly prompt: string;
  readonly env: Readonly<Record<string, string>>;
  readonly configFiles?: Readonly<Record<string, string>>;
  readonly timeoutMs: 60_000;
}

export interface AgentConnectionTestExecutor {
  execute(request: AgentConnectionTestRequest): Promise<{
    readonly success: boolean;
    readonly output: string;
  }>;
}

export class AgentProfileConnectionTester {
  private readonly executor: AgentConnectionTestExecutor;

  constructor(executor: AgentConnectionTestExecutor = new DockerConnectionTestExecutor()) {
    this.executor = executor;
  }

  async testSnapshot(
    snapshot: Omit<AgentExecutionSnapshot, "executionDriver" | "agentId" | "activationSequence"> & { readonly executionDriver?: ExecutionDriver },
  ): Promise<{
    readonly success: boolean;
    readonly message: string;
  }> {
    const result = await this.executor.execute({
      image: process.env.LUNA_CONNECTION_TEST_IMAGE?.trim() || DEFAULT_CONNECTION_TEST_IMAGE,
      runnerType: snapshot.agentType,
      model: snapshot.model,
      ...(snapshot.executionDriver === "pty" ? { executionDriver: "pty" } : {}),
      prompt: `Reply with exactly ${EXPECTED_REPLY} and nothing else.`,
      env: snapshot.env,
      ...(snapshot.configFiles && Object.keys(snapshot.configFiles).length > 0 ? { configFiles: snapshot.configFiles } : {}),
      timeoutMs: 60_000,
    });
    if (result.success && result.output.includes(EXPECTED_REPLY)) {
      return { success: true, message: "Connection succeeded" };
    }
    return {
      success: false,
      message: scrub(
        extractFailureMessage(result.output) || "Agent connection test did not return the expected reply",
        Object.values(snapshot.env),
      ),
    };
  }
}

class DockerConnectionTestExecutor implements AgentConnectionTestExecutor {
  async execute(request: AgentConnectionTestRequest): Promise<{
    readonly success: boolean;
    readonly output: string;
  }> {
    const name = `luna-agent-test-${crypto.randomUUID()}`;
    const [image, runtimeDistDir] = await Promise.all([
      resolveDockerConnectionTestImage(request.image),
      resolveConnectionTestRuntimeDir(),
    ]);
    const seedDir = request.configFiles && Object.keys(request.configFiles).length > 0
      ? materializeConnectionTestHome(request.configFiles)
      : undefined;
    try {
      const proc = Bun.spawn(buildConnectionTestDockerArgs(name, { ...request, image }, runtimeDistDir, seedDir), {
        stdin: new TextEncoder().encode(JSON.stringify({
          prompt: request.prompt,
          runnerType: request.runnerType,
          ...(request.executionDriver && request.executionDriver !== "stdio" ? { executionDriver: request.executionDriver } : {}),
          model: request.model,
          env: request.env,
        })),
        stdout: "pipe",
        stderr: "pipe",
      });
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, request.timeoutMs);
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]).finally(() => clearTimeout(timeout));
      const output = `${stdout}\n${stderr}`.trim().slice(-4000);
      return {
        success: !timedOut && exitCode === 0 && output.includes(EXPECTED_REPLY),
        output: timedOut ? "Agent connection test timed out" : output,
      };
    } finally {
      if (seedDir) {
        try { rmSync(seedDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      }
    }
  }
}

export function buildConnectionTestDockerArgs(
  name: string,
  request: AgentConnectionTestRequest,
  runtimeDistDir: string | undefined = undefined,
  seedDir: string | undefined = undefined,
): string[] {
  const mountArgs = runtimeDistDir
    ? ["--mount", `type=bind,src=${runtimeDistDir},dst=${CONNECTION_TEST_RUNTIME_MOUNT},readonly`]
    : [];
  const seedMountArgs = seedDir
    ? ["--mount", `type=bind,src=${seedDir},dst=${CONNECTION_TEST_SEED_MOUNT},readonly`]
    : [];
  const entryScript = runtimeDistDir
    ? `${CONNECTION_TEST_RUNTIME_MOUNT}/job-main.js`
    : "/app/agent-runner/dist/job-main.js";
  const entrypointArgs = seedDir
    ? ["--entrypoint", "sh", request.image, "-c", `cp -r ${CONNECTION_TEST_SEED_MOUNT}/. "$HOME"/ && exec bun "$1"`, "--", entryScript]
    : ["--entrypoint", "bun", request.image, entryScript];
  return [
      "docker",
      "run",
      "-i",
      "--rm",
      "--name",
      name,
      "--network",
      "bridge",
      "--add-host",
      "host.docker.internal:host-gateway",
      "--memory",
      "1g",
      "--cpus",
      "1",
      "--pids-limit",
      "128",
      "--tmpfs",
      `${CONNECTION_TEST_RUNNER_ROOT}:rw,size=256m,uid=1000,gid=1000`,
      ...mountArgs,
      ...seedMountArgs,
      "-e",
      `HOME=${CONNECTION_TEST_RUNNER_ROOT}`,
      "-e",
      `LUNA_RUNNER_HOME=${CONNECTION_TEST_RUNNER_ROOT}`,
      "-w",
      CONNECTION_TEST_RUNNER_ROOT,
      ...entrypointArgs,
    ];
}

/** Creates an ephemeral read-only seed directory populated with the profile's optional config files. */
export function materializeConnectionTestHome(configFiles: Readonly<Record<string, string>>, baseDir?: string): string {
  const lunaHome = process.env.LUNA_HOME ?? join(process.env.HOME ?? homedir(), ".luna");
  const root = baseDir ?? join(lunaHome, "runtime", "connection-test-homes");
  mkdirSync(root, { recursive: true, mode: 0o755 });
  const dir = join(root, crypto.randomUUID());
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  for (const [relPath, content] of Object.entries(configFiles)) {
    const target = resolve(dir, relPath);
    if (!target.startsWith(`${resolve(dir)}/`)) {
      throw new Error(`Invalid config file path: ${relPath}`);
    }
    const parent = dirname(target);
    mkdirSync(parent, { recursive: true, mode: 0o755 });
    chmodSync(parent, 0o755);
    writeFileSync(target, content, { mode: 0o644 });
    chmodSync(target, 0o644);
  }
  return realpathSync(dir);
}

/**
 * Writes the Service-bundled `job-main.js` to a content-addressed host directory so connection-test
 * containers always run the current Executor regardless of how Service releases are staged.
 */
export function materializeConnectionTestRuntime(jobMainSource: string, baseDir?: string): string {
  const lunaHome = process.env.LUNA_HOME ?? join(process.env.HOME ?? homedir(), ".luna");
  const root = baseDir ?? join(lunaHome, "runtime", "connection-test");
  const digest = createHash("sha256").update(jobMainSource).digest("hex").slice(0, 16);
  const dir = join(root, digest);
  const target = join(dir, "job-main.js");
  if (existsSync(target)) return realpathSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  const temp = join(dir, `.job-main.js.${crypto.randomUUID()}`);
  writeFileSync(temp, jobMainSource, { mode: 0o644 });
  chmodSync(temp, 0o644);
  renameSync(temp, target);
  return realpathSync(dir);
}

async function resolveConnectionTestRuntimeDir(): Promise<string | undefined> {
  try {
    const { connectionTestJobMain } = await import("./connection-test-runtime-bundle");
    if (connectionTestJobMain) return materializeConnectionTestRuntime(connectionTestJobMain);
  } catch { /* Running from source before Executor is built; fall back to local dist search. */ }
  return resolveLocalExecutorDistDir();
}

async function hasLocalDockerImage(image: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(["docker", "image", "inspect", image], { stdout: "ignore", stderr: "ignore" });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

async function resolveDockerConnectionTestImage(preferred: string): Promise<string> {
  if (preferred !== DEFAULT_CONNECTION_TEST_IMAGE) return preferred;
  if (await hasLocalDockerImage(preferred)) return preferred;
  for (const fallback of FALLBACK_CONNECTION_TEST_IMAGES) {
    if (await hasLocalDockerImage(fallback)) return fallback;
  }
  return preferred;
}

function resolveLocalExecutorDistDir(): string | undefined {
  const workerHome = process.env.LUNA_WORKER_HOME ?? join(process.env.HOME ?? homedir(), ".luna-worker");
  const candidates = [
    resolve(import.meta.dir, "..", "..", "apps", "executor", "dist"),
    resolve(dirname(process.execPath), "..", "apps", "executor", "dist"),
    resolve(process.cwd(), "apps", "executor", "dist"),
    join(workerHome, "runner-runtime", "current"),
  ];
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      if (existsSync(join(resolved, "job-main.js"))) return resolved;
    } catch { /* try next candidate */ }
  }
  return undefined;
}

function extractFailureMessage(output: string): string {
  const envelopePattern = /---LUNA_OUTPUT_START---\s*([\s\S]*?)\s*---LUNA_OUTPUT_END---/g;
  let lastError: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = envelopePattern.exec(output)) !== null) {
    try {
      const parsed = JSON.parse(match[1] ?? "") as Record<string, unknown>;
      if (parsed.status === "error" && typeof parsed.error === "string" && parsed.error.trim()) {
        lastError = parsed.error.trim();
      }
    } catch { /* ignore non-JSON frames */ }
  }
  return lastError ?? output;
}

function scrub(message: string, values: readonly string[]): string {
  let result = message;
  for (const value of values) {
    if (value.length > 0) result = result.split(value).join("[REDACTED]");
  }
  return result.slice(-2000);
}
