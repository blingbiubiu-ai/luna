import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { agentsLandingHref, NoAgents, PlatformShell } from "../src/platform-shell";
import { PlatformRailView } from "../src/components/platform-rail";
import { LocaleProvider } from "../src/lib/i18n";

const rail = (isAdmin: boolean, path = "/") =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(PlatformRailView, { path, isAdmin })));

function settingsShell(client: QueryClient, pathname = "/platform/settings") {
  // Other UI tests install a lightweight browser stub; this is an SSR assertion.
  const descriptors = ["window", "document"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key] of descriptors) Reflect.deleteProperty(globalThis, key);
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(PlatformShell, { pathname })));
  } finally {
    for (const [key, descriptor] of descriptors) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  }
}

test("platform rail shows account resources to everyone and the admin console only to platform administrators", () => {
  const user = rail(false);
  expect(user).toContain("Agents");
  // In the personal space, 团队 opens the team list.
  for (const href of ["/account/models", "/account/workers", "/teams"]) expect(user).toContain(`href="${href}"`);
  // Plugins are a platform concept; the account has no plugin page.
  expect(user).not.toContain("plugins");
  expect(user).not.toContain('href="/platform"');
  expect(rail(false, "/account/models")).toMatch(/href="\/account\/models" aria-current="page"/);
  const admin = rail(true, "/platform/plugins");
  expect(admin).not.toContain("luna-rail-label");
  expect(admin).toMatch(/href="\/platform" aria-current="page"/);
  expect(admin).not.toContain("/account/plugins");
});

test("platform rail translates Agents and Workers in Chinese locale", () => {
  const html = renderToStaticMarkup(
    createElement(LocaleProvider, { initialLocale: "zh-CN" },
      createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(PlatformRailView, { path: "/", isAdmin: false }))),
  );
  expect(html).toContain(">智能体<");
  expect(html).toContain(">节点<");
});

test("platform rail keeps the Agent entry active inside an Agent", () => {
  expect(rail(false, "/agent/a1/sessions")).toMatch(/href="\/" aria-current="page"/);
});

test("the Agents entry lands on the first Agent", () => {
  const agent = (id: string) => ({ id, name: id, ownerUserId: "u", defaultShadowId: "s", status: "active" });
  expect(agentsLandingHref([agent("a 1"), agent("b")])).toBe("/agent/a%201");
  expect(agentsLandingHref([])).toBeNull();
});

test("with no Agent the landing offers to create one", () => {
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(NoAgents)));
  expect(html).toContain("还没有智能体");
  expect(html).toContain("新建智能体");
});

test("the platform plugin page explains a missing plugin source", async () => {
  const { PluginSourceUnconfigured } = await import("../src/platform-shell");
  const html = renderToStaticMarkup(createElement(PluginSourceUnconfigured));
  expect(html).toContain("未配置插件源");
  expect(html).toContain("/platform/settings");
});

test("a direct platform-settings URL denies members without mounting the settings query", () => {
  const client = new QueryClient();
  client.setQueryData(["luna", "auth", "me"], { isPlatformAdmin: false });
  const html = settingsShell(client);
  expect(html).toContain("平台管理需要平台管理员权限");
  expect(html).not.toContain("对整个平台生效");
  expect(html).not.toContain("platform-console-nav");
  expect(client.getQueryState(["/platform-settings"])).toBeUndefined();
});

test("a revoked administrator cannot render previously cached settings", () => {
  const client = new QueryClient();
  client.setQueryData(["luna", "auth", "me"], { isPlatformAdmin: false });
  client.setQueryData(["/platform-settings"], { canEdit: true, platform: { general: { publicBaseUrl: "https://private-setting.example" } } });
  const html = settingsShell(client, "/platform/settings/");
  expect(html).toContain("平台管理需要平台管理员权限");
  expect(html).not.toContain("private-setting.example");
});

test("platform administrators can open the settings workspace", () => {
  const client = new QueryClient();
  client.setQueryData(["luna", "auth", "me"], { isPlatformAdmin: true });
  const html = settingsShell(client);
  expect(html).toContain("对整个平台生效");
  expect(html).not.toContain("平台管理需要平台管理员权限");
  // The console menu groups overview, plugins, hosted, accounts and settings, marking the open section.
  expect(html).toContain("platform-console-nav");
  for (const href of ["/platform/overview", "/platform/plugins", "/platform/hosted", "/platform/accounts"]) expect(html).toContain(`href="${href}"`);
  expect(html).toMatch(/href="\/platform\/settings" aria-current="page"/);
});

test("platform overview renders global KPIs, attention alerts, and active agents for administrators", async () => {
  const { PLATFORM_OVERVIEW_KEY } = await import("../src/app/platform-overview");
  const client = new QueryClient();
  client.setQueryData(["luna", "auth", "me"], { isPlatformAdmin: true });
  client.setQueryData(PLATFORM_OVERVIEW_KEY, {
    generatedAt: 1_750_000_000_000,
    runtime: {
      uptimeSeconds: 3660,
      activeJobs: 2,
      activeInvocations: 2,
      channels: { total: 3, connected: 2, disconnected: 1 },
      workers: { total: 2, connected: 2, ready: 2, drained: 0, hostedTotal: 1, hostedConnected: 1 },
      auth: { feishuOAuthEnabled: true, inviteOnlyRegistration: false, publicBaseUrlConfigured: true },
    },
    scale: {
      accounts: { total: 5, active: 5, disabled: 0, admins: 2 },
      agents: { total: 4, active: 4, disabled: 0 },
      shadows: { total: 6, active: 6, disabled: 0 },
      sessions: { total: 20, active24h: 7, active7d: 15 },
      messages: { last24h: 128, last7d: 640 },
      tasks: { total: 30, running: 2, waiting: 1, completed: 25, failed: 1, cancelled: 1, created24h: 4, failed24h: 0 },
      schedules: { total: 3, active: 2, paused: 1 },
    },
    hosted: {
      pendingApprovals: 1,
      activeInstances: 3,
      releasingInstances: 0,
      specsTotal: 2,
      specsActive: 2,
      workersTotal: 1,
      workersConnected: 1,
      workersAccepting: 1,
      capacity: {
        allocatedCpus: 4,
        totalCpus: 16,
        allocatedMemoryMib: 8192,
        totalMemoryMib: 32768,
        allocatedDiskGib: 60,
        totalDiskGib: 500,
      },
    },
    plugins: { marketplaceConfigured: true, installedTotal: 2, runningCount: 2, pendingRestartCount: 0, errorCount: 0 },
    attention: [
      {
        id: "hosted-pending-approvals",
        severity: "warning",
        title: "1 条托管容器申请待审批",
        detail: "前往托管容器控制台查看并审批待分配实例。",
        href: "/platform/hosted",
      },
    ],
    topAgents: [
      {
        id: "agent-1",
        name: "Alpha Agent",
        status: "active",
        ownerAccountId: "acc-1",
        ownerDisplayName: "Alice",
        shadowCount: 2,
        sessionCount: 9,
        activeTaskCount: 1,
        totalTaskCount: 12,
        lastActivityAt: 1_749_999_940_000,
      },
    ],
    workerPool: [
      {
        workerId: "wk-hosted-1",
        kind: "hosted",
        connected: true,
        ready: true,
        drained: false,
        workerVersion: "1.2.3",
        lastHeartbeatAt: 1_749_999_990_000,
        hosted: {
          accepting: true,
          instances: 3,
          cpus: 16,
          memoryMib: 32768,
          diskGib: 500,
          allocatedCpus: 4,
          allocatedMemoryMib: 8192,
          allocatedDiskGib: 60,
        },
      },
    ],
  });
  const html = settingsShell(client, "/platform/overview");
  expect(html).toContain("平台全局概览");
  expect(html).toContain("1 条托管容器申请待审批");
  expect(html).toContain("Alpha Agent");
  expect(html).toContain("wk-hosted-1");
  expect(html).toMatch(/href="\/platform\/overview" aria-current="page"/);
});
