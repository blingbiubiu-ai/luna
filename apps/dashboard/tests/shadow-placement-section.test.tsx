import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { BindWorkerDialog } from "../src/components/bind-worker-dialog";
import { ShadowCard } from "../src/components/shadow-card";
import {
  buildPlacementPayload,
  defaultPlacementDraft,
  draftFromPlacement,
  isPlacementDraftValid,
  ShadowPlacementSection,
} from "../src/components/shadow-placement-section";
import { WorkerCard } from "../src/components/worker-card";
import {
  shadowPlacementQueryKey,
  type PlacementInfo,
  type ShadowPlacementResponse,
  type WorkerInfo,
  type WorkerSpec,
} from "../src/lib/workers";

const sampleSpecs: WorkerSpec[] = [
  { id: "spec-s", name: "S", cpus: 2, memoryMib: 4096, diskGib: 20, systemDiskGib: 10, maxInstances: null, status: "active", availableCount: 3 },
  { id: "spec-m", name: "M", cpus: 4, memoryMib: 8192, diskGib: 50, systemDiskGib: 10, maxInstances: 2, status: "active", availableCount: 0 },
];

const sampleWorker: WorkerInfo = {
  workerId: "worker-a",
  managerKind: "account",
  managerAccountId: "acc-1",
  paused: false,
  capacity: null,
  allocated: { cpus: 0, memoryMib: 0, diskGib: 0 },
  activePlacements: 0,
  updatedByAccountId: "acc-1",
  updatedAt: 1700000000000,
  connected: true,
  online: true,
  ready: true,
  revoked: false,
  draining: false,
  local: false,
  isolation: { dataDiskQuota: false, systemDiskLimit: true, networkIsolation: true, reasons: ["数据目录不在 XFS 上"] },
  isolationReady: false,
  workerVersion: "1.2.3",
  imageRef: "luna-runner:latest",
  imageVariant: "general",
  imageDigest: "sha256:abc",
  managedBinary: true,
  upgrade: null,
  capabilities: ["worker-upgrade-v1"],
  health: null,
  lastHeartbeatAt: 1700000000000,
};

function renderWithPlacement(
  data: ShadowPlacementResponse,
  element: ReturnType<typeof createElement>,
) {
  const client = new QueryClient();
  client.setQueryData(shadowPlacementQueryKey("agent-1", "shadow-1"), data);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
}

test("ShadowPlacementSection renders personal Worker mode with automatic/pinned, limits, and disk-limit-ineffective notice", () => {
  const activePersonal: PlacementInfo = {
    id: "pl-1",
    agentId: "agent-1",
    shadowId: "shadow-1",
    managerKind: "account",
    workerId: "worker-a",
    specId: null,
    cpus: 2,
    memoryMib: 4096,
    dataDiskGib: 20,
    systemDiskGib: null,
    reserved: false,
    rootAllowed: false,
    status: "active",
    requestedByAccountId: "acc-1",
    decidedByAccountId: "acc-1",
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    spec: null,
  };

  const draft = draftFromPlacement(activePersonal, sampleSpecs);
  expect(draft.manager).toBe("account");
  expect(draft.routingMode).toBe("bound");
  expect(draft.workerId).toBe("worker-a");
  expect(draft.limitMode).toBe("custom");
  expect(draft.customDataDiskGib).toBe("20");
  expect(isPlacementDraftValid(draft, [sampleWorker], sampleSpecs, activePersonal)).toBe(true);
  expect(buildPlacementPayload(draft)).toEqual({
    manager: "account",
    workerId: "worker-a",
    limits: { cpus: 2, memoryMib: 4096, dataDiskGib: 20 },
  });

  const html = renderWithPlacement(
    {
      placement: activePersonal,
      workers: [sampleWorker],
      specs: sampleSpecs,
      diskLimitIneffective: { dataDisk: true, systemDisk: false, reasons: ["数据目录不在 XFS 上"] },
    },
    createElement(ShadowPlacementSection, {
      agentId: "agent-1",
      shadowId: "shadow-1",
      draft,
      onChange: () => {},
    }),
  );
  expect(html).toContain("运行位置");
  expect(html).toContain("我的 Worker");
  expect(html).toContain("平台托管");
  expect(html).toContain("磁盘限额未生效");
  expect(html).toContain("数据目录不在 XFS 上");
  expect(html).toContain("释放配置");
});

test("ShadowPlacementSection renders platform mode: spec list, pending, active with disk usage, and releasing", () => {
  const emptyDraft = { ...defaultPlacementDraft(sampleSpecs), manager: "platform" as const };
  const emptyHtml = renderWithPlacement(
    { placement: null, workers: [], specs: sampleSpecs, diskLimitIneffective: null },
    createElement(ShadowPlacementSection, { agentId: "agent-1", shadowId: "shadow-1", draft: emptyDraft, onChange: () => {} }),
  );
  expect(emptyHtml).toContain('aria-label="平台托管规格"');
  expect(emptyHtml).toContain("剩 3 个");
  expect(emptyHtml).toContain("暂无余量");

  const pendingPlacement: PlacementInfo = {
    id: "pl-2",
    agentId: "agent-1",
    shadowId: "shadow-1",
    managerKind: "platform",
    workerId: null,
    specId: "spec-s",
    cpus: 2,
    memoryMib: 4096,
    dataDiskGib: 20,
    systemDiskGib: 10,
    reserved: false,
    rootAllowed: false,
    status: "pending",
    requestedByAccountId: "acc-1",
    decidedByAccountId: null,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    spec: sampleSpecs[0]!,
  };
  const pendingHtml = renderWithPlacement(
    { placement: pendingPlacement, workers: [], specs: sampleSpecs, diskLimitIneffective: null },
    createElement(ShadowPlacementSection, {
      agentId: "agent-1",
      shadowId: "shadow-1",
      draft: draftFromPlacement(pendingPlacement, sampleSpecs),
      onChange: () => {},
    }),
  );
  expect(pendingHtml).toContain("待管理员审批");
  expect(pendingHtml).toContain("撤回申请");

  const activePlacement: PlacementInfo = {
    ...pendingPlacement,
    status: "active",
    workerId: "w-platform-1",
    reserved: true,
    rootAllowed: true,
    dataDiskUsedBytes: 5 * 1024 ** 3,
  };
  const activeHtml = renderWithPlacement(
    { placement: activePlacement, workers: [], specs: sampleSpecs, diskLimitIneffective: null },
    createElement(ShadowPlacementSection, {
      agentId: "agent-1",
      shadowId: "shadow-1",
      draft: draftFromPlacement(activePlacement, sampleSpecs),
      onChange: () => {},
    }),
  );
  expect(activeHtml).toContain("已开通 · S");
  expect(activeHtml).toContain("w-platform-1");
  expect(activeHtml).toContain("允许 Root");
  expect(activeHtml).toContain("5.0G / 20G");
  expect(activeHtml).toContain("释放托管容器");
  expect(activeHtml).toContain("释放平台托管容器后可切回我的 Worker");

  const releasingHtml = renderWithPlacement(
    { placement: { ...activePlacement, status: "releasing" }, workers: [], specs: sampleSpecs, diskLimitIneffective: null },
    createElement(ShadowPlacementSection, {
      agentId: "agent-1",
      shadowId: "shadow-1",
      draft: { ...defaultPlacementDraft(sampleSpecs), manager: "platform" },
      onChange: () => {},
    }),
  );
  expect(releasingHtml).toContain("正在释放");
});

test("WorkerCard renders capacity prompt for unregistered platform worker and isolation badges", () => {
  const client = new QueryClient();
  const platformWorker: WorkerInfo = {
    ...sampleWorker,
    workerId: "platform-node-1",
    managerKind: "platform",
    managerAccountId: null,
  };
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(WorkerCard, {
        worker: platformWorker,
        release: undefined,
        onTogglePaused: () => {},
        onEditCapacity: () => {},
        onUnbind: () => {},
      }),
    ),
  );
  expect(html).toContain("platform-node-1");
  expect(html).toContain("登记容量");
  expect(html).toContain("数据盘配额");
  expect(html).toContain("系统盘限制");
  expect(html).toContain("网络隔离");
  expect(html).toContain("数据目录不在 XFS 上");
});

test("BindWorkerDialog renders trigger for account and platform without --hosted flag", () => {
  const client = new QueryClient();
  const accountHtml = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(BindWorkerDialog, { manager: "account" })),
  );
  const platformHtml = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(BindWorkerDialog, { manager: "platform" })),
  );
  expect(accountHtml).toContain("接入我的 Worker");
  expect(platformHtml).toContain("接入平台托管 Worker");
  expect(platformHtml).not.toContain("--hosted");
});

test("ShadowCard renders placement badge, diskLimitIneffective badge, and 运行位置 button", () => {
  const html = renderToStaticMarkup(
    createElement(ShadowCard, {
      id: "shadow-1",
      name: "Luna",
      isBody: true,
      environment: {
        state: "cold",
        placement: { managerKind: "account", status: "active", workerId: "worker-a", cpus: 2, memoryMib: 4096, dataDiskGib: 20, systemDiskGib: null },
        diskLimitIneffective: { dataDisk: true, systemDisk: false, reasons: ["数据目录不在 XFS 上"] },
      },
      root: null,
      menu: null,
      onOpen: () => {},
      openBlocked: () => "暂无在线 Worker",
      onConfigureEnvironment: () => {},
    }),
  );
  expect(html).toContain("运行位置");
  expect(html).toContain("我的 Worker · worker-a");
  expect(html).toContain("磁盘限额未生效");
  expect(html).toContain("2 CPU · 4G · 20G 磁盘");
});
