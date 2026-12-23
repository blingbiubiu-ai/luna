import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

import { config } from "@/shared";

const CHILD_BOOTSTRAP = `
import { pathToFileURL } from "node:url";

const chunks = [];
for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const mod = await import(pathToFileURL(req.entrypoint).href);
const factory = mod.createCliCredentialAdapter ?? mod.default;
const adapter = typeof factory === "function" ? factory({ providerId: req.providerId, config: req.config ?? {}, secrets: req.secrets ?? {} }) : factory;
if (!adapter || typeof adapter !== "object") throw new Error("Invalid CLI credential adapter module");
const fn = adapter[req.method];
if (typeof fn !== "function") throw new Error("Adapter method not supported: " + req.method);
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(new Error("adapter_timeout")), req.timeoutMs ?? 60000);
try {
  const input = { ...(req.input ?? {}), config: req.config ?? {}, secrets: req.secrets ?? {}, signal: controller.signal };
  const result = await fn.call(adapter, input);
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
}
`;

export function agentAdapterKey(agentId: string): string {
  return createHash("sha256").update(agentId).digest("hex").slice(0, 24);
}

export function resolveAgentAdapterHome(agentId: string, pluginId: string, providerId: string, baseHome = config.paths.home): string {
  const safeAgent = agentAdapterKey(agentId);
  return join(baseHome, "cli-credentials", "agents", safeAgent, pluginId, providerId);
}

export function wipeAgentAdapterHome(agentId: string, pluginId: string, providerId: string, baseHome = config.paths.home): void {
  const dir = resolveAgentAdapterHome(agentId, pluginId, providerId, baseHome);
  rmSync(dir, { recursive: true, force: true });
}

export interface InvokeCliCredentialAdapterInput {
  readonly agentId: string;
  readonly pluginId: string;
  readonly providerId: string;
  readonly entrypoint: string;
  readonly method: "beginAuth" | "completeCallback" | "pollAuth" | "refresh" | "resolveShadowMaterial" | "revoke";
  readonly input: Record<string, unknown>;
  readonly config?: unknown;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly allowedEnvKeys?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly baseHome?: string | undefined;
}

export async function invokeCliCredentialAdapter<T>(params: InvokeCliCredentialAdapterInput): Promise<T> {
  const agentHome = resolveAgentAdapterHome(params.agentId, params.pluginId, params.providerId, params.baseHome);
  mkdirSync(agentHome, { recursive: true, mode: 0o700 });
  const entrypoint = resolve(params.entrypoint);
  const timeoutMs = params.timeoutMs ?? 60_000;

  const realHome = process.env.HOME;
  const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const extraPaths = [
    ...(realHome ? [join(realHome, ".local", "bin")] : []),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/pkg/env/global/bin",
    "/usr/bin",
    "/bin",
  ];
  const mergedPath = [...new Set([...basePath.split(":").filter(Boolean), ...extraPaths])].join(":");

  const forwardedEnv: Record<string, string> = {};
  for (const key of params.allowedEnvKeys ?? []) {
    const val = process.env[key];
    if (val !== undefined) forwardedEnv[key] = val;
  }

  return new Promise<T>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ["-e", CHILD_BOOTSTRAP], {
      cwd: agentHome,
      env: {
        ...forwardedEnv,
        // Keep LUNA_CLI_CREDENTIAL_OWNER_KEY for plugin adapter profile isolation (now scoped per Agent).
        LUNA_CLI_CREDENTIAL_OWNER_KEY: agentAdapterKey(params.agentId),
        PATH: mergedPath,
        HOME: agentHome,
        XDG_CONFIG_HOME: join(agentHome, ".config"),
        XDG_CACHE_HOME: join(agentHome, ".cache"),
        XDG_DATA_HOME: join(agentHome, ".local", "share"),
        ...(process.env.HTTP_PROXY ? { HTTP_PROXY: process.env.HTTP_PROXY } : {}),
        ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
        ...(process.env.NO_PROXY ? { NO_PROXY: process.env.NO_PROXY } : {}),
        ...(process.env.http_proxy ? { http_proxy: process.env.http_proxy } : {}),
        ...(process.env.https_proxy ? { https_proxy: process.env.https_proxy } : {}),
        ...(process.env.no_proxy ? { no_proxy: process.env.no_proxy } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finish = (err?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(value as T);
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(new Error("cli_credential_adapter_aborted"));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("cli_credential_adapter_timeout"));
    }, timeoutMs + 2_000);
    params.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (!stdout) {
        finish(new Error(stderr || `cli_credential_adapter_exited_${code ?? "unknown"}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as { ok: boolean; result?: T; error?: string };
        if (!parsed.ok) {
          finish(new Error(parsed.error || stderr || "cli_credential_adapter_failed"));
          return;
        }
        finish(undefined, parsed.result);
      } catch {
        finish(new Error(stderr || stdout.slice(0, 400)));
      }
    });

    const payload = JSON.stringify({
      entrypoint,
      providerId: params.providerId,
      method: params.method,
      input: params.input,
      config: params.config ?? {},
      secrets: params.secrets ?? {},
      timeoutMs,
    });
    child.stdin.write(payload);
    child.stdin.end();
  });
}
