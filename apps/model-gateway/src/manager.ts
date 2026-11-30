import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ExecutionError, type SqlDatabase } from "@luna/execution-store";
import { AccountId, Id, ModelGrantRequest, WorkerModelDescriptor, type ModelProviderReference } from "@luna/runner-protocol";
import { ModelAccountStore } from "./accounts";
import { installModelRelease } from "./release";
import { ModelProviderProcess } from "./process";
import { WorkerModelLogins } from "./logins";

type Grant = ModelGrantRequest;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const importSchema = z.object({ ownerId: AccountId, pluginId: Id, providerId: Id, releaseSha256: z.string().regex(/^[a-f0-9]{64}$/),
  requestId: Id, expectedRevision: Id.nullable(), credential: z.unknown() }).strict();
export const MODEL_ROUTE_PREFIX = "/model/v1";

/**
 * Owns provider logins, plugin adapter children and per-Job keys. Key validity depends only on
 * the gateway's own records and expiry, so model calls continue while Service restarts.
 */
export class ModelGatewayManager {
  readonly accounts: ModelAccountStore;
  readonly logins: WorkerModelLogins;
  private processes = new Map<string, ModelProviderProcess>();
  private activeRequests = new Map<string, Set<AbortController>>();
  private reaper?: ReturnType<typeof setInterval>;
  private stopping = false;
  constructor(private readonly db: SqlDatabase, private readonly home: string, private readonly idleMs = 30 * 60_000) {
    this.accounts = new ModelAccountStore(db, home);
    this.logins = new WorkerModelLogins((input, path, body) => this.process(input.ownerId, input.pluginId, input.providerId, input.releaseSha256).call(path, body, AbortSignal.timeout(30000)),
      (input, credential) => this.importAccount({ ownerId: input.ownerId, pluginId: input.pluginId, providerId: input.providerId, releaseSha256: input.releaseSha256, requestId: input.flowId, expectedRevision: input.expectedRevision, credential }));
    db.exec("CREATE TABLE IF NOT EXISTS model_releases(id TEXT PRIMARY KEY,body TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS model_grants(hash TEXT PRIMARY KEY,grant_id TEXT NOT NULL,record TEXT NOT NULL)");
    db.exec("CREATE INDEX IF NOT EXISTS model_grants_grant ON model_grants(grant_id)");
  }
  startReaper(intervalMs = 60_000): void {
    this.reaper = setInterval(() => {
      for (const child of this.processes.values()) void child.reapIfIdle(this.idleMs);
      this.db.prepare("DELETE FROM model_grants WHERE json_extract(record,'$.expiresAt')<=?").run(Date.now());
    }, intervalMs);
    this.reaper.unref?.();
  }
  install(raw: unknown): { installed: true } {
    const { release } = installModelRelease(this.home, raw);
    this.db.prepare("INSERT INTO model_releases VALUES (?,?) ON CONFLICT(id) DO NOTHING")
      .run(this.releaseKey(release.pluginId, release.providerId, release.releaseSha256), JSON.stringify(release));
    return { installed: true };
  }
  private releaseKey(pluginId: string, providerId: string, digest: string): string { return JSON.stringify([pluginId, providerId, digest]); }
  private process(ownerId: string, pluginId: string, providerId: string, digest: string): ModelProviderProcess {
    const key = JSON.stringify([ownerId, pluginId, providerId, digest]);
    const existing = this.processes.get(key);
    if (existing) return existing;
    const row = this.db.prepare("SELECT body FROM model_releases WHERE id=?").get(this.releaseKey(pluginId, providerId, digest)) as { body: string } | undefined;
    if (!row) throw new ExecutionError(409, "model_release_not_installed");
    const { entrypoint } = installModelRelease(this.home, JSON.parse(row.body));
    const child = new ModelProviderProcess(this.home, entrypoint, join(this.home, "owners", encodeURIComponent(ownerId), pluginId));
    this.processes.set(key, child);
    return child;
  }
  async importAccount(raw: unknown) {
    const input = importSchema.parse(raw);
    const repeated = this.accounts.imported(input.requestId, input);
    if (repeated) return repeated;
    if ((this.accounts.current(input.ownerId, input.pluginId, input.providerId)?.credentialRevision ?? null) !== input.expectedRevision) {
      throw new ExecutionError(409, "model_account_conflict");
    }
    const response = await this.process(input.ownerId, input.pluginId, input.providerId, input.releaseSha256)
      .call("/validate", { credential: input.credential }, AbortSignal.timeout(30000));
    if (!response.ok) { await response.body?.cancel(); throw new ExecutionError(422, "model_credential_rejected"); }
    const checked = z.object({ credential: z.unknown(), name: z.string().min(1).max(512), expiresAt: z.number().nullable(), models: z.array(WorkerModelDescriptor).min(1).max(1000) }).parse(await response.json());
    if (checked.expiresAt !== null && checked.expiresAt <= Date.now()) throw new ExecutionError(422, "model_credential_expired");
    return this.accounts.put({ ...input, identity: input, ...checked });
  }
  async refresh(ownerId: string, reference: ModelProviderReference) {
    const credential = this.accounts.credential(ownerId, reference);
    const response = await this.process(ownerId, reference.pluginId, reference.providerId, reference.releaseSha256)
      .call("/models", { credential }, AbortSignal.timeout(30000));
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) this.accounts.unavailable(reference.credentialRevision);
      throw new ExecutionError(response.status === 401 ? 401 : 503, "model_catalog_unavailable");
    }
    const models = z.array(WorkerModelDescriptor).min(1).max(1000).parse(await response.json());
    this.accounts.updateModels(reference.credentialRevision, models);
    return models;
  }
  check(ownerId: string, reference: ModelProviderReference, model: string): void {
    this.accounts.credential(ownerId, reference);
    if (!this.accounts.summary(reference.credentialRevision).models.some(row => row.id === model)) throw new ExecutionError(422, "model_not_available");
  }
  /** Issue or renew a key. The key is derived from the grant identity, so renewal returns the same key. */
  grant(raw: unknown): { apiKey: string; expiresAt: number } {
    const grant: Grant = ModelGrantRequest.parse(raw);
    if (grant.expiresAt <= Date.now()) throw new ExecutionError(401, "model_execution_expired");
    this.check(grant.ownerId, grant.reference, grant.model);
    const { expiresAt: _, ...identity } = grant;
    const key = this.accounts.token(identity);
    const prior = this.db.prepare("SELECT record FROM model_grants WHERE hash=?").get(hash(key)) as { record: string } | undefined;
    if (prior) grant.expiresAt = Math.max(grant.expiresAt, (JSON.parse(prior.record) as Grant).expiresAt);
    this.db.prepare("INSERT INTO model_grants VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET record=excluded.record").run(hash(key), grant.grantId, JSON.stringify(grant));
    return { apiKey: key, expiresAt: grant.expiresAt };
  }
  revoke(grantId: string): { revoked: number } {
    const rows = this.db.prepare("SELECT hash FROM model_grants WHERE grant_id=?").all(grantId) as { hash: string }[];
    for (const row of rows) {
      for (const controller of this.activeRequests.get(row.hash) ?? []) controller.abort();
      this.activeRequests.delete(row.hash);
    }
    this.db.prepare("DELETE FROM model_grants WHERE grant_id=?").run(grantId);
    return { revoked: rows.length };
  }
  /** Live (unexpired) grant IDs, so Service can revoke those of Jobs that ended while it was away. */
  grantIds(): string[] {
    return (this.db.prepare("SELECT DISTINCT grant_id FROM model_grants WHERE json_extract(record,'$.expiresAt')>? ORDER BY grant_id").all(Date.now()) as { grant_id: string }[]).map(row => row.grant_id);
  }
  private authorize(request: Request): { grant: Grant; keyHash: string } {
    const value = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!value) throw new ExecutionError(401, "model_execution_inactive");
    const keyHash = hash(value);
    const row = this.db.prepare("SELECT record FROM model_grants WHERE hash=?").get(keyHash) as { record: string } | undefined;
    if (!row || this.stopping) throw new ExecutionError(401, "model_execution_inactive");
    const grant = JSON.parse(row.record) as Grant;
    if (grant.expiresAt <= Date.now()) throw new ExecutionError(401, "model_execution_expired");
    this.check(grant.ownerId, grant.reference, grant.model);
    return { grant, keyHash };
  }
  private live(keyHash: string): boolean {
    const row = this.db.prepare("SELECT record FROM model_grants WHERE hash=?").get(keyHash) as { record: string } | undefined;
    return !this.stopping && !!row && (JSON.parse(row.record) as Grant).expiresAt > Date.now();
  }
  /** The container-facing model listener: `GET /model/v1/models` and `POST /model/v1/responses`. */
  async fetch(request: Request): Promise<Response> {
    try {
      const { grant, keyHash } = this.authorize(request);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === `${MODEL_ROUTE_PREFIX}/models`) {
        return Response.json({ object: "list", data: [{ id: grant.model, object: "model", owned_by: grant.reference.providerId }] });
      }
      if (request.method !== "POST" || path !== `${MODEL_ROUTE_PREFIX}/responses`) throw new ExecutionError(404, "model_route_not_found");
      const input = await request.json() as Record<string, unknown>;
      if (!input || typeof input !== "object" || Array.isArray(input) || input.model !== grant.model) throw new ExecutionError(403, "model_not_allowed");
      const controller = new AbortController();
      const abort = () => controller.abort(); request.signal.addEventListener("abort", abort, { once: true });
      const running = this.activeRequests.get(keyHash) ?? new Set<AbortController>();
      running.add(controller); this.activeRequests.set(keyHash, running);
      let finished = false;
      const done = () => { if (finished) return; finished = true; running.delete(controller);
        if (!running.size) this.activeRequests.delete(keyHash); request.signal.removeEventListener("abort", abort); };
      try {
        const response = await this.process(grant.ownerId, grant.reference.pluginId, grant.reference.providerId, grant.reference.releaseSha256)
          .call("/respond", { credential: this.accounts.credential(grant.ownerId, grant.reference), input, sessionId: grant.sessionId }, controller.signal);
        if (response.status === 401) this.accounts.unavailable(grant.reference.credentialRevision);
        if (!response.body) { done(); return response; }
        const reader = response.body.getReader();
        const stream = new ReadableStream<Uint8Array>({
          pull: async output => {
            try {
              if (!this.live(keyHash)) { controller.abort(); throw new Error("execution inactive"); }
              const next = await reader.read();
              if (next.done) { done(); output.close(); } else output.enqueue(next.value);
            } catch { done(); controller.abort(); output.error(new Error("model_stream_interrupted")); }
          }, cancel: async () => { done(); controller.abort(); await reader.cancel().catch(() => {}); },
        });
        const headers = new Headers();
        headers.set("content-type", response.headers.get("content-type") ?? "application/json");
        headers.set("cache-control", "no-store");
        const retry = response.headers.get("retry-after");
        if (retry && retry.length <= 128 && (/^\d+$/.test(retry) || Number.isFinite(Date.parse(retry)))) headers.set("retry-after", retry);
        return new Response(stream, { status: response.status, headers });
      } catch (error) { done(); throw error; }
    } catch (error) {
      const status = error instanceof ExecutionError ? error.status : 422;
      const code = error instanceof ExecutionError ? error.code : "model_request_invalid";
      return Response.json({ error: { code, message: code, type: status === 401 ? "authentication_error" : "api_error" } }, { status });
    }
  }
  disable(ownerId: string, pluginId: string): void {
    this.logins.disable(ownerId, pluginId);
    this.accounts.setEnabled(ownerId, pluginId, false);
    for (const row of this.db.prepare("SELECT grant_id,record FROM model_grants").all() as { grant_id: string; record: string }[]) {
      const grant = JSON.parse(row.record) as Grant;
      if (grant.ownerId === ownerId && grant.reference.pluginId === pluginId) this.revoke(row.grant_id);
    }
  }
  async close(): Promise<void> {
    this.stopping = true; if (this.reaper) clearInterval(this.reaper);
    for (const requests of this.activeRequests.values()) for (const controller of requests) controller.abort();
    await Promise.all([...this.processes.values()].map(child => child.close())); this.processes.clear();
  }
}
