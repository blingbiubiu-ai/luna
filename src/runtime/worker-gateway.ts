import {validateScopedResources} from "@luna/host-runtime/scoped-runner-resources";
import type {ResourceScope,ScopedResourceBundle} from "@luna/host-runtime/scoped-runner-resources";
import {ExecutionScope} from "@luna/runner-protocol";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { ExecutionError, transaction, type SqlDatabase } from "@luna/execution-store";
import { ReverseChannel } from "@luna/execution-transport";
import { z } from "zod";
import { CONTAINER_STREAM_TOKEN_HEADER, ContainerStreamEnd, Id, type ContainerStreamOpen } from "@luna/runner-protocol";
import type { RuntimeScheduler } from "./scheduler";
import type { PlacementResolver, WorkerBindTarget } from "./placement-resolver";
import { getWorkerReleaseManifest, readWorkerBundle, renderWorkerInstallScript } from "./worker-release";
export type WorkerResourceSource=(scope:ResourceScope,digest:string)=>ScopedResourceBundle|undefined;
/** A binding code pairs a Worker with one account or the platform manager. */
export type WorkerBindingTarget = WorkerBindTarget;
export const PLATFORM_MANAGER = "platform";
export interface WorkerSocketData { workerId: string; gateway: WorkerGateway; channel?: ReverseChannel; }
export interface ContainerStreamHandlers { data(bytes: Uint8Array): void; close(reason: string): void; }
export interface ContainerStreamHandle { write(bytes: Uint8Array): void; resize(cols: number, rows: number): void; close(): void; }
export type ContainerStreamRequest = Omit<ContainerStreamOpen, "type" | "streamId" | "token">;
export interface WorkerStreamSocketData { kind: "worker-stream"; streamId: string; gateway: WorkerGateway }
export const CONTAINER_STREAMS_CAPABILITY = "container-streams-v1";
/** Workers that write Dashboard uploads into a Shadow's HOME. */
export const HOME_UPLOAD_CAPABILITY = "home-upload-v1";
/** Workers that support remote one-click image and binary upgrades. */
export const WORKER_UPGRADE_CAPABILITY = "worker-upgrade-v1";
export interface WorkerUpgradeRequest {
  upgradeWorker?: boolean | undefined;
  upgradeImage?: boolean | undefined;
  imageRef?: string | undefined;
}
const MAX_STREAMS_PER_WORKER = 32;
const STREAM_ATTACH_TIMEOUT_MS = 15000;
const MAX_PENDING_STREAM_BYTES = 1024 * 1024;
const AUTO_UPGRADE_COOLDOWN_MS = 5 * 60_000;
const AUTO_UPGRADE_MAX_ATTEMPTS = 2;
interface AutoUpgradeRecord {
  targetVersion: string;
  attempts: number;
  lastAttemptAt: number;
  inFlight: boolean;
}
export interface WorkerGatewayOptions {
  readonly releaseManifest?: () => ReturnType<typeof getWorkerReleaseManifest>;
  readonly autoUpgradeCooldownMs?: number;
}
interface StreamState {
  workerId: string; tokenHash: string; handlers: ContainerStreamHandlers; timer: ReturnType<typeof setTimeout>;
  queue: Uint8Array[]; queuedBytes: number; size?: { cols: number; rows: number }; socket?: ServerWebSocket<WorkerStreamSocketData>; endReason?: string;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const upgradeStatusSchema = z.object({
  state: z.enum(["idle", "pulling_image", "downloading_worker", "restarting", "succeeded", "failed"]),
  targetVersion: z.string().max(64).optional(),
  targetImage: z.string().max(512).optional(),
  message: z.string().max(512).optional(),
  updatedAt: z.number().int().nonnegative(),
});
const healthSchema = z.object({
  capabilities: z.array(z.string().max(128)).max(32).optional(),
  workerId: Id,
  imageDigest: z.string(),
  imageRepoDigest: z.string().max(128).optional(),
  imageRef: z.string().max(512).optional(),
  imageVariant: z.string().max(64).optional(),
  workerVersion: z.string().max(64).optional(),
  managedBinary: z.boolean().optional(),
  upgrade: upgradeStatusSchema.optional(),
  capacity: z.number().int().positive().max(256),
  occupied: z.number().int().nonnegative(),
  ready: z.boolean(),
  revision: z.string().optional(),
  desiredRevision: z.string().optional(),
  error: z.string().max(512).optional(),
  projects: z.array(Id).max(256),
  isolation: z.object({ dataDiskQuota: z.boolean(), systemDiskLimit: z.boolean(), networkIsolation: z.boolean(),
    reasons: z.array(z.string().max(512)).max(16) }).optional(),
});
/** The public Service listener authenticates Worker traffic independently of dashboard sessions. */
export class WorkerGateway {
  private sockets = new Map<string, ServerWebSocket<WorkerSocketData>>();
  private streams = new Map<string, StreamState>();
  private autoUpgrades = new Map<string, AutoUpgradeRecord>();
  private readonly releaseManifest: () => ReturnType<typeof getWorkerReleaseManifest>;
  private readonly autoUpgradeCooldownMs: number;
  constructor(
    private db: SqlDatabase,
    readonly scheduler: RuntimeScheduler,
    private readonly resourceSource?: WorkerResourceSource,
    private readonly resolver?: Pick<PlacementResolver, "onBound">,
    options?: WorkerGatewayOptions,
  ) {
    this.releaseManifest = options?.releaseManifest ?? getWorkerReleaseManifest;
    this.autoUpgradeCooldownMs = options?.autoUpgradeCooldownMs ?? AUTO_UPGRADE_COOLDOWN_MS;
    db.exec("CREATE TABLE IF NOT EXISTS worker_bind_codes(hash TEXT PRIMARY KEY,expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS worker_bindings(worker_id TEXT PRIMARY KEY,token_hash TEXT UNIQUE NOT NULL,revoked INTEGER NOT NULL DEFAULT 0)");
    // Binding codes expire after ten minutes; the former per-Agent target table is discarded.
    db.exec(`DROP TABLE IF EXISTS worker_bind_targets;
      CREATE TABLE IF NOT EXISTS worker_bind_accounts (
      hash TEXT PRIMARY KEY REFERENCES worker_bind_codes(hash) ON DELETE CASCADE,
      account_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'account');
      CREATE TABLE IF NOT EXISTS worker_owners (
        worker_id TEXT PRIMARY KEY REFERENCES worker_bindings(worker_id), owner_user_id TEXT NOT NULL)`);
    const bindCols = db.prepare("PRAGMA table_info(worker_bind_accounts)").all() as { name: string }[];
    if (!bindCols.some(col => col.name === "mode")) {
      db.exec("ALTER TABLE worker_bind_accounts ADD COLUMN mode TEXT NOT NULL DEFAULT 'account'");
    }
    if (!bindCols.some(col => col.name === "team_id")) {
      db.exec("ALTER TABLE worker_bind_accounts ADD COLUMN team_id TEXT");
    }
    // One-shot migration from legacy hosted pool naming to unified manager naming.
    db.exec(`UPDATE worker_owners SET owner_user_id = 'platform' WHERE owner_user_id = 'platform:hosted';
      UPDATE worker_bind_accounts SET mode = 'platform' WHERE mode = 'hosted';`);
  }
  createCode(target: WorkerBindingTarget): { code: string; expiresAt: number } {
    const code = randomBytes(32).toString("base64url"); const expiresAt = Date.now() + 10 * 60000;
    const hash = digest(code);
    transaction(this.db, () => {
      this.db.prepare("DELETE FROM worker_bind_codes WHERE expires<=?").run(Date.now());
      this.db.prepare("INSERT INTO worker_bind_codes VALUES (?,?)").run(hash, expiresAt);
      this.db.prepare("INSERT INTO worker_bind_accounts (hash, account_id, mode, team_id) VALUES (?,?,?,?)")
        .run(hash, target.accountId, target.manager, target.manager === "team" ? target.teamId ?? null : null);
    });
    return { code, expiresAt };
  }
  isLocal(workerId: string): boolean {
    return workerId === this.scheduler.config.homeWorkerId;
  }
  isPlatformManaged(workerId: string): boolean {
    return this.owner(workerId) === PLATFORM_MANAGER;
  }
  platformManagedWorkerIds(): string[] {
    return (this.db.prepare(
      "SELECT o.worker_id FROM worker_owners o JOIN worker_bindings b ON b.worker_id = o.worker_id WHERE o.owner_user_id = ? AND b.revoked = 0",
    ).all(PLATFORM_MANAGER) as { worker_id: string }[]).map(row => row.worker_id);
  }
  owner(workerId: string): string | undefined {
    return (this.db.prepare("SELECT owner_user_id FROM worker_owners WHERE worker_id=?").get(workerId) as
      { owner_user_id: string } | undefined)?.owner_user_id;
  }
  registerLocal(input: { workerId: string; controlToken: string; port: number; executorPortStart: number; executorPortEnd: number }): void {
    const prior = this.db.prepare("SELECT revoked FROM worker_bindings WHERE worker_id=?").get(input.workerId) as { revoked: number } | undefined;
    if (prior) return;
    this.register(input.workerId, input.controlToken, input);
  }
  private register(workerId: string, token: string, ports: { executorPortStart?: number; executorPortEnd?: number } = {}) {
    this.scheduler.workers.register({ reverse: true, workerId, controlToken: token, endpoint: "http://127.0.0.1:1", executorHost: "127.0.0.1", executorPortStart: ports.executorPortStart ?? 41000, executorPortEnd: ports.executorPortEnd ?? 41100 });
    this.db.prepare("INSERT INTO worker_bindings VALUES (?,?,0)").run(workerId, digest(token));
  }
  authenticate(request: Request): string {
    const value = request.headers.get("authorization") ?? "";
    const token = value.startsWith("Bearer ") ? value.slice(7) : "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ExecutionError(401, "invalid_worker_credentials");
    const row = this.db.prepare("SELECT worker_id FROM worker_bindings WHERE token_hash=? AND revoked=0").get(digest(token)) as { worker_id: string } | undefined;
    if (!row) throw new ExecutionError(401, "invalid_worker_credentials");
    return row.worker_id;
  }
  async http(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === "/api/worker/install.sh" && request.method === "GET") {
        return new Response(renderWorkerInstallScript(), {
          headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (path === "/api/worker/release/manifest.json" && request.method === "GET") {
        return Response.json(getWorkerReleaseManifest(), { headers: { "cache-control": "no-store" } });
      }
      if (path === "/api/worker/release/luna-worker.js" && request.method === "GET") {
        const bundle = readWorkerBundle();
        if (!bundle) throw new ExecutionError(404, "worker_bundle_unavailable");
        return new Response(new Uint8Array(bundle.content), {
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "x-luna-worker-sha256": bundle.sha256,
            "x-luna-worker-version": bundle.version,
            "cache-control": "no-store",
          },
        });
      }
      if (path === "/api/worker/bind" && request.method === "POST") {
        const text = await request.text(); if (text.length > 4096) throw new ExecutionError(413, "request_too_large");
        const input = z.object({ code: z.string().length(43) }).strict().parse(JSON.parse(text));
        const existingWorkerId = request.headers.has("authorization") ? this.authenticate(request) : undefined;
        const result = transaction(this.db, () => {
          const hash = digest(input.code);
          const rawTarget = this.db.prepare("SELECT account_id AS accountId, mode, team_id AS teamId FROM worker_bind_accounts WHERE hash=?")
            .get(hash) as { accountId: string; mode?: string; teamId?: string | null } | undefined;
          const row = this.db.prepare("DELETE FROM worker_bind_codes WHERE hash=? AND expires>? RETURNING hash").get(hash, Date.now());
          if (!row || !rawTarget) throw new ExecutionError(401, "binding_code_invalid_or_expired");
          const target: WorkerBindingTarget = rawTarget.mode === "team" && rawTarget.teamId
            ? { accountId: rawTarget.accountId, manager: "team", teamId: rawTarget.teamId }
            : { accountId: rawTarget.accountId, manager: rawTarget.mode === "platform" ? "platform" : "account" };
          // Runtime records who manages each Worker: the platform, a team (`team:<id>`), or an account.
          const ownerName = target.manager === "platform" ? PLATFORM_MANAGER : target.manager === "team" ? `team:${target.teamId}` : target.accountId;
          if (!this.resolver) throw new ExecutionError(503, "worker_assignment_unavailable");
          if (existingWorkerId) {
            const owner = this.owner(existingWorkerId);
            // The shared local Worker is authorized by Service's assignment policy;
            // its first binding owner does not exclude other platform administrators.
            const allowedPlatformRebind = target.manager === "platform" && (owner === PLATFORM_MANAGER || owner === target.accountId);
            // A team Worker stays with its team; an account may hand its own Worker to a team.
            const allowedTeamRebind = target.manager === "team" && (owner === ownerName || owner === target.accountId);
            if (target.manager === "team" && !allowedTeamRebind) throw new ExecutionError(403, "worker_access_denied");
            if (!allowedPlatformRebind && !allowedTeamRebind && owner !== target.accountId && !this.isLocal(existingWorkerId))
              throw new ExecutionError(403, "worker_access_denied");
            if (owner === undefined) {
              this.db.prepare("INSERT INTO worker_owners VALUES (?,?)").run(existingWorkerId, ownerName);
            } else if ((target.manager === "platform" || target.manager === "team") && owner !== ownerName && !this.isLocal(existingWorkerId)) {
              this.db.prepare("UPDATE worker_owners SET owner_user_id=? WHERE worker_id=?").run(ownerName, existingWorkerId);
            }
            this.resolver.onBound(target, existingWorkerId);
            return { workerId: existingWorkerId };
          }
          const workerId = randomUUID(); const token = randomBytes(32).toString("base64url"); this.register(workerId, token);
          this.db.prepare("INSERT INTO worker_owners VALUES (?,?)").run(workerId, ownerName);
          this.resolver.onBound(target, workerId);
          return { workerId, token, runtimeId: this.scheduler.config.runtimeId, projectId: this.scheduler.config.sharedProject?.projectId ?? "shared" };
        });
        return Response.json(result, { headers: { "cache-control": "no-store" } });
      }
      const workerId=this.authenticate(request);
      const revision=/^\/api\/worker\/resources\/([a-f0-9]{64})$/.exec(path)?.[1];
      if(revision && request.method==="GET"){
        const params=new URL(request.url).searchParams;
        if([...params.keys()].length!==new Set(params.keys()).size)throw new ExecutionError(422,"invalid_resource_request");
        const scope=ExecutionScope.parse({...Object.fromEntries(params),placementGeneration:Number(params.get("placementGeneration"))});
        if(!this.resourceSource || !this.scheduler.resolver)throw new ExecutionError(409,"resource_source_unconfigured");
        this.scheduler.placements.require(scope,workerId,scope.placementGeneration);
        if(!this.scheduler.resolver.allowedWorkers(scope, {includePaused: true}).includes(workerId))throw new ExecutionError(403,"agent_worker_access_denied");
        const bundle=this.resourceSource(scope,revision);
        if(!bundle)throw new ExecutionError(404,"resource_snapshot_not_found");
        if(bundle.selection.digest!==revision)throw new ExecutionError(409,"resource_revision_mismatch");
        const verified=validateScopedResources(bundle,scope,bundle.selection);
        return Response.json(verified,{headers:{"cache-control":"no-store"}});
      }
      return Response.json({ code: "route_not_found" }, { status: 404 });
    } catch (error) { return Response.json({ code: error instanceof ExecutionError ? error.code : "invalid_worker_request" }, { status: error instanceof ExecutionError ? error.status : 422 }); }
  }
  open(ws: ServerWebSocket<WorkerSocketData>): void {
    const id = ws.data.workerId;
    this.sockets.get(id)?.close(4001, "replaced");
    const channel = new ReverseChannel(value => { if (ws.send(value) === 0) throw new Error("Worker disconnected"); });
    ws.data.channel = channel; this.sockets.set(id, ws); this.scheduler.workers.attach(id, channel);
    ws.send(JSON.stringify({ type: "desired", protocolVersion: 2 }));
  }
  message(ws: ServerWebSocket<WorkerSocketData>, raw: string | Buffer): void {
    if (this.sockets.get(ws.data.workerId) !== ws) return;
    try {
      const value = JSON.parse(String(raw));
      if (value.type === "response") { const response = z.object({ id: z.string(), status: z.number().int().min(100).max(599), body: z.unknown().optional() }).parse(value); ws.data.channel?.receive(response); return; }
      if (value.type === "heartbeat") {
        const health = healthSchema.parse(value.health); if (health.workerId !== ws.data.workerId) throw new Error("Identity mismatch");
        this.scheduler.workers.heartbeat(ws.data.workerId, health);
        ws.send(JSON.stringify({ type: "desired", protocolVersion: 2 }));
        this.maybeAutoUpgradeWorker(ws.data.workerId, health);
        return;
      }
      if (value.type === "events") {
        const binding = this.scheduler.binding(Id.parse(value.jobId));
        if (!binding || binding.handle.workerId !== ws.data.workerId || binding.handle.instanceId !== value.instanceId) throw new Error("Event binding denied");
        this.scheduler.events.ingest(value.jobId, value.instanceId, value.body); return;
      }
      throw new Error("Unknown worker message");
    } catch { ws.close(4002, "invalid worker message"); }
  }
  closed(ws: ServerWebSocket<WorkerSocketData>): void {
    ws.data.channel?.close();
    // Attached data sockets are independent of the control link; only unattached streams are lost.
    for (const [id, stream] of this.streams) if (stream.workerId === ws.data.workerId && !stream.socket) this.finishStream(id, "worker_disconnected");
    if (this.sockets.get(ws.data.workerId) !== ws) return;
    this.sockets.delete(ws.data.workerId); if (ws.data.channel) this.scheduler.workers.detach(ws.data.workerId, ws.data.channel);
    const upgrade = this.autoUpgrades.get(ws.data.workerId);
    if (upgrade) upgrade.inFlight = false;
  }
  /** Ask a Worker to open a terminal/VNC stream; its bytes arrive on a dedicated Worker data socket. */
  openStream(workerId: string, request: ContainerStreamRequest, handlers: ContainerStreamHandlers): ContainerStreamHandle {
    const ws = this.sockets.get(workerId);
    if (!ws) throw new ExecutionError(503, "worker_disconnected");
    const worker = this.scheduler.workers.list().find(item => item.workerId === workerId);
    // Older Workers close their control link on unknown message types.
    if (!worker?.health?.capabilities?.includes(CONTAINER_STREAMS_CAPABILITY)) throw new ExecutionError(409, "worker_streams_unsupported");
    if ([...this.streams.values()].filter(stream => stream.workerId === workerId).length >= MAX_STREAMS_PER_WORKER) throw new ExecutionError(503, "stream_limit");
    const streamId = randomUUID(); const token = randomBytes(32).toString("base64url");
    if (ws.send(JSON.stringify({ type: "stream.open", streamId, token, ...request })) === 0) throw new ExecutionError(503, "worker_disconnected");
    const timer = setTimeout(() => this.finishStream(streamId, "worker_stream_timeout"), STREAM_ATTACH_TIMEOUT_MS);
    this.streams.set(streamId, { workerId, tokenHash: digest(token), handlers, timer, queue: [], queuedBytes: 0 });
    return {
      write: bytes => {
        const stream = this.streams.get(streamId); if (!stream) return;
        if (stream.socket) { if (stream.socket.send(bytes) === 0) this.finishStream(streamId, "worker_stream_backpressure"); return; }
        stream.queuedBytes += bytes.length;
        if (stream.queuedBytes > MAX_PENDING_STREAM_BYTES) { this.finishStream(streamId, "stream_buffer_full"); return; }
        stream.queue.push(new Uint8Array(bytes));
      },
      resize: (cols, rows) => {
        const stream = this.streams.get(streamId); if (!stream) return;
        if (stream.socket) stream.socket.send(JSON.stringify({ type: "resize", cols, rows })); else stream.size = { cols, rows };
      },
      close: () => {
        const stream = this.streams.get(streamId); if (!stream) return;
        this.streams.delete(streamId); clearTimeout(stream.timer); stream.socket?.close(1000, "client_closed");
      },
    };
  }
  /** Authenticate a Worker data socket: Worker credentials plus the one-time token of a pending stream. */
  authenticateStream(request: Request, streamId: string): WorkerStreamSocketData {
    const workerId = this.authenticate(request);
    const stream = this.streams.get(streamId);
    const token = request.headers.get(CONTAINER_STREAM_TOKEN_HEADER) ?? "";
    if (!stream || stream.socket || stream.workerId !== workerId || !timingSafeEqual(Buffer.from(digest(token)), Buffer.from(stream.tokenHash))) {
      throw new ExecutionError(401, "invalid_stream_credentials");
    }
    return { kind: "worker-stream", streamId, gateway: this };
  }
  streamOpened(ws: ServerWebSocket<WorkerStreamSocketData>): void {
    const stream = this.streams.get(ws.data.streamId);
    if (!stream || stream.socket) { ws.close(4004, "stream_not_pending"); return; }
    clearTimeout(stream.timer); stream.socket = ws;
    if (stream.size) ws.send(JSON.stringify({ type: "resize", ...stream.size }));
    for (const bytes of stream.queue) ws.send(bytes);
    stream.queue = []; stream.queuedBytes = 0;
  }
  streamMessage(ws: ServerWebSocket<WorkerStreamSocketData>, raw: string | Buffer): void {
    const stream = this.streams.get(ws.data.streamId);
    if (stream?.socket !== ws) return;
    if (typeof raw !== "string") { stream.handlers.data(raw); return; }
    const end = ContainerStreamEnd.safeParse((() => { try { return JSON.parse(raw); } catch { return undefined; } })());
    if (end.success) stream.endReason = end.data.reason;
  }
  streamClosed(ws: ServerWebSocket<WorkerStreamSocketData>): void {
    const stream = this.streams.get(ws.data.streamId);
    if (stream?.socket !== ws) return;
    this.streams.delete(ws.data.streamId);
    stream.handlers.close(stream.endReason ?? "worker_stream_closed");
  }
  private finishStream(streamId: string, reason: string): void {
    const stream = this.streams.get(streamId); if (!stream) return;
    this.streams.delete(streamId); clearTimeout(stream.timer);
    stream.socket?.close(4000, reason);
    stream.handlers.close(reason);
  }
  list() {
    return this.scheduler.workers.list().map(w => ({ ...w, connected: this.sockets.has(w.workerId) && w.lastSeen > Date.now() - 30000,
      revoked: Boolean((this.db.prepare("SELECT revoked FROM worker_bindings WHERE worker_id=?").get(w.workerId) as { revoked: number } | undefined)?.revoked) }));
  }
  action(id: string, action: "drain" | "resume" | "revoke") {
    this.scheduler.workers.require(id);
    if (action === "revoke" && this.isLocal(id)) throw new ExecutionError(409, "local_worker_cannot_unbind");
    if (action === "drain") this.scheduler.workers.drain(id);
    else if (action === "resume") this.scheduler.workers.resume(id);
    else { this.db.prepare("UPDATE worker_bindings SET revoked=1 WHERE worker_id=?").run(id); this.scheduler.workers.drain(id); this.sockets.get(id)?.close(4003, "revoked");
      for (const [streamId, stream] of this.streams) if (stream.workerId === id) this.finishStream(streamId, "worker_revoked"); }
  }
  async upgradeWorker(id: string, request: WorkerUpgradeRequest = {}): Promise<unknown> {
    const worker = this.list().find(item => item.workerId === id);
    if (!worker || worker.revoked) throw new ExecutionError(404, "worker_not_found");
    if (!worker.connected) throw new ExecutionError(503, "worker_disconnected");
    if (!worker.health?.capabilities?.includes(WORKER_UPGRADE_CAPABILITY)) {
      throw new ExecutionError(409, "worker_upgrade_unsupported");
    }
    return this.scheduler.workers.client(id).call("POST", "/v1/upgrade", request, AbortSignal.timeout(15000));
  }
  /**
   * Automatically upgrade idle managed remote Workers whose binary version lags behind the
   * Service's published `luna-worker.js` bundle. Never pulls Docker images and never interrupts
   * running Jobs; enforces per-version cooldown and attempt cap to avoid restart loops.
   */
  private maybeAutoUpgradeWorker(workerId: string, health: z.infer<typeof healthSchema>): void {
    if (!health.managedBinary || !health.capabilities?.includes(WORKER_UPGRADE_CAPABILITY)) return;
    if (health.occupied > 0) return;
    const upgradeState = health.upgrade?.state;
    if (upgradeState && upgradeState !== "idle" && upgradeState !== "succeeded" && upgradeState !== "failed") return;
    const manifest = this.releaseManifest();
    const targetVersion = manifest.worker.available ? manifest.worker.version : undefined;
    if (!targetVersion) return;
    if (health.workerVersion === targetVersion) {
      this.autoUpgrades.delete(workerId);
      return;
    }
    const live = this.list().find(item => item.workerId === workerId);
    if (!live || !live.connected || live.revoked || live.draining) return;

    const now = Date.now();
    const prior = this.autoUpgrades.get(workerId);
    const record: AutoUpgradeRecord = prior && prior.targetVersion === targetVersion
      ? prior
      : { targetVersion, attempts: 0, lastAttemptAt: 0, inFlight: false };
    if (record.inFlight) return;
    if (record.attempts >= AUTO_UPGRADE_MAX_ATTEMPTS) return;
    if (record.lastAttemptAt > 0 && now - record.lastAttemptAt < this.autoUpgradeCooldownMs) return;

    record.inFlight = true;
    record.attempts += 1;
    record.lastAttemptAt = now;
    this.autoUpgrades.set(workerId, record);

    void this.upgradeWorker(workerId, { upgradeWorker: true, upgradeImage: false })
      .catch(() => { /* Retry subject to cooldown and attempt cap. */ })
      .finally(() => {
        const current = this.autoUpgrades.get(workerId);
        if (current && current.targetVersion === targetVersion) current.inFlight = false;
      });
  }
  close() {
    for (const id of [...this.streams.keys()]) this.finishStream(id, "service_stopping");
    for (const ws of this.sockets.values()) { ws.data.channel?.close(); ws.terminate(); } this.sockets.clear(); }
}
