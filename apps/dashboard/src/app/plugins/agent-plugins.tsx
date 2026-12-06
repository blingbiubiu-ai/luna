import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { KeyRound, Loader2, Plus, Puzzle, Settings2, Sparkles, Trash2 } from "lucide-react";
import { appHistory } from "@/lib/app-history";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { ApiFetchError, apiFetch } from "@/lib/api/client";
import { cn } from "@/lib/utils";
import { modelKey, useModelCatalog, WorkerModels } from "./worker-models";

interface PluginChoice { id: string; name: string; version: string; supported: boolean; enabled: boolean }
interface PluginConfig { revision: string | null; enabled: boolean; config: Record<string, unknown>; secretKeys: string[] }
interface SecretChange { key: string; value: string | null }
/** Plugin activation and configuration belong to the account; one cache serves every Agent page. */
const pluginsKey = ["luna", "account-plugins"] as const;

/** Plugins and model logins of the signed-in account. `agentId` only scopes links back to an Agent's model page. */
export function AgentPlugins({ agentId }: { agentId: string }) {
  const search = useSyncExternalStore(appHistory.subscribe, () => appHistory.location.search, () => "");
  const params = new URLSearchParams(search);
  const [selectedId, setSelectedId] = useState("");
  const path = "/account/plugins";
  const key = pluginsKey;
  const list = useQuery({ queryKey: [...key, "list"], queryFn: ({ signal }) => apiFetch<{ plugins: PluginChoice[] }>(path, { signal }) });
  const catalog = useModelCatalog(agentId);

  if (list.isPending) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>正在加载插件…</span>
      </div>
    );
  }
  if (list.isError) return <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-sm text-destructive">无法加载插件，请刷新重试。</p>;

  const plugins = list.data.plugins;
  if (!plugins.length) {
    return (
      <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed bg-muted/20 px-6 py-14 text-center">
        <span className="flex size-11 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-2xs">
          <Puzzle className="size-5" strokeWidth={1.6} />
        </span>
        <h2 className="mt-4 text-sm font-semibold text-foreground">暂未安装可用插件</h2>
        <p className="mt-1.5 max-w-md text-xs leading-5 text-muted-foreground">
          平台尚未加载插件，请联系管理员在「平台管理 → 插件」中安装并启用后，即可在此配置与登录。
        </p>
      </div>
    );
  }

  const selected =
    plugins.find(p => p.id === (params.get("plugin") ?? selectedId)) ??
    plugins.find(p => catalog.data?.providers.some(provider => provider.pluginId === p.id && provider.loginLabel)) ??
    plugins[0];

  function choose(id: string) {
    setSelectedId(id);
    const url = new URL(window.location.href);
    url.searchParams.set("plugin", id);
    for (const param of ["modelLogin", "modelPlugin", "modelProvider"]) url.searchParams.delete(param);
    appHistory.replace(url.pathname + url.search);
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[224px_minmax(0,1fr)]">
      <aside className="rounded-xl border bg-card p-2">
        <div className="flex items-center justify-between px-2.5 py-2">
          <span className="text-[11px] font-medium text-muted-foreground">已安装插件</span>
          <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">{plugins.length}</Badge>
        </div>
        <div className="flex gap-1 overflow-x-auto lg:flex-col">
          {plugins.map(plugin => {
            const active = selected.id === plugin.id;
            return (
              <button
                type="button"
                key={plugin.id}
                aria-pressed={active}
                onClick={() => choose(plugin.id)}
                className={cn(
                  "flex min-w-44 items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-left transition-colors lg:min-w-0 lg:w-full",
                  active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <span className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-lg border",
                  active ? "bg-background text-foreground" : "bg-muted/40 text-muted-foreground",
                )}>
                  <Puzzle className="size-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-foreground">{plugin.name}</span>
                  <span className="mt-0.5 block font-mono text-[10px] text-muted-foreground">
                    v{plugin.version}{!plugin.supported ? " · 待适配" : ""}
                  </span>
                </div>
                <span
                  aria-hidden="true"
                  className={cn("size-1.5 shrink-0 rounded-full", plugin.enabled ? "bg-emerald-500" : "bg-muted-foreground/35")}
                />
              </button>
            );
          })}
        </div>
        <p className="mt-2 border-t border-border/60 px-2.5 pt-2.5 pb-1 text-[11px] leading-4 text-muted-foreground">
          插件启用与登录属于你的账号，对所有 Agent 生效。
        </p>
      </aside>

      <PluginDetail
        key={`${agentId}/${selected.id}`}
        agentId={agentId}
        plugin={selected}
        path={`${path}/${encodeURIComponent(selected.id)}`}
        hasModels={selected.supported && !!catalog.data?.providers.some(p => p.pluginId === selected.id)}
      />
    </div>
  );
}

function PluginDetail({ agentId, plugin, path, hasModels }: { agentId: string; plugin: PluginChoice; path: string; hasModels: boolean }) {
  const client = useQueryClient();
  const key = [...pluginsKey, "config", plugin.id];
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => apiFetch<PluginConfig>(path, { signal }) });
  const [tab, setTab] = useState<"overview" | "config">("overview");
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function save(input: { expectedRevision: string | null; enabled: boolean; config: Record<string, unknown>; secrets: Record<string, string | null> }) {
    const result = await apiFetch<PluginConfig>(path, { method: "PUT", body: JSON.stringify(input) });
    client.setQueryData(key, result);
    await Promise.all([
      client.invalidateQueries({ queryKey: [...pluginsKey, "list"] }),
      client.invalidateQueries({ queryKey: modelKey(agentId) }),
    ]);
    setNotice("配置已保存。");
    return result;
  }

  async function toggle(enabled: boolean) {
    if (!query.data || busy || dirty) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await save({ expectedRevision: query.data.revision, enabled, config: query.data.config, secrets: {} });
    } catch (cause) {
      setError(cause instanceof ApiFetchError && cause.code === "plugin_config_conflict" ? "配置已被更新，请刷新后重试。" : "无法更新启用状态，请重试。");
      await query.refetch();
    } finally {
      setBusy(false);
    }
  }

  if (query.isPending) {
    return (
      <div className="flex items-center gap-2 rounded-xl border bg-card p-6 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>正在读取插件配置…</span>
      </div>
    );
  }
  if (query.isError) return <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-sm text-destructive">无法加载配置，请刷新重试。</p>;

  const hasSavedCustomConfig = Object.keys(query.data.config).length > 0 || query.data.secretKeys.length > 0;
  const showConfigTab = !hasModels || hasSavedCustomConfig;
  const currentTab = hasModels ? (showConfigTab ? tab : "overview") : "config";
  const tabs = hasModels && showConfigTab
    ? [
        { key: "overview" as const, label: "账号与模型", icon: Sparkles },
        { key: "config" as const, label: "高级配置", icon: Settings2 },
      ]
    : [];

  return (
    <div className="min-w-0 space-y-5">
      <header className="rounded-xl border bg-card p-5">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border bg-muted/45 text-foreground/80">
            <Puzzle className="size-5" strokeWidth={1.6} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold tracking-tight text-foreground">{plugin.name}</h2>
              <span className="rounded-md border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                v{plugin.version}
              </span>
              <Badge
                variant="outline"
                className={cn(
                  "text-[11px]",
                  query.data.enabled
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                    : "text-muted-foreground",
                )}
              >
                {query.data.enabled ? "已启用" : "未启用"}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {hasModels ? "连接模型账号，为你的所有 Agent 提供模型服务。" : "管理插件参数与额外密钥。"}
            </p>
          </div>
          <label
            className="flex shrink-0 items-center gap-2.5 rounded-lg border bg-background px-3 py-1.5 text-xs text-muted-foreground"
            title={dirty ? "请先保存或重新加载配置更改" : undefined}
          >
            <span>{busy ? "保存中…" : query.data.enabled ? "启用" : "停用"}</span>
            <Switch
              aria-label="启用插件"
              checked={query.data.enabled}
              onCheckedChange={enabled => void toggle(enabled)}
              disabled={busy || dirty || (!plugin.supported && !query.data.enabled)}
            />
          </label>
        </div>

        {!plugin.supported && (
          <p className="mt-3 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            该插件版本暂未适配当前运行环境，暂时无法启用。
          </p>
        )}

        {tabs.length > 1 && (
          <nav aria-label="插件详情分区" className="-mb-5 mt-5 flex gap-5 border-t pt-3">
            {tabs.map(item => {
              const Icon = item.icon;
              const active = currentTab === item.key;
              return (
                <button
                  type="button"
                  key={item.key}
                  aria-pressed={active}
                  onClick={() => setTab(item.key)}
                  className={cn(
                    "flex items-center gap-1.5 border-b-2 pb-3 text-xs font-medium transition-colors",
                    active
                      ? "border-foreground text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  {item.label}
                </button>
              );
            })}
          </nav>
        )}
      </header>

      {error && <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-xs text-destructive">{error}</p>}
      {notice && <p role="status" className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3 text-xs text-emerald-700 dark:text-emerald-400">{notice}</p>}

      {hasModels && (
        <div hidden={currentTab === "config"}>
          <WorkerModels agentId={agentId} pluginId={plugin.id} view="overview" />
        </div>
      )}
      {showConfigTab && (
        <div hidden={currentTab !== "config"}>
          <PluginConfigEditor
            plugin={plugin}
            initial={query.data}
            onDirtyChange={setDirty}
            onSave={save}
            onReload={async () => {
              const result = await query.refetch();
              if (result.isError || !result.data) throw new Error("无法加载配置");
              return result.data;
            }}
          />
        </div>
      )}
    </div>
  );
}

function PluginConfigEditor({
  plugin,
  initial,
  onDirtyChange,
  onSave,
  onReload,
}: {
  plugin: PluginChoice;
  initial: PluginConfig;
  onDirtyChange(value: boolean): void;
  onSave(input: { expectedRevision: string | null; enabled: boolean; config: Record<string, unknown>; secrets: Record<string, string | null> }): Promise<PluginConfig>;
  onReload(): Promise<PluginConfig>;
}) {
  const [snapshot, setSnapshot] = useState(initial);
  const [config, setConfig] = useState(JSON.stringify(initial.config, null, 2));
  const [changes, setChanges] = useState<SecretChange[]>([]);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const dirty = config !== JSON.stringify(snapshot.config, null, 2) || changes.length > 0;

  useEffect(() => onDirtyChange(dirty), [dirty]);
  useEffect(() => {
    if (!dirty && initial.revision !== snapshot.revision) reset(initial);
  }, [initial.revision, dirty]);

  function reset(next: PluginConfig) {
    setSnapshot(next);
    setConfig(JSON.stringify(next.config, null, 2));
    setChanges([]);
    setError("");
    setConflict(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    setBusy(true); setError("");
    try {
      const parsed: unknown = JSON.parse(config);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("普通配置必须是 JSON 对象。");
      const keys = changes.map(change => change.key.trim());
      if (new Set(keys).size !== keys.length || keys.some(key => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) || changes.some(change => change.value === "")) {
        throw new Error("密钥名称必须唯一，替换时需填写新值。");
      }
      reset(await onSave({
        expectedRevision: snapshot.revision,
        enabled: initial.enabled,
        config: parsed as Record<string, unknown>,
        secrets: Object.fromEntries(changes.map((change, index) => [keys[index], change.value])),
      }));
    } catch (cause) {
      if (cause instanceof ApiFetchError && cause.code === "plugin_config_conflict") {
        setConflict(true);
        setError("配置已被更新，请重新加载后再编辑。");
      } else {
        setError(cause instanceof Error ? cause.message : "保存失败。");
      }
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    setBusy(true);
    try { reset(await onReload()); } catch { setError("无法重新加载配置。"); } finally { setBusy(false); }
  }

  return (
    <form className="space-y-5 rounded-xl border bg-card p-5" onSubmit={submit}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{plugin.name} · 参数与密钥</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">修改 JSON 配置或管理插件专用密钥，保存后生效。</p>
        </div>
        <div className="flex items-center gap-2">
          {(dirty || conflict) && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void reload()}>
              重新加载
            </Button>
          )}
          <Button size="sm" type="submit" disabled={busy || conflict || !dirty}>
            {busy ? "保存中…" : "保存更改"}
          </Button>
        </div>
      </div>

      <fieldset disabled={busy} className="space-y-5">
        <label className="block space-y-2 text-xs">
          <span className="font-medium text-foreground">普通配置 (JSON)</span>
          <Textarea
            aria-label="普通配置 JSON"
            rows={7}
            className="bg-muted/25 font-mono text-xs leading-6"
            required
            value={config}
            onChange={e => setConfig(e.target.value)}
          />
        </label>

        <section aria-label="密钥" className="space-y-3 rounded-xl border bg-muted/20 p-4">
          <div className="flex items-center justify-between gap-2">
            <h4 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <KeyRound className="size-3.5 text-muted-foreground" />
              额外密钥
            </h4>
            <Button type="button" size="xs" variant="outline" onClick={() => setChanges(previous => [...previous, { key: "", value: "" }])}>
              <Plus className="size-3" />
              添加密钥
            </Button>
          </div>

          {!snapshot.secretKeys.length && !changes.length && (
            <p className="text-xs text-muted-foreground">此插件未配置额外密钥。</p>
          )}

          {snapshot.secretKeys.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {snapshot.secretKeys.filter(key => !changes.some(change => change.key === key)).map(key => (
                <span key={key} className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-1 font-mono text-[11px] text-foreground">
                  {key}
                  <button
                    type="button"
                    className="text-muted-foreground transition-colors hover:text-destructive"
                    title={`移除 ${key}`}
                    onClick={() => setChanges(previous => [...previous, { key, value: null }])}
                  >
                    <Trash2 className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {changes.map((change, index) => (
            <div key={index} className="grid items-center gap-2 sm:grid-cols-[1fr_1fr_auto]">
              <Input
                aria-label={`密钥名称 ${index + 1}`}
                className="h-8 bg-background font-mono text-xs"
                readOnly={change.value === null}
                required
                placeholder="SECRET_NAME"
                value={change.key}
                onChange={e => setChanges(previous => previous.map((item, i) => (i === index ? { ...item, key: e.target.value } : item)))}
              />
              {change.value === null ? (
                <span className="text-xs text-destructive">将在保存时移除</span>
              ) : (
                <Input
                  aria-label={`密钥值 ${index + 1}`}
                  className="h-8 bg-background text-xs"
                  type="password"
                  autoComplete="new-password"
                  required
                  placeholder="输入新密钥值"
                  value={change.value}
                  onChange={e => setChanges(previous => previous.map((item, i) => (i === index ? { ...item, value: e.target.value } : item)))}
                />
              )}
              <Button type="button" size="xs" variant="ghost" onClick={() => setChanges(previous => previous.filter((_, i) => i !== index))}>
                取消
              </Button>
            </div>
          ))}
        </section>
      </fieldset>

      {error && <p role="alert" className="rounded-lg bg-destructive/5 px-3 py-2 text-xs text-destructive">{error}</p>}
      {dirty && !error && <p className="text-xs text-muted-foreground">有尚未保存的更改。</p>}
    </form>
  );
}
