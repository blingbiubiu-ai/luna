import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  HostedContainerSection,
  ShadowEnvironmentSection,
  hostedShadowKey,
  hostedSpecsKey,
  type HostedInstance,
  type HostedSpec,
} from "../src/components/hosted-container-section";
import { ShadowCard } from "../src/components/shadow-card";
import { WorkerRoutingFields } from "../src/components/worker-routing-fields";

test("Worker routing exposes automatic and bound choices with switch and unavailable-node guidance", () => {
  const props = {
    workerId: "worker-a",
    workers: [{ workerId: "worker-a", label: "worker-a · 暂停接单", status: "paused" as const }],
    disabled: false,
    onModeChange: () => {},
    onWorkerChange: () => {},
  };
  const automatic = renderToStaticMarkup(createElement(WorkerRoutingFields, { ...props, mode: "automatic" }));
  expect(automatic).toContain("自动分流");
  expect(automatic).not.toContain('aria-label="绑定 Worker"');

  const bound = renderToStaticMarkup(createElement(WorkerRoutingFields, { ...props, mode: "bound" }));
  expect(bound).toContain('aria-label="绑定 Worker"');
  expect(bound).toContain("暂停接单");
  expect(bound).toContain("该节点已暂停接单");
  expect(bound).toContain("下一次执行");
  expect(bound).toContain("重建上下文");
});

test("Worker routing guides users with zero workers toward hosted containers", () => {
  const html = renderToStaticMarkup(
    createElement(WorkerRoutingFields, {
      mode: "automatic",
      workerId: "",
      workers: [],
      disabled: false,
      onModeChange: () => {},
      onWorkerChange: () => {},
      onSwitchToHosted: () => {},
    }),
  );
  expect(html).toContain("当前账号尚未绑定自有 Worker");
  expect(html).toContain("改用托管容器");
});

function renderWithHostedData(
  data: { instance: HostedInstance | null; specs: HostedSpec[] },
  element: ReturnType<typeof createElement>,
) {
  const client = new QueryClient();
  client.setQueryData(hostedShadowKey("agent-1", "shadow-1"), data);
  client.setQueryData(hostedSpecsKey("agent-1"), { specs: data.specs });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
}

const sampleSpecs: HostedSpec[] = [
  { id: "spec-s", name: "S", cpus: 2, memoryMib: 4096, diskGib: 20, status: "active" },
  { id: "spec-m", name: "M", cpus: 4, memoryMib: 8192, diskGib: 50, status: "active" },
];

test("HostedContainerSection renders spec cards, pending approval, active metrics, and releasing state", () => {
  const empty = renderWithHostedData(
    { instance: null, specs: sampleSpecs },
    createElement(HostedContainerSection, { agentId: "agent-1", shadowId: "shadow-1" }),
  );
  expect(empty).toContain('aria-label="托管容器规格"');
  expect(empty).toContain("2 核 CPU · 4G 内存 · 20G 磁盘");
  expect(empty).toContain("申请托管容器");
  expect(empty).toContain("点击后直接提交审批");

  const pending = renderWithHostedData(
    {
      instance: { id: "inst-1", status: "pending", specId: "spec-s", workerId: null, rootAllowed: false, spec: sampleSpecs[0]! },
      specs: sampleSpecs,
    },
    createElement(HostedContainerSection, { agentId: "agent-1", shadowId: "shadow-1" }),
  );
  expect(pending).toContain("待管理员审批");
  expect(pending).toContain("撤回申请");

  const active = renderWithHostedData(
    {
      instance: { id: "inst-1", status: "active", specId: "spec-s", workerId: "w-hosted", rootAllowed: true, spec: sampleSpecs[0]! },
      specs: sampleSpecs,
    },
    createElement(HostedContainerSection, { agentId: "agent-1", shadowId: "shadow-1" }),
  );
  expect(active).toContain("已开通 · S");
  expect(active).toContain("允许 Root");
  expect(active).toContain("释放托管容器");

  const releasing = renderWithHostedData(
    {
      instance: { id: "inst-1", status: "releasing", specId: "spec-s", workerId: "w-hosted", rootAllowed: false, spec: sampleSpecs[0]! },
      specs: sampleSpecs,
    },
    createElement(HostedContainerSection, { agentId: "agent-1", shadowId: "shadow-1" }),
  );
  expect(releasing).toContain("正在释放");
});

test("ShadowEnvironmentSection enforces two-way choice between own Worker and hosted container", () => {
  const activeHtml = renderWithHostedData(
    {
      instance: { id: "inst-1", status: "active", specId: "spec-s", workerId: "w-hosted", rootAllowed: false, spec: sampleSpecs[0]! },
      specs: sampleSpecs,
    },
    createElement(ShadowEnvironmentSection, {
      agentId: "agent-1",
      shadowId: "shadow-1",
      envKind: "worker",
      onEnvKindChange: () => {},
      hostedSpecId: "spec-s",
      onHostedSpecChange: () => {},
      routingMode: "automatic",
      boundWorkerId: "",
      workers: [],
      workerDisabled: false,
      hostedDisabled: false,
      onRoutingModeChange: () => {},
      onBoundWorkerChange: () => {},
    }),
  );
  expect(activeHtml).toContain('aria-label="运行环境"');
  expect(activeHtml).toContain("释放托管容器后可切回自有 Worker");
  expect(activeHtml).toContain("已开通 · S");

  const workerHtml = renderWithHostedData(
    { instance: null, specs: sampleSpecs },
    createElement(ShadowEnvironmentSection, {
      agentId: "agent-1",
      shadowId: "shadow-1",
      envKind: "worker",
      onEnvKindChange: () => {},
      hostedSpecId: "spec-s",
      onHostedSpecChange: () => {},
      routingMode: "bound",
      boundWorkerId: "worker-1",
      workers: [{ workerId: "worker-1", label: "worker-1 · 在线", status: "online" }],
      workerDisabled: false,
      hostedDisabled: false,
      onRoutingModeChange: () => {},
      onBoundWorkerChange: () => {},
    }),
  );
  expect(workerHtml).toContain('aria-label="绑定 Worker"');

  const creationHostedHtml = renderWithHostedData(
    { instance: null, specs: sampleSpecs },
    createElement(ShadowEnvironmentSection, {
      agentId: "agent-1",
      envKind: "hosted",
      onEnvKindChange: () => {},
      hostedSpecId: "spec-s",
      onHostedSpecChange: () => {},
      routingMode: "automatic",
      boundWorkerId: "",
      workers: [],
      workerDisabled: false,
      hostedDisabled: false,
      onRoutingModeChange: () => {},
      onBoundWorkerChange: () => {},
    }),
  );
  expect(creationHostedHtml).toContain('aria-label="托管容器规格"');
  expect(creationHostedHtml).toContain("提交后需管理员审批");
});

test("ShadowCard renders direct 设置容器 button when onConfigureEnvironment is provided", () => {
  const html = renderToStaticMarkup(
    createElement(ShadowCard, {
      id: "shadow-1",
      name: "Luna",
      isBody: true,
      environment: { state: "cold" },
      root: null,
      menu: null,
      onOpen: () => {},
      openBlocked: () => "暂无在线 Worker",
      onConfigureEnvironment: () => {},
    }),
  );
  expect(html).toContain("设置容器");
});
