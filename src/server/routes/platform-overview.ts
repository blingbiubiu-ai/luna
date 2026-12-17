import { and, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import { Hono } from "hono";

import type { DrizzleDB } from "@/data";
import {
  accounts,
  agentShadows,
  lunaAgents,
  messages,
  platformAuthSettings,
  pluginInstallations,
  pluginMarketplaces,
  runnerInvocations,
  runnerJobs,
  sessionSchedules,
  sessions,
  shadowPlacements,
  tasks,
} from "@/data/schema";
import { WorkerSpecStore, WorkerStore } from "@/workers";
import { PlatformSettingsStore, resolvePublicBaseUrl } from "@/platform/platform-settings-store";
import { getWorkerReleaseManifest } from "@/runtime/worker-release";
import { isGuardResponse, requireAdmin } from "../auth/guards";
import { isPlatformAdministrator } from "../policy/platform-administrator";
import { getKernel } from "./kernel";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const serverStartedAt = Date.now();

export interface PlatformOverviewAttentionItem {
  readonly id: string;
  readonly severity: "warning" | "error" | "info";
  readonly title: string;
  readonly detail: string;
  readonly href: string;
}

export interface PlatformOverviewTopAgent {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "disabled";
  readonly ownerAccountId: string;
  readonly ownerDisplayName: string;
  readonly shadowCount: number;
  readonly sessionCount: number;
  readonly activeTaskCount: number;
  readonly totalTaskCount: number;
  readonly lastActivityAt: number | null;
}

export interface PlatformOverviewWorkerItem {
  readonly workerId: string;
  readonly kind: "hosted" | "account";
  readonly connected: boolean;
  readonly ready: boolean;
  readonly drained: boolean;
  readonly workerVersion: string | null;
  readonly managedBinary: boolean;
  readonly upgradeState: string | null;
  readonly lastHeartbeatAt: number | null;
  readonly hosted: {
    readonly accepting: boolean;
    readonly instances: number;
    readonly cpus: number;
    readonly memoryMib: number;
    readonly diskGib: number;
    readonly allocatedCpus: number;
    readonly allocatedMemoryMib: number;
    readonly allocatedDiskGib: number;
  } | null;
}

export interface PlatformOverviewResponse {
  readonly generatedAt: number;
  readonly runtime: {
    readonly uptimeSeconds: number;
    readonly activeJobs: number;
    readonly activeInvocations: number;
    readonly channels: {
      readonly total: number;
      readonly connected: number;
      readonly disconnected: number;
    };
    readonly workers: {
      readonly total: number;
      readonly connected: number;
      readonly ready: number;
      readonly drained: number;
      readonly hostedTotal: number;
      readonly hostedConnected: number;
      readonly latestWorkerVersion: string | null;
    };
    readonly auth: {
      readonly feishuOAuthEnabled: boolean;
      readonly inviteOnlyRegistration: boolean;
      readonly publicBaseUrlConfigured: boolean;
    };
  };
  readonly scale: {
    readonly accounts: {
      readonly total: number;
      readonly active: number;
      readonly disabled: number;
      readonly admins: number;
    };
    readonly agents: {
      readonly total: number;
      readonly active: number;
      readonly disabled: number;
    };
    readonly shadows: {
      readonly total: number;
      readonly active: number;
      readonly disabled: number;
    };
    readonly sessions: {
      readonly total: number;
      readonly active24h: number;
      readonly active7d: number;
    };
    readonly messages: {
      readonly last24h: number;
      readonly last7d: number;
    };
    readonly tasks: {
      readonly total: number;
      readonly running: number;
      readonly waiting: number;
      readonly completed: number;
      readonly failed: number;
      readonly cancelled: number;
      readonly created24h: number;
      readonly failed24h: number;
    };
    readonly schedules: {
      readonly total: number;
      readonly active: number;
      readonly paused: number;
    };
  };
  readonly hosted: {
    readonly pendingApprovals: number;
    readonly activeInstances: number;
    readonly releasingInstances: number;
    readonly specsTotal: number;
    readonly specsActive: number;
    readonly workersTotal: number;
    readonly workersConnected: number;
    readonly workersAccepting: number;
    readonly capacity: {
      readonly allocatedCpus: number;
      readonly totalCpus: number;
      readonly allocatedMemoryMib: number;
      readonly totalMemoryMib: number;
      readonly allocatedDiskGib: number;
      readonly totalDiskGib: number;
    };
  };
  readonly plugins: {
    readonly marketplaceConfigured: boolean;
    readonly installedTotal: number;
    readonly runningCount: number;
    readonly pendingRestartCount: number;
    readonly errorCount: number;
  };
  readonly attention: readonly PlatformOverviewAttentionItem[];
  readonly topAgents: readonly PlatformOverviewTopAgent[];
  readonly workerPool: readonly PlatformOverviewWorkerItem[];
}

export interface PlatformOverviewWorkerSnapshot {
  readonly workerId: string;
  readonly connected?: boolean | undefined;
  readonly revoked?: boolean | undefined;
  readonly draining?: boolean | undefined;
  readonly lastSeen?: number | undefined;
  readonly lastHeartbeatAt?: number | undefined;
  readonly health?: {
    readonly ready?: boolean | undefined;
    readonly workerVersion?: string | undefined;
    readonly managedBinary?: boolean | undefined;
    readonly upgrade?: { readonly state?: string | undefined } | null | undefined;
  } | null | undefined;
}

export interface PlatformOverviewChannelSnapshot {
  readonly id: string;
  readonly inbound?: { readonly state: string } | undefined;
}

export interface PlatformOverviewRouteOptions {
  readonly getWorkers?: () => readonly PlatformOverviewWorkerSnapshot[];
  readonly getChannelStatuses?: () => readonly PlatformOverviewChannelSnapshot[];
  readonly now?: () => number;
}

function defaultWorkers(): readonly PlatformOverviewWorkerSnapshot[] {
  try {
    return getKernel().executionRuntime?.gateway?.list() ?? [];
  } catch {
    return [];
  }
}

function defaultChannelStatuses(): readonly PlatformOverviewChannelSnapshot[] {
  try {
    return getKernel().channelStatuses();
  } catch {
    return [];
  }
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

function safeQuery<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (error) {
    if (isMissingTableError(error)) return fallback;
    throw error;
  }
}

/** Platform-wide operational overview for platform administrators. */
export function createPlatformOverviewRoutes(
  db: DrizzleDB,
  options: PlatformOverviewRouteOptions = {},
) {
  const getWorkers = options.getWorkers ?? defaultWorkers;
  const getChannelStatuses = options.getChannelStatuses ?? defaultChannelStatuses;
  const getNow = options.now ?? (() => Date.now());

  return new Hono()
    .use("*", async (c, next) => {
      const admin = requireAdmin(c);
      if (isGuardResponse(admin)) return admin;
      await next();
    })
    .get("/", (c) => {
      const now = getNow();
      const since24h = now - DAY_MS;
      const since7d = now - WEEK_MS;

      // 1. Accounts
      const accountRows = db
        .select({
          id: accounts.id,
          displayName: accounts.displayName,
          status: accounts.status,
        })
        .from(accounts)
        .where(ne(accounts.status, "deleted"))
        .all();
      const accountNameById = new Map(accountRows.map((row) => [row.id, row.displayName]));
      let accountsActive = 0;
      let accountsDisabled = 0;
      let accountsAdmins = 0;
      for (const row of accountRows) {
        if (row.status === "active") accountsActive += 1;
        else if (row.status === "disabled") accountsDisabled += 1;
        if (isPlatformAdministrator(db, row.id)) accountsAdmins += 1;
      }

      // 2. Agents & Shadows
      const agentRows = db
        .select({
          id: lunaAgents.id,
          name: lunaAgents.name,
          status: lunaAgents.status,
          ownerAccountId: lunaAgents.ownerAccountId,
          updatedAt: lunaAgents.updatedAt,
        })
        .from(lunaAgents)
        .where(ne(lunaAgents.status, "deleted"))
        .all();
      let agentsActive = 0;
      let agentsDisabled = 0;
      for (const row of agentRows) {
        if (row.status === "active") agentsActive += 1;
        else if (row.status === "disabled") agentsDisabled += 1;
      }

      const shadowRows = db
        .select({
          agentId: agentShadows.agentId,
          status: agentShadows.status,
          count: sql<number>`count(*)`,
        })
        .from(agentShadows)
        .where(ne(agentShadows.status, "deleted"))
        .groupBy(agentShadows.agentId, agentShadows.status)
        .all();
      let shadowsTotal = 0;
      let shadowsActive = 0;
      let shadowsDisabled = 0;
      const shadowCountByAgent = new Map<string, number>();
      for (const row of shadowRows) {
        const count = Number(row.count);
        shadowsTotal += count;
        if (row.status === "active") shadowsActive += count;
        else if (row.status === "disabled") shadowsDisabled += count;
        shadowCountByAgent.set(row.agentId, (shadowCountByAgent.get(row.agentId) ?? 0) + count);
      }

      // 3. Sessions
      const sessionAgg = db
        .select({
          total: sql<number>`count(*)`,
          active24h: sql<number>`coalesce(sum(case when ${sessions.last_activity_at} >= ${since24h} then 1 else 0 end), 0)`,
          active7d: sql<number>`coalesce(sum(case when ${sessions.last_activity_at} >= ${since7d} then 1 else 0 end), 0)`,
        })
        .from(sessions)
        .get();

      const sessionByAgentRows = db
        .select({
          agentId: sessions.agent_id,
          count: sql<number>`count(*)`,
          lastActivityAt: sql<number | null>`max(${sessions.last_activity_at})`,
        })
        .from(sessions)
        .groupBy(sessions.agent_id)
        .all();
      const sessionCountByAgent = new Map<string, number>();
      const lastActivityByAgent = new Map<string, number>();
      for (const row of sessionByAgentRows) {
        sessionCountByAgent.set(row.agentId, Number(row.count));
        if (row.lastActivityAt != null && Number(row.lastActivityAt) > 0) {
          lastActivityByAgent.set(row.agentId, Number(row.lastActivityAt));
        }
      }

      // 4. Messages (lightweight time-window counts)
      const messagesAgg = db
        .select({
          last24h: sql<number>`coalesce(sum(case when ${messages.createdAt} >= ${since24h} then 1 else 0 end), 0)`,
          last7d: sql<number>`count(*)`,
        })
        .from(messages)
        .where(and(gte(messages.createdAt, since7d), isNull(messages.deletedAt)))
        .get();

      // 5. Tasks
      const taskStatusRows = db
        .select({
          status: tasks.status,
          count: sql<number>`count(*)`,
        })
        .from(tasks)
        .groupBy(tasks.status)
        .all();
      let tasksTotal = 0;
      let tasksRunning = 0;
      let tasksWaiting = 0;
      let tasksCompleted = 0;
      let tasksFailed = 0;
      let tasksCancelled = 0;
      for (const row of taskStatusRows) {
        const count = Number(row.count);
        tasksTotal += count;
        if (row.status === "running") tasksRunning += count;
        else if (row.status === "waiting" || row.status === "new") tasksWaiting += count;
        else if (row.status === "completed") tasksCompleted += count;
        else if (row.status === "failed") tasksFailed += count;
        else if (row.status === "cancelled") tasksCancelled += count;
      }

      const recentTasksAgg = db
        .select({
          created24h: sql<number>`coalesce(sum(case when ${tasks.created_at} >= ${since24h} then 1 else 0 end), 0)`,
          failed24h: sql<number>`coalesce(sum(case when ${tasks.status} = 'failed' and ${tasks.updated_at} >= ${since24h} then 1 else 0 end), 0)`,
        })
        .from(tasks)
        .get();

      const taskByAgentRows = db
        .select({
          agentId: tasks.agent_id,
          total: sql<number>`count(*)`,
          active: sql<number>`coalesce(sum(case when ${tasks.status} in ('running', 'waiting', 'new') then 1 else 0 end), 0)`,
          lastActivityAt: sql<number | null>`max(${tasks.last_activity_at})`,
        })
        .from(tasks)
        .groupBy(tasks.agent_id)
        .all();
      const taskStatsByAgent = new Map<string, { total: number; active: number }>();
      for (const row of taskByAgentRows) {
        taskStatsByAgent.set(row.agentId, {
          total: Number(row.total),
          active: Number(row.active),
        });
        if (row.lastActivityAt != null && Number(row.lastActivityAt) > 0) {
          const prev = lastActivityByAgent.get(row.agentId) ?? 0;
          if (Number(row.lastActivityAt) > prev) {
            lastActivityByAgent.set(row.agentId, Number(row.lastActivityAt));
          }
        }
      }

      // 6. Schedules
      const scheduleAgg = safeQuery(
        () =>
          db
            .select({
              total: sql<number>`count(*)`,
              active: sql<number>`coalesce(sum(case when ${sessionSchedules.enabled} = 1 and ${sessionSchedules.paused} = 0 then 1 else 0 end), 0)`,
              paused: sql<number>`coalesce(sum(case when ${sessionSchedules.paused} = 1 then 1 else 0 end), 0)`,
            })
            .from(sessionSchedules)
            .get(),
        undefined,
      );

      // 7. Runner active jobs / invocations
      const activeJobsRow = safeQuery(
        () =>
          db
            .select({ count: sql<number>`count(*)` })
            .from(runnerJobs)
            .where(inArray(runnerJobs.state, ["pending", "active"]))
            .get(),
        undefined,
      );
      const activeInvocationsRow = safeQuery(
        () =>
          db
            .select({ count: sql<number>`count(*)` })
            .from(runnerInvocations)
            .where(eq(runnerInvocations.state, "active"))
            .get(),
        undefined,
      );

      // 8. Channels (built-in local channels have no external inbound socket, so undefined inbound state counts as connected)
      const channelStatuses = getChannelStatuses();
      const channelsConnected = channelStatuses.filter(
        (ch) => ch.inbound?.state === undefined || ch.inbound.state === "connected",
      ).length;
      const channelsDisconnected = channelStatuses.length - channelsConnected;

      // 9. Platform-managed Workers & Placements (unified workers/placements model)
      const workerStore = new WorkerStore(db);
      const specStore = new WorkerSpecStore(db);
      const hostedWorkersList = safeQuery(() => workerStore.list({ manager: "platform" }), []);
      const hostedSpecsList = safeQuery(() => specStore.list(true), []);
      const hostedInstanceStatusRows = safeQuery(
        () =>
          db
            .select({
              status: shadowPlacements.status,
              count: sql<number>`count(*)`,
            })
            .from(shadowPlacements)
            .where(eq(shadowPlacements.managerKind, "platform"))
            .groupBy(shadowPlacements.status)
            .all(),
        [],
      );
      let pendingApprovals = 0;
      let activeInstances = 0;
      let releasingInstances = 0;
      for (const row of hostedInstanceStatusRows) {
        const count = Number(row.count);
        if (row.status === "pending") pendingApprovals += count;
        else if (row.status === "active") activeInstances += count;
        else if (row.status === "releasing") releasingInstances += count;
      }

      const liveWorkers = getWorkers().filter((w) => !w.revoked);
      const liveById = new Map(liveWorkers.map((w) => [w.workerId, w]));

      let totalCpus = 0;
      let allocatedCpus = 0;
      let totalMemoryMib = 0;
      let allocatedMemoryMib = 0;
      let totalDiskGib = 0;
      let allocatedDiskGib = 0;
      let hostedConnected = 0;
      let hostedAccepting = 0;

      for (const hw of hostedWorkersList) {
        totalCpus += hw.cpus ?? 0;
        allocatedCpus += hw.allocated.cpus;
        totalMemoryMib += hw.memoryMib ?? 0;
        allocatedMemoryMib += hw.allocated.memoryMib;
        totalDiskGib += hw.diskGib ?? 0;
        allocatedDiskGib += hw.allocated.diskGib;
        if (!hw.paused) hostedAccepting += 1;
        if (liveById.get(hw.workerId)?.connected) hostedConnected += 1;
      }

      const workerPoolMap = new Map<string, PlatformOverviewWorkerItem>();
      for (const hw of hostedWorkersList) {
        const live = liveById.get(hw.workerId);
        workerPoolMap.set(hw.workerId, {
          workerId: hw.workerId,
          kind: "hosted",
          connected: Boolean(live?.connected),
          ready: Boolean(live?.health?.ready),
          drained: Boolean(live?.draining),
          workerVersion: live?.health?.workerVersion ?? null,
          managedBinary: Boolean(live?.health?.managedBinary),
          upgradeState: live?.health?.upgrade?.state ?? null,
          lastHeartbeatAt: live?.lastHeartbeatAt ?? live?.lastSeen ?? null,
          hosted: {
            accepting: !hw.paused,
            instances: hw.activePlacements,
            cpus: hw.cpus ?? 0,
            memoryMib: hw.memoryMib ?? 0,
            diskGib: hw.diskGib ?? 0,
            allocatedCpus: hw.allocated.cpus,
            allocatedMemoryMib: hw.allocated.memoryMib,
            allocatedDiskGib: hw.allocated.diskGib,
          },
        });
      }
      for (const live of liveWorkers) {
        if (workerPoolMap.has(live.workerId)) continue;
        workerPoolMap.set(live.workerId, {
          workerId: live.workerId,
          kind: "account",
          connected: Boolean(live.connected),
          ready: Boolean(live.health?.ready),
          drained: Boolean(live.draining),
          workerVersion: live.health?.workerVersion ?? null,
          managedBinary: Boolean(live.health?.managedBinary),
          upgradeState: live.health?.upgrade?.state ?? null,
          lastHeartbeatAt: live.lastHeartbeatAt ?? live.lastSeen ?? null,
          hosted: null,
        });
      }
      const workerPool = [...workerPoolMap.values()].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "hosted" ? -1 : 1;
        if (a.connected !== b.connected) return a.connected ? -1 : 1;
        return a.workerId.localeCompare(b.workerId);
      });

      const workersConnected = workerPool.filter((w) => w.connected).length;
      const workersReady = workerPool.filter((w) => w.connected && w.ready).length;
      const workersDrained = workerPool.filter((w) => w.drained).length;
      let latestWorkerVersion: string | null = null;
      try {
        const manifest = getWorkerReleaseManifest();
        latestWorkerVersion = manifest.worker.available ? (manifest.worker.version ?? null) : null;
      } catch {
        latestWorkerVersion = null;
      }

      // 10. Plugins
      const platformSettings = new PlatformSettingsStore(db).get();
      const marketplaceCountRow = safeQuery(
        () =>
          db
            .select({ count: sql<number>`count(*)` })
            .from(pluginMarketplaces)
            .get(),
        undefined,
      );
      const marketplaceConfigured =
        Boolean(platformSettings.marketplace.gitUrl?.trim()) ||
        Number(marketplaceCountRow?.count ?? 0) > 0;
      const pluginInstallRows = safeQuery(
        () =>
          db
            .select({
              activeState: pluginInstallations.active_state,
              pendingAction: pluginInstallations.pending_action,
              lastError: pluginInstallations.last_error,
            })
            .from(pluginInstallations)
            .all(),
        [],
      );
      let pluginsRunning = 0;
      let pluginsPendingRestart = 0;
      let pluginsError = 0;
      for (const row of pluginInstallRows) {
        if (row.activeState === "enabled") pluginsRunning += 1;
        if (row.pendingAction !== "none") pluginsPendingRestart += 1;
        if (row.lastError) pluginsError += 1;
      }

      // 11. Auth & platform config summary
      const feishuAuthRow = safeQuery(
        () =>
          db
            .select({ enabled: platformAuthSettings.enabled, appId: platformAuthSettings.appId })
            .from(platformAuthSettings)
            .where(eq(platformAuthSettings.provider, "feishu"))
            .get(),
        undefined,
      );
      const feishuOAuthEnabled = Boolean(feishuAuthRow?.enabled && feishuAuthRow.appId?.trim());
      const publicBaseUrlConfigured = Boolean(resolvePublicBaseUrl(db));

      // 12. Top active Agents (bounded to 8)
      const topAgents: PlatformOverviewTopAgent[] = agentRows
        .map((agent) => {
          const tStats = taskStatsByAgent.get(agent.id);
          return {
            id: agent.id,
            name: agent.name,
            status: agent.status as "active" | "disabled",
            ownerAccountId: agent.ownerAccountId,
            ownerDisplayName: accountNameById.get(agent.ownerAccountId) ?? agent.ownerAccountId,
            shadowCount: shadowCountByAgent.get(agent.id) ?? 0,
            sessionCount: sessionCountByAgent.get(agent.id) ?? 0,
            activeTaskCount: tStats?.active ?? 0,
            totalTaskCount: tStats?.total ?? 0,
            lastActivityAt: lastActivityByAgent.get(agent.id) ?? null,
          };
        })
        .sort((a, b) => {
          const aTime = a.lastActivityAt ?? 0;
          const bTime = b.lastActivityAt ?? 0;
          if (bTime !== aTime) return bTime - aTime;
          if (b.activeTaskCount !== a.activeTaskCount) return b.activeTaskCount - a.activeTaskCount;
          return a.name.localeCompare(b.name);
        })
        .slice(0, 8);

      // 13. Attention / Action items
      const attention: PlatformOverviewAttentionItem[] = [];
      if (pendingApprovals > 0) {
        attention.push({
          id: "hosted-pending-approvals",
          severity: "warning",
          title: `${pendingApprovals} 条托管容器申请待审批`,
          detail: "前往托管容器控制台查看并审批待分配实例。",
          href: "/platform/hosted",
        });
      }
      const offlineHostedWorkers = hostedWorkersList.length - hostedConnected;
      if (offlineHostedWorkers > 0) {
        attention.push({
          id: "hosted-workers-offline",
          severity: "error",
          title: `${offlineHostedWorkers} 台托管 Worker 当前离线`,
          detail: `托管算力池共 ${hostedWorkersList.length} 台，当前在线 ${hostedConnected} 台。`,
          href: "/platform/hosted",
        });
      }
      if (channelsDisconnected > 0) {
        attention.push({
          id: "channels-disconnected",
          severity: "warning",
          title: `${channelsDisconnected} 个消息通道未连接`,
          detail: `平台共 ${channelStatuses.length} 个通道，当前已连接 ${channelsConnected} 个。`,
          href: "/platform/settings",
        });
      }
      if (pluginsError > 0) {
        attention.push({
          id: "plugins-error",
          severity: "error",
          title: `${pluginsError} 个插件存在加载异常`,
          detail: "请在插件管理中检查插件错误详情并尝试恢复或回滚。",
          href: "/platform/plugins",
        });
      } else if (pluginsPendingRestart > 0) {
        attention.push({
          id: "plugins-pending-restart",
          severity: "info",
          title: `${pluginsPendingRestart} 个插件变更待重启生效`,
          detail: "重启 Luna Service 后插件目标版本与启停状态将生效。",
          href: "/platform/plugins",
        });
      }
      const failed24h = Number(recentTasksAgg?.failed24h ?? 0);
      if (failed24h > 0) {
        attention.push({
          id: "tasks-failed-24h",
          severity: "warning",
          title: `近 24 小时有 ${failed24h} 个任务执行失败`,
          detail: `当前全局共 ${tasksRunning} 个运行中、${tasksWaiting} 个等待中任务。`,
          href: "/platform/overview",
        });
      }

      const payload: PlatformOverviewResponse = {
        generatedAt: now,
        runtime: {
          uptimeSeconds: Math.max(0, Math.floor((now - serverStartedAt) / 1000)),
          activeJobs: Number(activeJobsRow?.count ?? 0),
          activeInvocations: Number(activeInvocationsRow?.count ?? 0),
          channels: {
            total: channelStatuses.length,
            connected: channelsConnected,
            disconnected: channelsDisconnected,
          },
          workers: {
            total: workerPool.length,
            connected: workersConnected,
            ready: workersReady,
            drained: workersDrained,
            hostedTotal: hostedWorkersList.length,
            hostedConnected,
            latestWorkerVersion,
          },
          auth: {
            feishuOAuthEnabled,
            inviteOnlyRegistration: platformSettings.general.inviteOnlyRegistration,
            publicBaseUrlConfigured,
          },
        },
        scale: {
          accounts: {
            total: accountRows.length,
            active: accountsActive,
            disabled: accountsDisabled,
            admins: accountsAdmins,
          },
          agents: {
            total: agentRows.length,
            active: agentsActive,
            disabled: agentsDisabled,
          },
          shadows: {
            total: shadowsTotal,
            active: shadowsActive,
            disabled: shadowsDisabled,
          },
          sessions: {
            total: Number(sessionAgg?.total ?? 0),
            active24h: Number(sessionAgg?.active24h ?? 0),
            active7d: Number(sessionAgg?.active7d ?? 0),
          },
          messages: {
            last24h: Number(messagesAgg?.last24h ?? 0),
            last7d: Number(messagesAgg?.last7d ?? 0),
          },
          tasks: {
            total: tasksTotal,
            running: tasksRunning,
            waiting: tasksWaiting,
            completed: tasksCompleted,
            failed: tasksFailed,
            cancelled: tasksCancelled,
            created24h: Number(recentTasksAgg?.created24h ?? 0),
            failed24h,
          },
          schedules: {
            total: Number(scheduleAgg?.total ?? 0),
            active: Number(scheduleAgg?.active ?? 0),
            paused: Number(scheduleAgg?.paused ?? 0),
          },
        },
        hosted: {
          pendingApprovals,
          activeInstances,
          releasingInstances,
          specsTotal: hostedSpecsList.length,
          specsActive: hostedSpecsList.filter((s) => s.status === "active").length,
          workersTotal: hostedWorkersList.length,
          workersConnected: hostedConnected,
          workersAccepting: hostedAccepting,
          capacity: {
            allocatedCpus,
            totalCpus,
            allocatedMemoryMib,
            totalMemoryMib,
            allocatedDiskGib,
            totalDiskGib,
          },
        },
        plugins: {
          marketplaceConfigured,
          installedTotal: pluginInstallRows.length,
          runningCount: pluginsRunning,
          pendingRestartCount: pluginsPendingRestart,
          errorCount: pluginsError,
        },
        attention,
        topAgents,
        workerPool,
      };

      return c.json(payload);
    });
}
