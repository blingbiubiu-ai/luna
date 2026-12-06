import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { BindWorkerDialog } from "../src/components/bind-worker-dialog";
import { ShadowCard } from "../src/components/shadow-card";
import {
  buildPlacementPayload,
  defaultPlacementDraft,
  draftFromPlacement,
  isPlacementDraftValid,
  ReleaseConfirmationBody,
  ShadowPlacementSection,
  type ShadowPlacementDraft,
} from "../src/components/shadow-placement-section";
import { AlertDialog } from "../src/components/ui/alert-dialog";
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

async function withDom(fn: (ctx: { document: Document; container: HTMLElement }) => Promise<void> | void) {
  const { window, document } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(globalThis, {
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    getComputedStyle: window.getComputedStyle ?? (() => ({ getPropertyValue: () => "", animationName: "none" })),
    MutationObserver: window.MutationObserver ?? class { observe() {} disconnect() {} takeRecords() { return []; } },
  });

  const container = document.getElementById("root") as unknown as HTMLElement;
  try {
    await fn({ document: document as unknown as Document, container });
  } finally {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
    Object.assign(globalThis, {
      window: prev.window,
      document: prev.document,
      Element: prev.Element,
      HTMLElement: prev.HTMLElement,
      Node: prev.Node,
      Event: prev.Event,
      MouseEvent: prev.MouseEvent,
      getComputedStyle: prev.getComputedStyle,
      MutationObserver: prev.MutationObserver,
    });
  }
}

test("ShadowPlacementSection renders three-part layout, soft source dual cards, and legacy specId mapped to custom", () => {
  const activePersonal: PlacementInfo = {
    id: "pl-1",
    agentId: "agent-1",
    shadowId: "shadow-1",
    managerKind: "account",
    workerId: "worker-a",
    specId: "spec-s",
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
  expect(draft.customCpus).toBe("2");
  expect(draft.customMemoryGib).toBe("4");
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
  // Part 1: Live Status Summary bar
  expect(html).toContain("当前运行：我的 Worker · worker-a");
  // Part 2: Source Dual Cards
  expect(html).toContain("我的 Worker");
  expect(html).toContain("1/1 在线");
  expect(html).toContain("自有节点 · 即时生效 · 释放保留文件");
  expect(html).toContain("平台托管");
  expect(html).toContain("1 档可用");
  expect(html).toContain("平台算力 · 需审批 · 独享配额");
  // Part 3: Personal config (auto-expanded because custom, no 选择规格)
  expect(html).toContain("资源限额 · 自定义（2 核 / 4G / 20G 数据盘）");
  expect(html).toContain("2核 4G");
  expect(html).toContain("4核 8G");
  expect(html).not.toContain("选择规格");
  expect(html).toContain("磁盘限额未生效");
  expect(html).toContain("数据目录不在 XFS 上");
  expect(html).toContain("释放配置");
});

test("ShadowPlacementSection collapses personal limits by default, expands on click, and supports quick-fill chips", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(shadowPlacementQueryKey("agent-1", "shadow-1"), {
    placement: null,
    workers: [sampleWorker],
    specs: sampleSpecs,
    diskLimitIneffective: null,
  } satisfies ShadowPlacementResponse);

  let latestDraft: ShadowPlacementDraft = defaultPlacementDraft(sampleSpecs);

  function Harness() {
    const [draft, setDraft] = useState<ShadowPlacementDraft>(() => defaultPlacementDraft(sampleSpecs));
    latestDraft = draft;
    return createElement(
      QueryClientProvider,
      { client },
      createElement(ShadowPlacementSection, {
        agentId: "agent-1",
        shadowId: "shadow-1",
        draft,
        onChange: setDraft,
      }),
    );
  }

  await withDom(async ({ container }) => {
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(Harness));
    });

    // Collapsed by default when limitMode === "default"
    expect(container.textContent).toContain("当前运行：我的 Worker · 自动调度");
    expect(container.textContent).toContain("默认限额");
    expect(container.textContent).toContain("资源限额 · 默认（不单独限制配额）");
    expect(container.textContent).toContain("调整");
    expect(container.textContent).not.toContain("CPU（核）");
    expect(container.textContent).not.toContain("选择规格");

    // Click 调整 to expand
    const toggleBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("调整"));
    expect(toggleBtn).toBeTruthy();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(container.textContent).toContain("收起");
    expect(container.textContent).toContain("自定义");
    expect(container.textContent).not.toContain("选择规格");

    // Switch to 自定义
    const customBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.trim() === "自定义");
    expect(customBtn).toBeTruthy();
    await act(async () => {
      customBtn!.click();
    });
    expect(latestDraft.limitMode).toBe("custom");
    expect(container.textContent).toContain("2核 4G");
    expect(container.textContent).toContain("4核 8G");

    // Click 4核 8G preset chip
    const preset4x8 = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.trim() === "4核 8G");
    expect(preset4x8).toBeTruthy();
    await act(async () => {
      preset4x8!.click();
    });
    expect(latestDraft.customCpus).toBe("4");
    expect(latestDraft.customMemoryGib).toBe("8");
    expect(container.textContent).toContain("资源限额 · 自定义（4 核 / 8G）");

    // Click 2核 4G preset chip
    const preset2x4 = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.trim() === "2核 4G");
    expect(preset2x4).toBeTruthy();
    await act(async () => {
      preset2x4!.click();
    });
    expect(latestDraft.customCpus).toBe("2");
    expect(latestDraft.customMemoryGib).toBe("4");

    await act(async () => {
      root.unmount();
    });
  });
});

test("ShadowPlacementSection shows live client-side disk warning on non-XFS personal worker before saving", () => {
  const unsavedCustomDraft: ShadowPlacementDraft = {
    ...defaultPlacementDraft(sampleSpecs),
    manager: "account",
    routingMode: "bound",
    workerId: "worker-a",
    limitMode: "custom",
    customCpus: "4",
    customMemoryGib: "8",
    customDataDiskGib: "30",
    customSystemDiskGib: "",
  };

  // Note: server diskLimitIneffective is null (not yet saved), yet warning appears live!
  const html = renderWithPlacement(
    {
      placement: null,
      workers: [sampleWorker],
      specs: sampleSpecs,
      diskLimitIneffective: null,
    },
    createElement(ShadowPlacementSection, {
      agentId: "agent-1",
      shadowId: "shadow-1",
      draft: unsavedCustomDraft,
      onChange: () => {},
    }),
  );
  expect(html).toContain('data-testid="disk-limit-ineffective"');
  expect(html).toContain("磁盘限额未生效（数据盘）");
  expect(html).toContain("数据目录不在 XFS 上");
});

test("ShadowPlacementSection release dialog renders unchecked-by-default purge checkbox for personal worker", async () => {
  const confirmed: boolean[] = [];

  function ReleaseHarness() {
    const [purge, setPurge] = useState(false);
    return createElement(
      AlertDialog,
      { open: true },
      createElement(ReleaseConfirmationBody, {
        kind: "account",
        purgePersonalData: purge,
        onPurgeChange: setPurge,
        onConfirm: value => confirmed.push(value),
      }),
    );
  }

  await withDom(async ({ container }) => {
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(ReleaseHarness));
    });

    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    expect(checkbox).toBeTruthy();
    expect(checkbox!.checked).toBe(false);
    expect(container.textContent).toContain("同时清理该 Worker 上此 Shadow 的数据");

    const confirmBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.trim() === "确认释放");
    expect(confirmBtn).toBeTruthy();

    // Unchecked by default -> confirms with purge=false
    await act(async () => {
      confirmBtn!.click();
    });
    expect(confirmed).toEqual([false]);

    // Check the purge checkbox -> confirms with purge=true
    await act(async () => {
      checkbox!.checked = true;
      checkbox!.click();
    });
    expect(checkbox!.checked).toBe(true);
    await act(async () => {
      confirmBtn!.click();
    });
    expect(confirmed).toEqual([false, true]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("ShadowPlacementSection renders platform mode: spec list, pending, active with disk usage, and releasing", () => {
  const emptyDraft = { ...defaultPlacementDraft(sampleSpecs), manager: "platform" as const };
  const emptyHtml = renderWithPlacement(
    { placement: null, workers: [], specs: sampleSpecs, diskLimitIneffective: null },
    createElement(ShadowPlacementSection, { agentId: "agent-1", shadowId: "shadow-1", draft: emptyDraft, onChange: () => {} }),
  );
  expect(emptyHtml).toContain("未绑定");
  expect(emptyHtml).toContain("1 档可用");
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
  expect(pendingHtml).toContain("平台托管审批中");
  expect(pendingHtml).toContain("审批中");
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
  expect(activeHtml).toContain("当前运行：平台托管 · S · w-platform-1");
  expect(activeHtml).toContain("已开通 · S");
  expect(activeHtml).toContain("w-platform-1");
  expect(activeHtml).toContain("允许 Root");
  expect(activeHtml).toContain("5.0G / 20G");
  expect(activeHtml).toContain("释放托管容器");
  expect(activeHtml).toContain("释放托管容器后可切换");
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
  expect(releasingHtml).toContain("原托管容器释放中");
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

test("ShadowCard renders placement badge, diskLimitIneffective badge, and 设置容器 button", () => {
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
  expect(html).toContain("设置容器");
  expect(html).toContain("我的 Worker · worker-a");
  expect(html).toContain("磁盘限额未生效");
  expect(html).toContain("2 CPU · 4G · 20G 磁盘");
});
