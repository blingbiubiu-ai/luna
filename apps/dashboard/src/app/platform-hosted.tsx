import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { specLabel, type HostedInstance, type HostedSpec } from "@/components/hosted-container-section";
import { apiFetch } from "@/lib/api/client";

interface Readiness { dataDiskQuota: boolean; systemDiskLimit: boolean; networkIsolation: boolean; reasons: string[] }
interface HostedWorker {
  workerId: string; cpus: number; memoryMib: number; diskGib: number; systemDiskGib: number; accepting: boolean;
  allocated: { cpus: number; memoryMib: number; diskGib: number }; instances: number; connected: boolean; ready: boolean; hosted: Readiness | null;
}
interface AdminInstance extends HostedInstance { agentName: string; shadowName: string; ownerAccountId: string; createdAt: number }

const base = "/platform/hosted";
const key = ["luna", "hosted", "admin"] as const;
const gib = (mib: number) => `${Math.round(mib / 102.4) / 10}G`;

/** 托管容器: preset specs, platform Workers with capacity, and approval of owners' requests. */
export function PlatformHostedPage() {
  const client = useQueryClient();
  const specs = useQuery({ queryKey: [...key, "specs"], queryFn: ({ signal }) => apiFetch<{ specs: HostedSpec[] }>(`${base}/specs`, { signal }) });
  const workers = useQuery({ queryKey: [...key, "workers"], queryFn: ({ signal }) => apiFetch<{ workers: HostedWorker[]; candidates: { workerId: string; connected: boolean }[] }>(`${base}/workers`, { signal }), refetchInterval: 10_000 });
  const instances = useQuery({ queryKey: [...key, "instances"], queryFn: ({ signal }) => apiFetch<{ instances: AdminInstance[] }>(`${base}/instances?status=pending,active,releasing`, { signal }), refetchInterval: 10_000 });
  const [error, setError] = useState("");
  const act = useMutation({
    mutationFn: ({ path, method = "POST", body }: { path: string; method?: string; body?: unknown }) =>
      apiFetch(`${base}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    onMutate: () => setError(""),
    onError: (cause: Error) => setError(cause.message),
    onSettled: () => client.invalidateQueries({ queryKey: ["luna", "hosted"] }),
  });
  const activeSpecs = specs.data?.specs.filter(spec => spec.status === "active") ?? [];
  const pending = instances.data?.instances.filter(row => row.status === "pending") ?? [];
  const running = instances.data?.instances.filter(row => row.status !== "pending") ?? [];

  return (
    <main className="mx-auto w-full min-w-0 max-w-6xl space-y-8 p-6" data-testid="platform-hosted-page">
      <div>
        <h1 className="text-2xl font-semibold">托管容器</h1>
        <p className="mt-1 text-sm text-muted-foreground">为没有自己机器的用户提供容器。用户在分身设置里按规格申请，管理员审批后在托管 Worker 上开通；释放时清空该分身在托管 Worker 上的数据。</p>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">操作失败：{error}</p>}

      <section className="space-y-3" aria-labelledby="hosted-pending">
        <h2 id="hosted-pending" className="font-medium">待审批（{pending.length}）</h2>
        {pending.length ? <Table aria-label="待审批的托管容器"><TableHeader><TableRow>
          {["Agent / 分身", "规格", "申请时间", "操作"].map(label => <TableHead key={label}>{label}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{pending.map(row => <PendingRow key={row.id} row={row} workers={workers.data?.workers ?? []}
            onApprove={(input) => act.mutate({ path: `/instances/${row.id}/approve`, body: input })}
            onReject={() => act.mutate({ path: `/instances/${row.id}/reject` })} busy={act.isPending} />)}</TableBody></Table>
          : <p className="rounded-lg border p-4 text-sm text-muted-foreground">没有待审批的申请。</p>}
      </section>

      <section className="space-y-3" aria-labelledby="hosted-running">
        <h2 id="hosted-running" className="font-medium">已开通（{running.length}）</h2>
        {running.length ? <Table aria-label="已开通的托管容器"><TableHeader><TableRow>
          {["Agent / 分身", "规格", "托管 Worker", "Root", "状态", "操作"].map(label => <TableHead key={label}>{label}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{running.map(row => <TableRow key={row.id}>
            <TableCell>{row.agentName} / {row.shadowName}<p className="text-xs text-muted-foreground">{row.ownerAccountId}</p></TableCell>
            <TableCell>{row.status === "active" ? <SelectField aria-label="变更规格" size="sm" value={row.specId} disabled={act.isPending}
              options={[...activeSpecs, ...(activeSpecs.some(spec => spec.id === row.specId) ? [] : [row.spec])].map(spec => ({ value: spec.id, label: specLabel(spec) }))}
              onValueChange={specId => act.mutate({ path: `/instances/${row.id}/spec`, body: { specId } })} /> : specLabel(row.spec)}</TableCell>
            <TableCell className="font-mono text-xs">{row.workerId}</TableCell>
            <TableCell>{row.status === "active" ? <label className="flex items-center gap-2"><input type="checkbox" checked={row.rootAllowed} disabled={act.isPending}
              onChange={event => act.mutate({ path: `/instances/${row.id}/root`, body: { rootAllowed: event.target.checked } })} />允许</label> : row.rootAllowed ? "允许" : "—"}</TableCell>
            <TableCell>{row.status === "active" ? "运行中" : "释放中"}</TableCell>
            <TableCell>{row.status === "active" && <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => {
              if (confirm(`释放 ${row.agentName} / ${row.shadowName} 的托管容器？该分身在托管 Worker 上的数据将被永久删除。`)) act.mutate({ path: `/instances/${row.id}/release` });
            }}>释放</Button>}</TableCell>
          </TableRow>)}</TableBody></Table>
          : <p className="rounded-lg border p-4 text-sm text-muted-foreground">还没有开通的托管容器。</p>}
      </section>

      <section className="space-y-3" aria-labelledby="hosted-workers">
        <h2 id="hosted-workers" className="font-medium">托管 Worker</h2>
        <p className="text-sm text-muted-foreground">先在「Workers」页把以 <code>luna worker init --hosted</code> 初始化的 Worker 绑定到你的账号，再在这里登记可分配的容量。登记后它不再服务你自己的 Agent。磁盘容量按每个实例「数据盘 + 系统盘上限」计算。</p>
        {workers.data?.workers.length ? <Table aria-label="托管 Worker"><TableHeader><TableRow>
          {["Worker", "连接", "已分配 / 可分配", "保障", "接受新实例", "操作"].map(label => <TableHead key={label}>{label}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{workers.data.workers.map(worker => <TableRow key={worker.workerId}>
            <TableCell className="font-mono text-xs">{worker.workerId}<p className="font-sans text-muted-foreground">{worker.instances} 个实例 · 系统盘 {worker.systemDiskGib}G</p></TableCell>
            <TableCell>{worker.connected ? worker.ready ? "在线" : "未就绪" : "离线"}</TableCell>
            <TableCell className="text-xs">CPU {worker.allocated.cpus} / {worker.cpus}<br />内存 {gib(worker.allocated.memoryMib)} / {gib(worker.memoryMib)}<br />磁盘 {worker.allocated.diskGib}G / {worker.diskGib}G</TableCell>
            <TableCell className="max-w-72 whitespace-normal text-xs"><ReadinessView readiness={worker.hosted} connected={worker.connected} /></TableCell>
            <TableCell><input type="checkbox" aria-label="接受新实例" checked={worker.accepting} disabled={act.isPending}
              onChange={event => act.mutate({ path: `/workers/${worker.workerId}`, method: "PATCH", body: { accepting: event.target.checked } })} /></TableCell>
            <TableCell>{worker.instances === 0 && <Button size="sm" variant="outline" disabled={act.isPending}
              onClick={() => act.mutate({ path: `/workers/${worker.workerId}`, method: "DELETE" })}>移除</Button>}</TableCell>
          </TableRow>)}</TableBody></Table> : <p className="rounded-lg border p-4 text-sm text-muted-foreground">还没有托管 Worker。</p>}
        <RegisterWorker candidates={workers.data?.candidates ?? []} busy={act.isPending}
          onRegister={(workerId, body) => act.mutate({ path: `/workers/${workerId}`, body })} />
      </section>

      <section className="space-y-3" aria-labelledby="hosted-specs">
        <h2 id="hosted-specs" className="font-medium">规格</h2>
        <p className="text-sm text-muted-foreground">有实例在用的规格不能修改大小，可停用后新建。</p>
        {specs.data?.specs.length ? <Table aria-label="托管容器规格"><TableHeader><TableRow>
          {["规格", "状态", "操作"].map(label => <TableHead key={label}>{label}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{specs.data.specs.map(spec => <TableRow key={spec.id}>
            <TableCell>{specLabel(spec)}</TableCell><TableCell>{spec.status === "active" ? "可申请" : "已停用"}</TableCell>
            <TableCell><Button size="sm" variant="outline" disabled={act.isPending}
              onClick={() => act.mutate({ path: `/specs/${spec.id}`, method: "PATCH", body: { status: spec.status === "active" ? "disabled" : "active" } })}>
              {spec.status === "active" ? "停用" : "启用"}</Button></TableCell>
          </TableRow>)}</TableBody></Table> : <p className="rounded-lg border p-4 text-sm text-muted-foreground">还没有规格。</p>}
        <CreateSpec busy={act.isPending} onCreate={body => act.mutate({ path: "/specs", body })} />
      </section>
    </main>
  );
}

function ReadinessView({ readiness, connected }: { readiness: Readiness | null; connected: boolean }) {
  if (!connected) return <span className="text-muted-foreground">离线，状态未知</span>;
  if (!readiness) return <span className="text-destructive">未以托管模式运行（luna worker init --hosted）</span>;
  return <>
    <p>{readiness.dataDiskQuota ? "数据盘配额已强制" : "磁盘配额未强制"} · {readiness.systemDiskLimit ? "系统盘已限制" : "系统盘未限制"} · {readiness.networkIsolation ? "网络已隔离" : "网络未隔离"}</p>
    {readiness.reasons.map(reason => <p key={reason} className="text-muted-foreground">{reason}</p>)}
  </>;
}

function PendingRow({ row, workers, onApprove, onReject, busy }: { row: AdminInstance; workers: HostedWorker[]; busy: boolean;
  onApprove(input: { rootAllowed: boolean; workerId?: string }): void; onReject(): void }) {
  const [rootAllowed, setRoot] = useState(false);
  const [workerId, setWorker] = useState("");
  return <TableRow>
    <TableCell>{row.agentName} / {row.shadowName}<p className="text-xs text-muted-foreground">{row.ownerAccountId}</p></TableCell>
    <TableCell>{specLabel(row.spec)}</TableCell>
    <TableCell className="text-xs">{new Date(row.createdAt).toLocaleString()}</TableCell>
    <TableCell><div className="flex flex-wrap items-center gap-2">
      <SelectField aria-label="托管 Worker" size="sm" value={workerId} placeholder="自动选择 Worker"
        options={[{ value: "", label: "自动选择 Worker" }, ...workers.filter(worker => worker.accepting).map(worker => ({ value: worker.workerId, label: worker.workerId }))]}
        onValueChange={setWorker} />
      <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={rootAllowed} onChange={event => setRoot(event.target.checked)} />允许 Root</label>
      <Button size="sm" disabled={busy} onClick={() => onApprove({ rootAllowed, ...(workerId ? { workerId } : {}) })}>批准</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={onReject}>拒绝</Button>
    </div></TableCell>
  </TableRow>;
}

function CreateSpec({ busy, onCreate }: { busy: boolean; onCreate(body: { name: string; cpus: number; memoryMib: number; diskGib: number }): void }) {
  const [form, setForm] = useState({ name: "", cpus: "2", memoryGib: "4", diskGib: "20" });
  function submit(event: FormEvent) {
    event.preventDefault();
    onCreate({ name: form.name.trim(), cpus: Number(form.cpus), memoryMib: Math.round(Number(form.memoryGib) * 1024), diskGib: Number(form.diskGib) });
    setForm({ ...form, name: "" });
  }
  return <form className="flex flex-wrap items-end gap-3 rounded-lg border p-3 text-sm" onSubmit={submit} aria-label="新建规格">
    <label className="space-y-1">名称<Input required maxLength={64} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="如 S" /></label>
    <label className="w-24 space-y-1">CPU 核<Input required type="number" min="0.5" step="0.5" value={form.cpus} onChange={e => setForm({ ...form, cpus: e.target.value })} /></label>
    <label className="w-28 space-y-1">内存 (G)<Input required type="number" min="0.5" step="0.5" value={form.memoryGib} onChange={e => setForm({ ...form, memoryGib: e.target.value })} /></label>
    <label className="w-28 space-y-1">数据盘 (G)<Input required type="number" min="1" step="1" value={form.diskGib} onChange={e => setForm({ ...form, diskGib: e.target.value })} /></label>
    <Button type="submit" disabled={busy}>新建规格</Button>
  </form>;
}

function RegisterWorker({ candidates, busy, onRegister }: { candidates: { workerId: string; connected: boolean }[]; busy: boolean;
  onRegister(workerId: string, body: { cpus: number; memoryMib: number; diskGib: number; systemDiskGib: number }): void }) {
  const [form, setForm] = useState({ workerId: "", cpus: "8", memoryGib: "32", diskGib: "500", systemDiskGib: "20" });
  if (!candidates.length) return <p className="text-xs text-muted-foreground">你的账号下没有可登记的 Worker。</p>;
  function submit(event: FormEvent) {
    event.preventDefault();
    onRegister(form.workerId, { cpus: Number(form.cpus), memoryMib: Math.round(Number(form.memoryGib) * 1024), diskGib: Number(form.diskGib), systemDiskGib: Number(form.systemDiskGib) });
  }
  return <form className="flex flex-wrap items-end gap-3 rounded-lg border p-3 text-sm" onSubmit={submit} aria-label="登记托管 Worker">
    <label className="space-y-1">Worker<SelectField aria-label="登记的 Worker" size="sm" value={form.workerId} placeholder="选择 Worker"
      options={candidates.map(worker => ({ value: worker.workerId, label: `${worker.workerId}${worker.connected ? "" : " · 离线"}` }))}
      onValueChange={workerId => setForm({ ...form, workerId })} /></label>
    <label className="w-24 space-y-1">可分配 CPU<Input required type="number" min="1" value={form.cpus} onChange={e => setForm({ ...form, cpus: e.target.value })} /></label>
    <label className="w-28 space-y-1">内存 (G)<Input required type="number" min="1" value={form.memoryGib} onChange={e => setForm({ ...form, memoryGib: e.target.value })} /></label>
    <label className="w-28 space-y-1">磁盘 (G)<Input required type="number" min="1" value={form.diskGib} onChange={e => setForm({ ...form, diskGib: e.target.value })} /></label>
    <label className="w-32 space-y-1">每实例系统盘 (G)<Input required type="number" min="1" value={form.systemDiskGib} onChange={e => setForm({ ...form, systemDiskGib: e.target.value })} /></label>
    <Button type="submit" disabled={busy || !form.workerId}>登记</Button>
  </form>;
}
