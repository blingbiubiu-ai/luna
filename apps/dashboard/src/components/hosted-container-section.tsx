import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { apiFetch } from "@/lib/api/client";

export interface HostedSpec { id: string; name: string; cpus: number; memoryMib: number; diskGib: number; status: "active" | "disabled" }
export interface HostedInstance {
  id: string; status: "pending" | "active" | "releasing" | "released" | "rejected"; specId: string; workerId: string | null;
  rootAllowed: boolean; spec: HostedSpec;
}

export function specLabel(spec: Pick<HostedSpec, "name" | "cpus" | "memoryMib" | "diskGib">): string {
  const memory = spec.memoryMib % 1024 === 0 ? `${spec.memoryMib / 1024}G` : `${spec.memoryMib}M`;
  return `${spec.name} · ${spec.cpus} 核 / ${memory} 内存 / ${spec.diskGib}G 磁盘`;
}

export const hostedShadowKey = (agentId: string, shadowId: string) => ["luna", "hosted", agentId, shadowId] as const;

/**
 * A Shadow's hosted container: request one with a preset spec, follow approval, or release it.
 * Actions apply immediately; releasing deletes the Shadow's files on the hosted Worker.
 */
export function HostedContainerSection({ agentId, shadowId, disabled }: { agentId: string; shadowId: string; disabled?: boolean }) {
  const client = useQueryClient();
  const path = `/agents/${encodeURIComponent(agentId)}/shadows/${encodeURIComponent(shadowId)}/hosted`;
  const key = hostedShadowKey(agentId, shadowId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => apiFetch<{ instance: HostedInstance | null; specs: HostedSpec[] }>(path, { signal }) });
  const [specId, setSpecId] = useState("");
  const refresh = () => client.invalidateQueries({ queryKey: ["luna", "hosted"] });
  const request = useMutation({ mutationFn: (id: string) => apiFetch(path, { method: "POST", body: JSON.stringify({ specId: id }) }), onSuccess: refresh });
  const release = useMutation({ mutationFn: () => apiFetch(path, { method: "DELETE" }), onSuccess: refresh });
  if (query.isPending) return <p className="text-sm text-muted-foreground">正在加载托管容器…</p>;
  if (query.isError) return <p role="alert" className="text-sm text-destructive">无法加载托管容器。</p>;
  const { instance, specs } = query.data;
  const error = request.error ?? release.error;
  return (
    <section className="space-y-2 rounded-lg border p-3 text-sm" data-testid="hosted-container-section">
      <h3 className="font-medium">托管容器</h3>
      {!instance && (specs.length ? <>
        <p className="text-xs text-muted-foreground">没有自己的机器时，可申请平台提供的容器，管理员审批后此分身改在托管容器中运行。</p>
        <div className="flex flex-wrap items-center gap-2">
          <SelectField aria-label="托管容器规格" size="sm" value={specId} placeholder="选择规格" disabled={disabled}
            options={specs.map(spec => ({ value: spec.id, label: specLabel(spec) }))} onValueChange={setSpecId} />
          <Button type="button" size="sm" variant="outline" disabled={disabled || !specId || request.isPending} onClick={() => request.mutate(specId)}>申请</Button>
        </div>
      </> : <p className="text-xs text-muted-foreground">平台暂未提供托管容器规格。</p>)}
      {instance?.status === "pending" && <div className="flex flex-wrap items-center gap-2">
        <span>待管理员审批 · {specLabel(instance.spec)}</span>
        <Button type="button" size="sm" variant="outline" disabled={disabled || release.isPending} onClick={() => release.mutate()}>撤回申请</Button>
      </div>}
      {instance?.status === "active" && <div className="space-y-2">
        <p>已开通 · {specLabel(instance.spec)}{instance.rootAllowed ? " · 允许 Root" : ""}</p>
        <p className="text-xs text-muted-foreground">分身固定在托管容器中运行，Worker 分流规则在释放前不可修改。</p>
        <Button type="button" size="sm" variant="outline" disabled={disabled || release.isPending} onClick={() => {
          if (confirm("释放后，托管容器中此分身的文件（HOME、登录状态、安装的软件）将被永久删除，分身改回自动分流。确认释放？")) release.mutate();
        }}>释放托管容器</Button>
      </div>}
      {instance?.status === "releasing" && <p>正在释放：等待任务结束后清理托管容器中的数据。</p>}
      {error && <p role="alert" className="text-xs text-destructive">操作失败：{error.message}</p>}
    </section>
  );
}

/** Whether the Shadow currently runs in an active hosted container (routing is fixed then). */
export function useHostedActive(agentId: string, shadowId: string | undefined): boolean {
  const query = useQuery({
    queryKey: hostedShadowKey(agentId, shadowId ?? ""), enabled: Boolean(shadowId),
    queryFn: ({ signal }) => apiFetch<{ instance: HostedInstance | null }>(`/agents/${encodeURIComponent(agentId)}/shadows/${encodeURIComponent(shadowId!)}/hosted`, { signal }),
  });
  return query.data?.instance?.status === "active";
}
