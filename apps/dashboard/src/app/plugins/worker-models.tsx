import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { accountPageHref } from "@/lib/account-pages";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Upload,
} from "lucide-react";
import { apiFetch } from "@/lib/api/client";
import { ActionDialog } from "@/components/action-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import type { DashboardModelProviderReference } from "@/lib/api/hooks";
import { cn } from "@/lib/utils";

export interface ProviderModel { id: string; name: string; contextWindow?: number; capabilities?: { tools?: boolean; reasoning?: boolean } }
export interface ModelProvider { pluginId: string; providerId: string; name: string; enabled: boolean; loginLabel: string | null }
export interface ModelWorker { workerId: string; ready: boolean; supported: boolean; paused: boolean }
/** Plugin models are served by the model gateway; it is the single source whose availability gates logins. */
export interface ModelCatalog { providers: ModelProvider[]; workers: ModelWorker[] }
const GATEWAY_SOURCE = "gateway";
export interface ModelAccount { ownerId: string; pluginId: string; providerId: string; accountId: string; credentialRevision: string; releaseSha256: string; name: string; state: string; expiresAt: number | null; models: ProviderModel[] }
export interface AccountTarget { agentId: string; pluginId: string; providerId: string; workerId: string }
/** Logins belong to the signed-in account, so one cache serves every Agent page. */
/**
 * Provider logins belong to an owner: the signed-in account, or a team when the scope is
 * `team:<id>` (any other scope, such as an Agent id, means the account). Each owner has its own cache.
 */
export function scopeTeamId(scope?: string): string | undefined {
  return scope?.startsWith("team:") ? scope.slice(5) : undefined;
}
export const modelKey = (scope?: string) => ["luna", "model-providers", scopeTeamId(scope) ?? "account"] as const;
export const accountKey = (target: AccountTarget) => [...modelKey(target.agentId), "account", target.pluginId, target.providerId, target.workerId] as const;
const endpoint = (scope: string, operation: string) => {
  const teamId = scopeTeamId(scope);
  return `/model-providers/${operation}${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`;
};
const bodyTarget = ({ pluginId, providerId }: AccountTarget) => ({ pluginId, providerId });

export function accountReference(target: AccountTarget, account?: ModelAccount | null): DashboardModelProviderReference | null {
  if (!account || account.pluginId !== target.pluginId || account.providerId !== target.providerId) return null;
  return { kind: "gateway-plugin", ...bodyTarget(target), accountId: account.accountId, credentialRevision: account.credentialRevision, releaseSha256: account.releaseSha256 };
}

export function useModelCatalog(agentId: string) {
  return useQuery({
    queryKey: [...modelKey(agentId), "providers"],
    queryFn: async ({ signal }): Promise<ModelCatalog> => {
      const result = await apiFetch<{ providers: ModelProvider[]; gateway: { available: boolean } }>(endpoint(agentId, "providers"), { signal });
      return { providers: result.providers, workers: [{ workerId: GATEWAY_SOURCE, ready: result.gateway.available, supported: true, paused: false }] };
    },
  });
}

export function useModelAccount(target: AccountTarget, enabled: boolean) {
  return useQuery({
    queryKey: accountKey(target),
    queryFn: ({ signal }) => apiFetch<{ account: ModelAccount | null }>(endpoint(target.agentId, "account"), { method: "POST", body: JSON.stringify(bodyTarget(target)), signal }),
    enabled,
  });
}

export interface ProviderSource { key: string; target: AccountTarget; provider: ModelProvider; worker: ModelWorker; account?: ModelAccount | null; reference: DashboardModelProviderReference | null; ready: boolean; loading: boolean; error: boolean }
export interface ModelSelectionHint { pluginId: string; providerId: string; model?: string }

export function resolveModelHint(agentId: string, hint: ModelSelectionHint, sources: ProviderSource[]) {
  const source = sources.find(s => s.target.agentId === agentId && s.target.pluginId === hint.pluginId && s.target.providerId === hint.providerId);
  if (!source?.ready || source.account?.state !== "ready") return null;
  const model = source.account.models.find(m => m.id === hint.model);
  const reference = accountReference(source.target, source.account);
  return model && reference ? { source, model, reference } : null;
}

export function useProviderSources(agentId: string) {
  const catalog = useModelCatalog(agentId);
  const targets = (catalog.data?.providers ?? []).filter(p => p.enabled).flatMap(provider => (catalog.data?.workers ?? []).filter(w => w.supported && w.ready && !w.paused).map(worker => ({ provider, worker, target: { agentId, pluginId: provider.pluginId, providerId: provider.providerId, workerId: worker.workerId } })));
  const accounts = useQueries({ queries: targets.map(({ target }) => ({ queryKey: accountKey(target), queryFn: ({ signal }: { signal: AbortSignal }) => apiFetch<{ account: ModelAccount | null }>(endpoint(agentId, "account"), { method: "POST", body: JSON.stringify(bodyTarget(target)), signal }) })) });
  const sources: ProviderSource[] = targets.map(({ target, provider, worker }, index) => {
    const account = accounts[index].data?.account;
    const reference = accountReference(target, account);
    return { key: `${provider.pluginId}/${provider.providerId}/${worker.workerId}`, target, provider, worker, account, reference, ready: account?.state === "ready" && !!reference, loading: accounts[index].isPending, error: accounts[index].isError };
  });
  return { catalog, sources };
}

export function ModelStatus({ good, tone, children }: { good?: boolean; tone?: "good" | "warn" | "error" | "muted"; children: ReactNode }) {
  const resolved = tone ?? (good ? "good" : "muted");
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px] font-medium",
        resolved === "good" && "bg-[#edf3e8] text-[#506b3b] dark:bg-emerald-950/60 dark:text-emerald-300",
        resolved === "warn" && "bg-amber-500/10 text-amber-700 dark:text-amber-400",
        resolved === "error" && "bg-destructive/10 text-destructive",
        resolved === "muted" && "bg-muted text-muted-foreground",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          resolved === "good" && "bg-[#7b9568] dark:bg-emerald-400",
          resolved === "warn" && "bg-amber-500",
          resolved === "error" && "bg-destructive",
          resolved === "muted" && "bg-muted-foreground/50",
        )}
      />
      {children}
    </span>
  );
}

export function ModelMark({ className }: { className?: string }) {
  return (
    <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#e9eee1] text-[#6b7e55] dark:bg-muted dark:text-foreground", className)}>
      <Sparkles className="size-4" strokeWidth={1.6} />
    </span>
  );
}

export function ModelSearch({ value, onChange, placeholder = "搜索模型名称或 ID…" }: { value: string; onChange(value: string): void; placeholder?: string }) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
      <Input aria-label="搜索可用模型" className="h-9 bg-muted/25 pl-9 text-xs shadow-none" value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} />
    </div>
  );
}

/** Opens the model page's account panel, optionally on one provider. */
export function providerAccountHref(agentId: string, source?: ProviderSource) {
  const params = { modelAccount: "1", ...(source ? { modelPlugin: source.provider.pluginId, modelProvider: source.provider.providerId } : {}) };
  const teamId = scopeTeamId(agentId);
  if (teamId) return `/teams/${encodeURIComponent(teamId)}?${new URLSearchParams({ tab: "models", ...params })}`;
  return accountPageHref("models", agentId, params);
}

export function modelConfigurationHref(agentId: string, reference: DashboardModelProviderReference, model: string) {
  const params = { addModel: model, modelPlugin: reference.pluginId, modelProvider: reference.providerId };
  const teamId = scopeTeamId(agentId);
  if (teamId) return `/teams/${encodeURIComponent(teamId)}?${new URLSearchParams({ tab: "models", ...params })}`;
  return accountPageHref("models", agentId, params);
}

function formatContextWindow(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return `${tokens}`;
}

export function ModelSourcePicker({ agentId, selected, initial, model, disabled = false, onSelect }: { agentId: string; selected?: DashboardModelProviderReference; initial?: ModelSelectionHint; model: string; disabled?: boolean; onSelect(reference: DashboardModelProviderReference | null, model: string, name?: string): void }) {
  const { catalog, sources } = useProviderSources(agentId);
  const [choice, setChoice] = useState(selected ? `${selected.pluginId}/${selected.providerId}/${GATEWAY_SOURCE}` : initial ? `${initial.pluginId}/${initial.providerId}/${GATEWAY_SOURCE}` : "");
  const [query, setQuery] = useState("");
  const applied = useRef(false);
  useEffect(() => {
    if (!initial?.model || applied.current) return;
    const result = resolveModelHint(agentId, initial, sources);
    if (result) {
      applied.current = true;
      onSelect(result.reference, result.model.id, result.model.name);
    }
  }, [agentId, initial, sources, onSelect]);

  const source = sources.find(s => s.key === choice) ?? (!choice ? sources.find(s => s.ready && s.provider.loginLabel) ?? sources.find(s => s.ready) ?? sources[0] : undefined);
  const models = source?.account?.models.filter(m => `${m.id} ${m.name}`.toLowerCase().includes(query.toLowerCase())) ?? [];

  if (catalog.isError) return <p role="alert" className="text-sm text-destructive">无法读取模型源，请刷新后重试。</p>;
  if (catalog.isPending) return <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取模型源…</div>;

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <label className="block space-y-1.5 text-xs">
          <span className="font-medium text-muted-foreground">模型账号 Provider</span>
          <SelectField
            aria-label="选择模型 Provider"
            fullWidth
            disabled={disabled || !sources.length}
            value={source?.key ?? choice}
            placeholder="选择已登录 Provider"
            onValueChange={next => {
              applied.current = true;
              setChoice(next);
              setQuery("");
              onSelect(null, "");
            }}
            options={[
              { value: "", label: sources.length ? "选择已登录 Provider" : "暂无可用 Provider" },
              ...sources.map(s => ({
                value: s.key,
                label: `${s.provider.name}${s.account?.name ? ` · ${s.account.name}` : ""}${s.ready ? "" : " · 未连接"}`,
              })),
            ]}
          />
        </label>

        {source && (
          <div className="flex items-center gap-2.5 rounded-xl border bg-[#f7f9f3] px-3.5 py-2.5 text-xs dark:bg-muted">
            <ShieldCheck className={cn("size-4 shrink-0", source.ready ? "text-[#718466] dark:text-emerald-400" : "text-muted-foreground")} />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {source.account?.name ?? (source.loading ? "读取账号中…" : "尚未连接账号")}
            </span>
            <ModelStatus good={source.ready}>{source.ready ? "已连接 · 模型网关" : "待连接"}</ModelStatus>
          </div>
        )}

        {selected && source?.reference && selected.credentialRevision !== source.reference.credentialRevision && (
          <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            此配置绑定较早的账号版本，重新选择模型将自动更新到当前账号版本。
          </p>
        )}
      </div>

      <ModelSearch value={query} onChange={setQuery} />

      {models.length > 0 && (
        <div className="grid max-h-[380px] gap-2.5 overflow-y-auto pr-0.5 sm:grid-cols-2">
          {models.map(m => {
            const active = model === m.id;
            const ctx = formatContextWindow(m.contextWindow);
            return (
              <button
                type="button"
                key={m.id}
                disabled={disabled || !source?.ready}
                aria-pressed={active}
                onClick={() => {
                  applied.current = true;
                  onSelect(source?.reference ?? null, m.id, m.name);
                }}
                className={cn(
                  "flex flex-col gap-2 rounded-xl border p-3.5 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
                  active
                    ? "border-[#81946d] bg-[#f1f5ec] shadow-2xs dark:bg-accent"
                    : "border-border bg-card hover:border-[#a3af97] hover:bg-accent/25",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="min-w-0 truncate text-[13px] font-semibold text-foreground">{m.name}</span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                      active ? "border-[#718466] bg-[#718466] text-white" : "border-muted-foreground/35",
                    )}
                  >
                    {active && <Check className="size-2.5 stroke-[3]" />}
                  </span>
                </div>
                <code className="block truncate font-mono text-[11px] text-muted-foreground">{m.id}</code>
                {(ctx || m.capabilities?.reasoning || m.capabilities?.tools) && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {ctx && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{ctx}</span>}
                    {m.capabilities?.reasoning && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">推理</span>}
                    {m.capabilities?.tools && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">工具</span>}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {(!models.length || !source?.ready) && (
        <div className="rounded-xl border border-dashed bg-muted/20 px-4 py-7 text-center text-xs text-muted-foreground">
          <p>{source?.error ? "无法读取此账号，请检查模型网关状态。" : source?.loading ? "正在读取目录…" : query ? "没有匹配的模型。" : "请先登录模型账号，再选择模型。"}</p>
          <Button variant="outline" size="xs" className="mt-3" asChild>
            <a href={providerAccountHref(agentId, source)}>前往登录<ArrowUpRight className="size-3" /></a>
          </Button>
        </div>
      )}
    </div>
  );
}

export function ModelAccountSidebar({ agentId, sources, onAdd }: { agentId: string; sources: ProviderSource[]; onAdd(source: ProviderSource): void }) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Link2 className="size-3.5 text-muted-foreground" />
          模型账号
        </h3>
        <a
          href={providerAccountHref(agentId)}
          className="inline-flex items-center gap-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          管理账号
          <ArrowUpRight className="size-3" />
        </a>
      </div>

      {sources.length > 0 ? (
        <div className="space-y-2.5">
          {sources.map(source => (
            <div key={source.key} className="space-y-2 rounded-lg border bg-muted/25 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs font-medium text-foreground">{source.provider.name}</span>
                <ModelStatus good={source.ready}>{source.ready ? "已连接" : "未连接"}</ModelStatus>
              </div>
              <p className="truncate text-[11px] text-muted-foreground">
                {source.account?.name ?? (source.loading ? "读取账号中…" : "尚未连接账号")}
              </p>
              <div className="flex items-center justify-between border-t border-border/60 pt-2 text-[11px]">
                <span className="text-muted-foreground">{source.account?.models.length ?? 0} 个可用模型</span>
                {source.ready ? (
                  <button
                    type="button"
                    className="font-medium text-foreground transition-colors hover:text-primary"
                    onClick={() => onAdd(source)}
                  >
                    + 添加模型
                  </button>
                ) : (
                  <a href={providerAccountHref(agentId, source)} className="font-medium text-foreground underline underline-offset-2">
                    去登录
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-dashed bg-muted/20 px-3 py-4 text-xs leading-5 text-muted-foreground">
          暂无可用的模型 Provider。平台提供后，登录账号即可免 API Key 直接选用模型。
        </div>
      )}

      <p className="mt-3 flex items-start gap-2 border-t border-border/60 pt-3 text-[11px] leading-5 text-muted-foreground">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span>Provider 模型经模型网关调用，无需手动填写 API Key。</span>
      </p>
    </div>
  );
}

export function ProviderDirectory({ sources, onAdd }: { sources: ProviderSource[]; onAdd(source: ProviderSource, model: ProviderModel): void }) {
  const [choice, setChoice] = useState("");
  const [query, setQuery] = useState("");
  const source = sources.find(s => s.key === choice) ?? sources.find(s => s.ready && s.provider.loginLabel) ?? sources[0];
  const models = source?.account?.models.filter(m => `${m.id} ${m.name}`.toLowerCase().includes(query.toLowerCase())) ?? [];

  return (
    <div className="space-y-4 pt-4">
      {sources.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {sources.map(s => (
            <button
              type="button"
              key={s.key}
              aria-pressed={s.key === source?.key}
              onClick={() => setChoice(s.key)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                s.key === source?.key
                  ? "border-foreground bg-foreground text-background"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}
            >
              <span className={cn("size-1.5 rounded-full", s.ready ? "bg-emerald-500" : "bg-muted-foreground/50")} />
              {s.provider.name}
            </button>
          ))}
        </div>
      )}

      <ModelSearch value={query} onChange={setQuery} />

      {models.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {models.map(m => {
            const ctx = formatContextWindow(m.contextWindow);
            return (
              <div key={m.id} className="flex flex-col justify-between gap-3 rounded-xl border bg-card p-4 transition-colors hover:border-foreground/20">
                <div className="flex items-start gap-3">
                  <ModelMark className="size-8 rounded-lg" />
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-[13px] font-semibold text-foreground">{m.name}</h3>
                    <code className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">{m.id}</code>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{source.provider.name}</span>
                    {ctx && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">{ctx}</span>}
                  </div>
                  <Button size="xs" variant="outline" disabled={!source.ready} onClick={() => onAdd(source, m)}>
                    添加配置
                    <ArrowUpRight className="size-3" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed bg-muted/20 py-10 text-center text-xs text-muted-foreground">
          {source?.loading ? "正在读取模型目录…" : query ? "没有匹配的模型。" : "登录模型账号后，可用模型会显示在这里。"}
        </div>
      )}
    </div>
  );
}

/** Account management is shared by plugin details and the authorization return page. */
export function WorkerModels({ agentId, pluginId, onSelect, selected, model, onUseModel, view = "overview" }: { agentId: string; pluginId?: string; selected?: DashboardModelProviderReference; model?: string; onSelect?(reference: DashboardModelProviderReference | null, model: string): void; onUseModel?(reference: DashboardModelProviderReference, model: string): Promise<unknown>; view?: "overview" | "directory" | "embedded" }) {
  if (onSelect) return <ModelSourcePicker agentId={agentId} selected={selected} model={model ?? ""} onSelect={onSelect} />;
  return <AccountWorkspace key={`${agentId}/${pluginId ?? "all"}`} {...{ agentId, pluginId, onUseModel, view }} />;
}

function AccountWorkspace({ agentId, pluginId, onUseModel, view }: { agentId: string; pluginId?: string; onUseModel?: (reference: DashboardModelProviderReference, model: string) => Promise<unknown>; view: string }) {
  const catalog = useModelCatalog(agentId);
  const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const [choice, setChoice] = useState(params.get("modelPlugin") && params.get("modelProvider") ? `${params.get("modelPlugin")}/${params.get("modelProvider")}` : "");
  const providers = catalog.data?.providers.filter(p => !pluginId || p.pluginId === pluginId) ?? [];
  const provider = providers.find(p => `${p.pluginId}/${p.providerId}` === choice) ?? (!choice ? providers.find(p => p.loginLabel) ?? providers[0] : undefined);
  const gateway = catalog.data?.workers.find(w => w.ready && w.supported && !w.paused);

  if (catalog.isError) return <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-xs text-destructive">无法读取模型源，请刷新重试。</p>;
  if (catalog.isPending) return <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取模型源…</div>;
  if (!providers.length) return null;

  return (
    <div className="space-y-4">
      {(providers.length > 1 || view === "embedded") && (
        <label className="block max-w-sm space-y-1.5 text-xs">
          <span className="font-medium text-muted-foreground">模型 Provider</span>
          <SelectField
            aria-label="模型 Provider"
            fullWidth
            value={provider ? `${provider.pluginId}/${provider.providerId}` : choice}
            onValueChange={setChoice}
            options={providers.map(p => ({ value: `${p.pluginId}/${p.providerId}`, label: p.name }))}
          />
        </label>
      )}
      {provider && gateway ? (
        <WorkerAccount
          key={`${agentId}/${provider.pluginId}/${provider.providerId}/${gateway.workerId}`}
          agentId={agentId}
          provider={provider}
          worker={gateway}
          onUseModel={onUseModel}
          view={view}
        />
      ) : (
        <div className="flex items-center gap-3 rounded-xl border border-dashed bg-muted/20 p-5 text-xs text-muted-foreground">
          <Server className="size-4 shrink-0" />
          <span>模型网关未运行，请联系平台管理员启动后再登录账号。</span>
        </div>
      )}
    </div>
  );
}

function WorkerAccount({ agentId, provider, worker, onUseModel, view }: { agentId: string; provider: ModelProvider; worker: ModelWorker; onUseModel?: (reference: DashboardModelProviderReference, model: string) => Promise<unknown>; view: string }) {
  const client = useQueryClient();
  const target = { agentId, pluginId: provider.pluginId, providerId: provider.providerId, workerId: worker.workerId };
  const account = useModelAccount(target, provider.enabled);
  const value = account.data?.account;
  const reference = accountReference(target, value);
  const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);

  const [flowId, setFlow] = useState(params.get("modelPlugin") === provider.pluginId && params.get("modelProvider") === provider.providerId ? params.get("modelLogin") : null);
  const [authorizationUrl, setAuthorizationUrl] = useState("");
  const [callbackInput, setCallbackInput] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [submittingCallback, setSubmittingCallback] = useState(false);
  const [credential, setCredential] = useState("");
  const [credentialFileName, setCredentialFileName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");

  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const flow = useQuery<{ state: string; account?: ModelAccount }>({
    queryKey: [...accountKey(target), "login", flowId],
    enabled: !!flowId,
    retry: false,
    refetchInterval: q => (q.state.error || q.state.data?.state === "ready" ? false : 2000),
    queryFn: ({ signal }) => apiFetch<{ state: string; account?: ModelAccount }>(endpoint(agentId, "login/poll"), { method: "POST", body: JSON.stringify({ flowId }), signal }),
  });

  useEffect(() => {
    if (flow.data?.state === "ready" && flow.data.account) {
      client.setQueryData(accountKey(target), { account: flow.data.account });
      setFlow(null);
      setAuthorizationUrl("");
      setCallbackInput("");
      void client.invalidateQueries({ queryKey: modelKey(agentId) });
    }
  }, [flow.data]);

  useEffect(() => {
    if (flow.error) {
      setError("授权会话已结束，可刷新账号确认绑定结果。");
      setFlow(null);
      setAuthorizationUrl("");
      setCallbackInput("");
      void account.refetch();
    }
  }, [flow.error]);

  async function login() {
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    setBusy(true); setError(""); setCallbackInput(""); setCopiedUrl(false);
    try {
      const result = await apiFetch<{ flowId: string; authorizationUrl: string }>(endpoint(agentId, "login/start"), {
        method: "POST",
        body: JSON.stringify({ ...bodyTarget(target), expectedRevision: value?.credentialRevision ?? null }),
      });
      if (!alive.current) {
        popup?.close();
        await apiFetch(endpoint(agentId, "login/cancel"), { method: "POST", body: JSON.stringify({ flowId: result.flowId }) }).catch(() => {});
        return;
      }
      if (alive.current) {
        setFlow(result.flowId);
        setAuthorizationUrl(result.authorizationUrl);
        void client.invalidateQueries({ queryKey: modelKey(agentId) });
      }
      if (popup) popup.location.replace(result.authorizationUrl);
    } catch {
      popup?.close();
      if (alive.current) setError("无法启动授权，请检查模型网关状态。");
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function submitCallback() {
    if (!flowId || !callbackInput.trim()) return;
    setSubmittingCallback(true); setError("");
    try {
      await apiFetch(endpoint(agentId, "login/callback"), { method: "POST", body: JSON.stringify({ flowId, callbackUrl: callbackInput.trim() }) });
      if (alive.current) { setCallbackInput(""); void flow.refetch(); }
    } catch {
      if (alive.current) setError("回调地址无效或已过期，请确认复制了浏览器地址栏的完整链接。");
    } finally {
      if (alive.current) setSubmittingCallback(false);
    }
  }

  async function cancelLogin() {
    try {
      await apiFetch(endpoint(agentId, "login/cancel"), { method: "POST", body: JSON.stringify({ flowId }) });
      setFlow(null); setAuthorizationUrl(""); setCallbackInput("");
    } catch {
      setError("无法取消授权，请稍后重试。");
    }
  }

  async function logout() {
    setBusy(true); setError("");
    try {
      await apiFetch(endpoint(agentId, "logout"), { method: "POST", body: JSON.stringify(bodyTarget(target)) });
      if (alive.current) await client.invalidateQueries({ queryKey: modelKey(agentId) });
    } catch {
      if (alive.current) setError("退出登录失败，请检查模型网关状态后重试。");
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function run(operation: "import" | "refresh") {
    setBusy(true); setError("");
    try {
      const payload = operation === "import"
        ? { ...bodyTarget(target), requestId: crypto.randomUUID(), expectedRevision: value?.credentialRevision ?? null, credential: JSON.parse(credential) }
        : { reference };
      await apiFetch(endpoint(agentId, operation), { method: "POST", body: JSON.stringify(payload) });
      if (alive.current) {
        setCredential("");
        setCredentialFileName("");
        await client.invalidateQueries({ queryKey: accountKey(target) });
      }
    } catch {
      if (alive.current) setError(operation === "import" ? "导入失败，请检查凭据、账号区域与当前版本。" : "刷新失败，请检查账号与模型网关状态。");
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  const models = value?.models.filter(m => `${m.name} ${m.id}`.toLowerCase().includes(query.toLowerCase())) ?? [];
  const connected = provider.enabled && value?.state === "ready";

  const loginFlowBanner = flowId ? (
    <div className="space-y-3.5 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-amber-600 dark:text-amber-400" />
          <div>
            <p className="text-sm font-semibold text-foreground">在浏览器中完成 {provider.name} 登录</p>
            <p className="mt-0.5 text-xs text-muted-foreground">已打开授权页面，登录完成后账号将自动绑定。</p>
          </div>
        </div>
        <Button size="xs" variant="ghost" onClick={() => void cancelLogin()}>取消登录</Button>
      </div>

      {authorizationUrl && (
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-lg border bg-background px-3 py-1.5 font-mono text-xs text-muted-foreground" title={authorizationUrl}>
            {authorizationUrl}
          </code>
          <Button
            size="xs"
            variant="outline"
            onClick={async () => {
              try { await navigator.clipboard.writeText(authorizationUrl); setCopiedUrl(true); } catch { setCopiedUrl(false); }
            }}
          >
            <Copy className="size-3" />
            {copiedUrl ? "已复制" : "复制链接"}
          </Button>
          <Button size="xs" variant="outline" asChild>
            <a href={authorizationUrl} target="_blank" rel="noreferrer">
              <ExternalLink className="size-3" />
              重新打开
            </a>
          </Button>
        </div>
      )}

      <div className="space-y-2 border-t border-amber-500/20 pt-3">
        <p className="text-xs text-muted-foreground">
          如果跳转后的页面无法访问（远端服务器或容器部署），请复制浏览器地址栏完整链接粘贴至下方：
        </p>
        <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void submitCallback(); }}>
          <Input
            aria-label="回调地址 Callback URL"
            type="url"
            value={callbackInput}
            onChange={e => setCallbackInput(e.target.value)}
            placeholder="http://127.0.0.1:51121/authorize?..."
            className="h-9 min-w-0 flex-1 bg-background font-mono text-xs"
          />
          <Button size="sm" type="submit" disabled={submittingCallback || !callbackInput.trim()}>
            {submittingCallback ? "提交中…" : "完成登录"}
          </Button>
        </form>
      </div>
    </div>
  ) : null;

  const accountBanner = (
    <div className="rounded-xl border bg-card p-5">
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex size-11 shrink-0 items-center justify-center rounded-full border bg-muted/45 text-sm font-semibold uppercase text-foreground">
          {value?.name ? value.name.slice(0, 1) : <Link2 className="size-4 text-muted-foreground" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-foreground" title={value?.name}>
              {value?.name ?? (account.isPending ? "读取账号中…" : `连接 ${provider.name} 账号`)}
            </h3>
            <ModelStatus
              tone={connected ? "good" : value?.state === "expired" ? "warn" : value?.state === "unavailable" ? "error" : "muted"}
            >
              {connected ? "已连接" : value?.state === "expired" ? "需重新登录" : value?.state === "unavailable" ? "暂不可用" : value?.state === "signed_out" ? "已退出" : "未连接"}
            </ModelStatus>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {connected
              ? `${value.models.length} 个模型已就绪${value.expiresAt ? ` · 有效期至 ${new Date(value.expiresAt).toLocaleDateString()}` : ""} · 经模型网关调用`
              : scopeTeamId(agentId)
                ? "此登录由团队所有智能体共用，用量计入所登录的 Provider 账号；请使用团队或企业账号登录。"
                : "登录后对你名下所有智能体生效，可用模型会自动同步到模型配置。"}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {connected && reference && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("refresh")}>
              <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
              刷新模型
            </Button>
          )}
          {provider.loginLabel && (
            <Button size="sm" variant={connected ? "outline" : "default"} disabled={busy || !!flowId} onClick={() => void login()}>
              <Link2 className="size-3.5" />
              {connected ? "重新授权" : provider.loginLabel}
            </Button>
          )}
          {value && value.state !== "signed_out" && (
            <ActionDialog
              title={`退出 ${provider.name} 登录`}
              description="退出后，使用此账号模型的配置将无法运行，正在运行的任务会中断。可随时重新登录。"
              submitLabel="退出登录"
              onSubmit={logout}
              trigger={<Button size="sm" variant="ghost" disabled={busy || !!flowId}><LogOut className="size-3.5" />退出登录</Button>}
            >
              <p className="text-xs text-muted-foreground">账号：{value.name}</p>
            </ActionDialog>
          )}
        </div>
      </div>
      {provider.enabled && account.isError && (
        <p role="alert" className="mt-3 rounded-lg bg-destructive/5 px-3 py-2 text-xs text-destructive">
          无法读取账号信息，请检查模型网关状态后重试。
        </p>
      )}
    </div>
  );

  const directoryCard = (
    <div className="rounded-xl border bg-card p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">可用模型</h3>
          <Badge variant="secondary" className="text-[11px] font-medium">{value?.models.length ?? 0}</Badge>
        </div>
        <div className="w-full sm:w-64">
          <ModelSearch value={query} onChange={setQuery} />
        </div>
      </div>

      {models.length > 0 ? (
        <div className="grid max-h-[440px] gap-2.5 overflow-y-auto pr-0.5 sm:grid-cols-2">
          {models.map(m => {
            const ctx = formatContextWindow(m.contextWindow);
            return (
              <div
                key={m.id}
                className="flex items-center gap-3 rounded-xl border bg-background/60 p-3.5 transition-colors hover:border-foreground/20"
              >
                <ModelMark className="size-8 rounded-lg" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-semibold text-foreground">{m.name}</p>
                  <div className="mt-0.5 flex items-center gap-1.5">
                    <code className="truncate font-mono text-[11px] text-muted-foreground">{m.id}</code>
                    {ctx && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{ctx}</span>}
                  </div>
                </div>
                {reference && connected && (
                  onUseModel ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true); setError("");
                        try { await onUseModel(reference, m.id); } catch { setError("添加模型配置失败。"); } finally { if (alive.current) setBusy(false); }
                      }}
                    >
                      添加
                      <ArrowUpRight className="size-3" />
                    </Button>
                  ) : (
                    <Button size="xs" variant="outline" asChild>
                      <a href={modelConfigurationHref(agentId, reference, m.id)}>
                        添加
                        <ArrowUpRight className="size-3" />
                      </a>
                    </Button>
                  )
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed bg-muted/20 py-10 text-center text-xs text-muted-foreground">
          {query ? "没有匹配的模型。" : "连接账号后，可用模型会自动展示在这里。"}
        </div>
      )}
    </div>
  );

  if (view === "directory") {
    return (
      <div className="space-y-4">
        {error && <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs text-destructive">{error}</p>}
        {directoryCard}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs text-destructive">{error}</p>}
      {loginFlowBanner}
      {accountBanner}
      {directoryCard}

      <details className="rounded-xl border bg-card px-4 py-3" open={!provider.loginLabel && !connected}>
        <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
          <KeyRound className="size-3.5" />
          <span>接入信息与手动导入凭据</span>
          <ChevronDown className="ml-auto size-3.5" />
        </summary>
        <div className="mt-4 grid gap-4 border-t pt-4 md:grid-cols-2">
          {reference && connected ? (
            <ModelApiInfo agentId={agentId} reference={reference} />
          ) : (
            <div className="rounded-lg border border-dashed bg-muted/20 p-3.5 text-xs text-muted-foreground">
              连接账号后可查看模型网关的调用协议与 Runner API 地址。
            </div>
          )}

          <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
            <h4 className="text-xs font-semibold text-foreground">手动导入 JSON 凭据</h4>
            <p className="text-[11px] leading-5 text-muted-foreground">
              如果无法直接浏览器授权，可上传登录助手导出的 JSON 凭据文件。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <label className={cn(
                "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium transition-colors hover:bg-accent",
                (busy || !provider.enabled) && "pointer-events-none opacity-50",
              )}>
                <Upload className="size-3.5 text-muted-foreground" />
                <span>{credentialFileName || "选择凭据文件"}</span>
                <input
                  aria-label="导入凭据文件"
                  type="file"
                  accept=".json,application/json"
                  disabled={busy || !provider.enabled}
                  className="sr-only"
                  onChange={async e => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    if (file.size > 60000) { setError("凭据文件过大。"); return; }
                    const contents = await file.text();
                    if (alive.current) { setCredential(contents); setCredentialFileName(file.name); }
                  }}
                />
              </label>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !credential || !provider.enabled || account.isPending || account.isError}
                onClick={() => void run("import")}
              >
                {value ? "替换账号" : "导入账号"}
              </Button>
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}

function ModelApiInfo({ agentId, reference }: { agentId: string; reference: DashboardModelProviderReference }) {
  const [copied, setCopied] = useState(false);
  const info = useQuery({
    queryKey: [...modelKey(agentId), "info", reference],
    queryFn: ({ signal }) => apiFetch<{ protocol: string; baseUrl: string; workerLocalBaseUrl: string }>(endpoint(agentId, "info"), { method: "POST", body: JSON.stringify({ reference }), signal }),
  });
  if (!info.data) return null;
  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-foreground">网关接入信息</h4>
        <span className="rounded bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">{info.data.protocol}</span>
      </div>
      <div>
        <span className="text-[11px] text-muted-foreground">Runner API</span>
        <div className="mt-1.5 flex items-center gap-2 rounded-md border bg-background px-2.5 py-1.5">
          <code className="min-w-0 flex-1 break-all font-mono text-[11px] leading-4">{info.data.baseUrl}</code>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={async () => {
              try { await navigator.clipboard.writeText(info.data!.baseUrl); setCopied(true); } catch { setCopied(false); }
            }}
          >
            {copied ? "已复制" : "复制"}
          </Button>
        </div>
      </div>
      <details>
        <summary className="cursor-pointer text-[11px] text-muted-foreground">本地网关地址</summary>
        <code className="mt-1.5 block break-all font-mono text-[10px] text-muted-foreground">{info.data.workerLocalBaseUrl}</code>
      </details>
    </div>
  );
}
