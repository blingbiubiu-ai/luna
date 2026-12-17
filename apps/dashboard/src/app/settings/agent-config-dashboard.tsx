import { useTranslation } from "@/lib/i18n";
import { useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  FlaskConical,
  Loader2,
  Pencil,
  Plus,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { SelectField } from "@/components/ui/select-field";
import { cn } from "@/lib/utils";
import {
  ModelAccountSidebar,
  ModelMark,
  ModelSourcePicker,
  ModelStatus,
  ProviderDirectory,
  useProviderSources,
  type ModelSelectionHint,
  type ProviderSource,
} from "../plugins/worker-models";
import { buildProfileRevision, envValue, formatPairs, initialProfileExecutionDriver, setEnvValue } from "./model-profile-input";
import type {
  CreateAgentProfileInput,
  DashboardAgentConfigStatus,
  DashboardAgentProfile,
  DashboardAgentType,
  DashboardAgentTypeDescriptor,
  DashboardExecutionDriver,
  DashboardModelProviderReference,
} from "@/lib/api/hooks";

interface Props {
  /**
   * Whose provider logins and catalogs this library uses: empty string for the signed-in
   * account's personal library, or `team:<id>` for a team library.
   */
  providerScope?: string;
  /** Page heading; defaults to the account library's. */
  title?: string;
  description?: string;
  /** False for a team member who is not a manager: the library is shown read-only. */
  canManage?: boolean;
  enableProviderSources?: boolean;
  status: DashboardAgentConfigStatus;
  types: readonly DashboardAgentTypeDescriptor[];
  profiles: readonly DashboardAgentProfile[];
  loading?: boolean;
  error?: unknown;
  onCreate(input: CreateAgentProfileInput): Promise<unknown>;
  onCreateRevision?(profileId: string, input: Omit<CreateAgentProfileInput, "name" | "agentType"> & { name?: string }): Promise<unknown>;
  onTest(revisionId: string): Promise<unknown>;
  onActivate?(revisionId: string): Promise<unknown>;
  onDelete(profileId: string): Promise<unknown>;
}

export function AgentConfigDashboardView(props: Props) {
  const showProviders = props.enableProviderSources ?? false;
  const providerScopeId = props.providerScope ?? "";
  return showProviders
    ? <ConnectedConfigView {...props} providerScopeId={providerScopeId} />
    : <ConfigView {...props} showProviders={false} sources={[]} providerScopeId={providerScopeId} />;
}

function ConnectedConfigView(props: Props & { providerScopeId: string }) {
  const { sources } = useProviderSources(props.providerScopeId);
  return <ConfigView {...props} showProviders sources={sources} providerScopeId={props.providerScopeId} />;
}

function profileName(profile: DashboardAgentProfile, sources: ProviderSource[]) {
  const ref = profile.latestRevision.modelProvider;
  return (ref && sources.find(s => s.target.pluginId === ref.pluginId && s.target.providerId === ref.providerId)?.account?.models.find(m => m.id === profile.latestRevision.model)?.name) || profile.latestRevision.model;
}

export function extractSavedRevisionTarget(
  result: unknown,
  fallbackProfileId?: string,
): { profileId: string; revisionId: string } | null {
  if (!result || typeof result !== "object") return null;
  if ("profile" in result && result.profile && typeof result.profile === "object") {
    const profile = result.profile as { id?: unknown; latestRevision?: { id?: unknown } };
    if (typeof profile.id === "string" && typeof profile.latestRevision?.id === "string") {
      return { profileId: profile.id, revisionId: profile.latestRevision.id };
    }
  }
  if ("revision" in result && result.revision && typeof result.revision === "object") {
    const revision = result.revision as { id?: unknown; profileId?: unknown };
    const profileId = typeof revision.profileId === "string" ? revision.profileId : fallbackProfileId;
    if (typeof revision.id === "string" && profileId) {
      return { profileId, revisionId: revision.id };
    }
  }
  return null;
}

function ConfigView({
  status,
  types,
  profiles,
  loading = false,
  error,
  onCreate,
  onCreateRevision,
  onTest,
  onActivate,
  onDelete,
  showProviders,
  sources,
  providerScopeId,
  title,
  description,
  canManage = true,
}: Props & { showProviders: boolean; sources: ProviderSource[]; providerScopeId: string }) {
  const { t } = useTranslation();
  const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const queryHint: ModelSelectionHint | undefined =
    params.get("addModel") && params.get("modelPlugin") && params.get("modelProvider")
      ? { pluginId: params.get("modelPlugin")!, providerId: params.get("modelProvider")!, model: params.get("addModel")! }
      : undefined;

  const [editing, setEditing] = useState<DashboardAgentProfile | null>(null);
  const [open, setOpen] = useState(!!queryHint);
  const [fromProvider, setFromProvider] = useState(!!queryHint);
  const [hint, setHint] = useState(queryHint);
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState<DashboardAgentType | "all">("all");
  const [section, setSection] = useState<"saved" | "directory">("saved");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setError] = useState("");
  const testingRef = useRef(false);
  const [testResults, setTestResults] = useState<Record<string, { success: boolean; message: string }>>({});

  const active = status.status === "ready" ? status.active : null;
  const activeProfile = profiles.find(p => p.id === active?.profileId);
  const currentActive = activeProfile?.latestRevision.id === active?.revisionId;
  const activeLabel = active ? (currentActive && activeProfile ? profileName(activeProfile, sources) : active.model) : "尚未选择模型";

  const orderedTypes = useMemo(
    () => [...types].sort((a, b) => Number(b.type === "codex") - Number(a.type === "codex")),
    [types],
  );
  const visible = profiles
    .filter(
      p =>
        (selected === "all" || p.agentType === selected) &&
        [p.name, p.latestRevision.model, ...Object.values(p.latestRevision.env)].join(" ").toLowerCase().includes(query.toLowerCase()),
    )
    .sort((a, b) => Number(b.latestRevision.id === active?.revisionId) - Number(a.latestRevision.id === active?.revisionId));

  function edit(profile: DashboardAgentProfile | null, provider = false, initial?: ModelSelectionHint) {
    setEditing(profile);
    setFromProvider(provider || !!profile?.latestRevision.modelProvider);
    setHint(initial);
    setOpen(true);
  }

  async function run(key: string, action: () => Promise<unknown>) {
    setBusy(key); setError("");
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : "操作失败，请重试。"); } finally { setBusy(null); }
  }

  async function testRevision(profileId: string, revisionId: string, autoActivate = false) {
    if (testingRef.current) return;
    testingRef.current = true;
    setBusy(`test-${profileId}`);
    setError("");
    setTestResults(previous => {
      const next = { ...previous };
      delete next[revisionId];
      return next;
    });
    try {
      await onTest(revisionId);
      setTestResults(previous => ({ ...previous, [revisionId]: { success: true, message: "Connection succeeded" } }));
      if (autoActivate && onActivate) {
        try {
          await onActivate(revisionId);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "操作失败，请重试。");
        }
      }
    } catch (cause) {
      setTestResults(previous => ({ ...previous, [revisionId]: { success: false, message: cause instanceof Error ? cause.message : "Connection failed" } }));
    } finally {
      testingRef.current = false;
      setBusy(null);
    }
  }

  function testConnection(profile: DashboardAgentProfile) {
    return testRevision(profile.id, profile.latestRevision.id, !active);
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5 px-4 py-6 md:px-7">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{title ?? t("Model Configuration")}</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            {description ?? "模型配置属于你的账号；设为默认后，对你所有的智能体生效。"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Button size="sm" variant="outline" disabled={loading || !types.length || !canManage} onClick={() => edit(null)}>
            手动配置 API
          </Button>
          <Button size="sm" disabled={loading || !types.length || !canManage} onClick={() => edit(null, showProviders)}>
            <Plus className="size-3.5" />
            添加模型
          </Button>
        </div>
      </header>

      <section className="rounded-2xl border bg-[#f7f9f3] p-5 dark:bg-card">
        <div className="flex flex-wrap items-center gap-4">
          <ModelMark className="size-10" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">当前默认模型</span>
              {active && <ModelStatus good>生效中</ModelStatus>}
            </div>
            <h2 className="mt-0.5 truncate text-lg font-semibold tracking-tight text-foreground">{activeLabel}</h2>
          </div>
          {active && (
            <span className="text-xs text-muted-foreground">所有智能体默认使用</span>
          )}
        </div>

        {active ? (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/60 pt-3 text-xs text-muted-foreground">
            <span className="font-medium text-foreground/90">
              {t("Current Agent:")} {active.name}
            </span>
            <span>{active.agentType === "codex" ? "Codex" : "Claude Code"}</span>
            <span>{active.executionDriver === "pty" ? "TUI · 交互终端" : "标准管道 · stdio"}</span>
            <span className="inline-flex items-center gap-1.5">
              <Server className="size-3.5" />
              {currentActive ? (activeProfile?.latestRevision.modelProvider ? "经模型网关调用" : "自定义网关") : t("Earlier revision active")}
            </span>
          </div>
        ) : (
          <p className="mt-3 border-t border-border/60 pt-3 text-xs text-muted-foreground">
            {onActivate
              ? "添加模型配置并完成连接验证后，即可设为默认。"
              : "当前空间尚未设置默认模型。"}
          </p>
        )}
      </section>

      {!loading && onActivate && status.status === "setup_required" && (
        <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 px-4 py-3.5 text-xs">
          <h2 className="font-medium text-foreground">{t("Agent setup required")}</h2>
          <p className="mt-1 text-muted-foreground">{t("Create a profile, test its connection, then activate it to start running work.")}</p>
        </div>
      )}

      {(error || actionError) && (
        <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-xs text-destructive">
          {actionError || String(error)}
        </p>
      )}

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
        <section className="min-w-0 rounded-2xl border bg-card p-5">
          <nav className="flex gap-5 border-b" aria-label="模型配置分区">
            <button
              type="button"
              aria-pressed={section === "saved"}
              onClick={() => setSection("saved")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 pb-3 text-xs font-medium transition-colors",
                section === "saved" ? "border-[#748960] text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              已配置模型
              <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">{profiles.length}</Badge>
            </button>
            {showProviders && (
              <button
                type="button"
                aria-pressed={section === "directory"}
                onClick={() => setSection("directory")}
                className={cn(
                  "border-b-2 pb-3 text-xs font-medium transition-colors",
                  section === "directory" ? "border-[#748960] text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                Provider 目录
              </button>
            )}
          </nav>

          {section === "directory" ? (
            <ProviderDirectory sources={sources} onAdd={(source, model) => edit(null, true, { ...source.target, model: model.id })} />
          ) : (
            <>
              <div className="my-4 flex flex-wrap items-center justify-between gap-3">
                <nav aria-label="执行客户端" className="flex flex-wrap gap-1">
                  {[{ type: "all" as const, label: "全部模型" }, ...orderedTypes].map(type => {
                    const count = profiles.filter(p => type.type === "all" || p.agentType === type.type).length;
                    const activeFilter = selected === type.type;
                    return (
                      <button
                        type="button"
                        key={type.type}
                        aria-pressed={activeFilter}
                        onClick={() => setSelected(type.type)}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                          activeFilter
                            ? "bg-[#e9eee1] text-[#566847] dark:bg-accent dark:text-foreground"
                            : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                        )}
                      >
                        <Terminal className="size-3.5 opacity-75" />
                        <span>{type.label}</span>
                        <span className="text-[10px] opacity-60">{count}</span>
                      </button>
                    );
                  })}
                </nav>

                <div className="relative w-full sm:w-56">
                  <Search className="pointer-events-none absolute left-3 top-2.5 size-3.5 text-muted-foreground" />
                  <Input
                    aria-label={t("Search profiles")}
                    className="h-8 bg-muted/25 pl-8 text-xs shadow-none"
                    placeholder="搜索模型、配置或地址…"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                  />
                </div>
              </div>

              {loading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  <span>{t("Loading profiles…")}</span>
                </div>
              ) : !visible.length ? (
                <div className="rounded-xl border border-dashed bg-muted/20 py-10 text-center text-xs text-muted-foreground">
                  {query
                    ? t("No matching profiles")
                    : selected === "claude"
                      ? "还没有 Claude Code 配置，可通过「手动配置 API」添加。"
                      : "先从已登录 Provider 添加模型，或通过「手动配置 API」创建配置。"}
                </div>
              ) : (
                <div className="divide-y divide-border/60">
                  {visible.map(profile => {
                    const revision = profile.latestRevision;
                    const isActive = active?.profileId === profile.id;
                    const current = active?.revisionId === revision.id;
                    const valid = revision.validationState === "validated";
                    const failed = revision.validationState === "invalid" || revision.validationState === "failed";
                    const testing = busy === `test-${profile.id}`;
                    const deleting = busy === `delete-${profile.id}`;
                    const savedMessage =
                      revision.validationResult &&
                      typeof revision.validationResult === "object" &&
                      "message" in revision.validationResult &&
                      typeof revision.validationResult.message === "string"
                        ? revision.validationResult.message
                        : "";
                    const result = testResults[revision.id] ?? (revision.validatedAt !== null ? { success: valid, message: savedMessage } : undefined);

                    return (
                      <article key={profile.id} className="py-4 first:pt-2 last:pb-1">
                        <div className="flex flex-wrap items-center gap-3">
                          <ModelMark className="size-9" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="truncate text-[13px] font-semibold text-foreground">{profileName(profile, sources)}</p>
                              <ModelStatus tone={current || valid ? "good" : failed ? "error" : "muted"}>
                                {current ? "当前默认" : valid ? "已验证" : failed ? "验证失败" : "待验证"}
                              </ModelStatus>
                            </div>
                            <p className="mt-0.5 truncate text-[11px] text-muted-foreground" title={profile.name}>
                              {profile.name} · v{revision.revisionNumber} · {revision.executionDriver === "pty" ? "TUI" : "stdio"}
                            </p>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="ghost"
                              aria-label={`${t("Test connection")}: ${profile.name}`}
                              disabled={!!busy || !canManage}
                              onClick={() => void testConnection(profile)}
                            >
                              {testing ? <Loader2 className="size-3 animate-spin" /> : <FlaskConical className="size-3" />}
                              {testing ? "测试中…" : "测试"}
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`${t("Edit")} ${profile.name}`}
                              disabled={!!busy || !onCreateRevision || !canManage}
                              onClick={() => edit(profile)}
                            >
                              <Pencil className="size-3.5" />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              className="text-muted-foreground hover:text-destructive"
                              aria-label={`${t("Delete")} ${profile.name}`}
                              title={isActive ? t("Active profiles cannot be deleted") : t("Delete profile")}
                              disabled={isActive || !!busy || !canManage}
                              onClick={() => void run(`delete-${profile.id}`, () => onDelete(profile.id))}
                            >
                              {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                            </Button>
                            {!current && (
                              <Button
                                size="xs"
                                variant="outline"
                                title={
                                  !onActivate
                                    ? "仅空间管理员可设置默认模型"
                                    : valid
                                      ? t("Activate this revision")
                                      : t("Test the connection before activation")
                                }
                                disabled={!onActivate || !valid || !!busy}
                                onClick={() => onActivate && void run(`activate-${profile.id}`, () => onActivate(revision.id))}
                              >
                                设为默认
                              </Button>
                            )}
                          </div>
                        </div>

                        {isActive && !current && (
                          <p className="mt-2 pl-12 text-[11px] text-amber-700 dark:text-amber-400">{t("Earlier revision active")}</p>
                        )}

                        <div aria-live="polite" className="mt-2 pl-12 text-xs">
                          {testing ? (
                            <p role="status" className="text-muted-foreground">正在测试连接…</p>
                          ) : result && !result.success ? (
                            <div role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-destructive">
                              <p className="font-medium">{t("Connection failed")}</p>
                              <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[11px]">
                                {t(result.message || "The test did not return the expected reply.")}
                              </p>
                            </div>
                          ) : result?.success ? (
                            <span className="sr-only">{t("Connection succeeded")}</span>
                          ) : null}
                        </div>

                        <details className="mt-2 pl-12 text-[11px] text-muted-foreground">
                          <summary className="inline-flex cursor-pointer list-none items-center gap-1 transition-colors hover:text-foreground">
                            <span>{t("Connection details")}</span>
                            <ChevronDown className="size-3" />
                          </summary>
                          <div className="mt-2.5 space-y-3 rounded-lg border bg-muted/25 p-3.5">
                            <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                              <div>
                                <dt className="text-[10px] text-muted-foreground">{t("Execution driver")}</dt>
                                <dd className="mt-0.5 text-foreground">{revision.executionDriver === "pty" ? t("Interactive PTY (pty)") : t("Standard pipe (stdio)")}</dd>
                              </div>
                              {revision.modelProvider && (
                                <div>
                                  <dt className="text-[10px] text-muted-foreground">Provider</dt>
                                  <dd className="mt-0.5 break-all text-foreground">{revision.modelProvider.providerId} · 模型网关</dd>
                                </div>
                              )}
                              <div>
                                <dt className="text-[10px] text-muted-foreground">{t("Resume on model change")}</dt>
                                <dd className="mt-0.5 text-foreground">{revision.resumeOnModelChange ? t("Enabled") : t("Disabled")}</dd>
                              </div>
                              {Object.entries(revision.env).map(([key, value]) => (
                                <div key={key} className="sm:col-span-2">
                                  <dt className="break-all font-mono text-[10px] text-muted-foreground">{key}</dt>
                                  <dd className="mt-0.5 break-all font-mono text-foreground">{value}</dd>
                                </div>
                              ))}
                              {Object.keys(revision.secrets).map(key => (
                                <div key={key}>
                                  <dt className="font-mono text-[10px] text-muted-foreground">{key}</dt>
                                  <dd className="mt-0.5 text-foreground">{t("Configured (write-only)")}</dd>
                                </div>
                              ))}
                            </dl>
                          </div>
                        </details>
                      </article>
                    );
                  })}
                </div>
              )}

              <p className="mt-4 border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
                新建或编辑配置后需先通过连接测试，验证通过后才能设为默认模型。
              </p>
            </>
          )}
        </section>

        {showProviders && (
          <aside className="space-y-4">
            <ModelAccountSidebar agentId={providerScopeId} sources={sources} onAdd={source => edit(null, true, source.target)} />
          </aside>
        )}
      </div>

      <Sheet open={open} onOpenChange={value => { if (!saving) setOpen(value); }}>
        <SheetContent side="right" className="w-full gap-0 overflow-hidden sm:max-w-[560px]" showCloseButton={!saving}>
          {open && (
            <ProfileEditor
              key={`${editing?.id ?? "new"}/${fromProvider}/${hint?.pluginId ?? ""}/${hint?.model ?? ""}`}
              {...{ fromProvider, agentId: providerScopeId, showProviders, editing, onCreate, onCreateRevision }}
              types={orderedTypes}
              hint={hint}
              onCancel={() => setOpen(false)}
              onSaved={target => {
                setSection("saved");
                if (target) void testRevision(target.profileId, target.revisionId, Boolean(onActivate && !active));
              }}
              onSavingChange={setSaving}
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function ProfileEditor({
  fromProvider,
  agentId,
  showProviders,
  editing,
  types,
  hint,
  onCreate,
  onCreateRevision,
  onCancel,
  onSaved,
  onSavingChange,
}: {
  fromProvider: boolean;
  agentId?: string;
  showProviders: boolean;
  editing: DashboardAgentProfile | null;
  types: readonly DashboardAgentTypeDescriptor[];
  hint?: ModelSelectionHint;
  onCreate(input: CreateAgentProfileInput): Promise<unknown>;
  onCreateRevision?(id: string, input: Omit<CreateAgentProfileInput, "name" | "agentType"> & { name?: string }): Promise<unknown>;
  onCancel(): void;
  onSaved?(target: { profileId: string; revisionId: string } | null): void;
  onSavingChange(value: boolean): void;
}) {
  const { t } = useTranslation();
  const form = useRef<HTMLFormElement>(null);
  const autoName = useRef("");
  const defaultType: DashboardAgentType =
    editing?.agentType ?? (types.some(item => item.type === "codex") ? "codex" : types[0]?.type ?? "codex");
  const [agentType, setType] = useState<DashboardAgentType>(defaultType);
  const [name, setName] = useState(editing?.name ?? "");
  const [model, setModel] = useState(editing?.latestRevision.model ?? hint?.model ?? "");
  const [modelLabel, setModelLabel] = useState(model);
  const [driver, setDriver] = useState<DashboardExecutionDriver>(initialProfileExecutionDriver(editing?.latestRevision));
  const [resume, setResume] = useState(editing?.latestRevision.resumeOnModelChange ?? true);
  const { CODEX_PROVIDER_MODE: _ignoredMode, ...initialEnv } = editing?.latestRevision.env ?? {};
  const workerMode = fromProvider || !!editing?.latestRevision.modelProvider;
  const [source, setSource] = useState<DashboardModelProviderReference | null>(editing?.latestRevision.modelProvider ?? null);
  const [step, setStep] = useState<1 | 2>(editing && !workerMode ? 2 : 1);
  const [envText, setEnvText] = useState(formatPairs(initialEnv));
  const nextConfigFileId = useRef(0);
  const [configFiles, setConfigFiles] = useState<{ id: number; path: string; content: string }[]>(() =>
    Object.entries(editing?.latestRevision.configFiles ?? {}).map(([path, content]) => ({
      id: nextConfigFileId.current++,
      path,
      content,
    })),
  );
  const [replacements, setReplacements] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<string[]>([]);
  const [newSecrets, setNewSecrets] = useState<{ id: number; key: string; value: string }[]>([]);
  const nextSecretId = useRef(0);
  const configuredKeys = Object.keys(editing?.latestRevision.secrets ?? {});
  const descriptor = useMemo(() => types.find(item => item.type === agentType), [types, agentType]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const apiKey = agentType === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
  const baseKey = agentType === "codex" ? "OPENAI_BASE_URL" : "ANTHROPIC_BASE_URL";
  const configured = configuredKeys.includes(apiKey);
  const replacing = Object.hasOwn(replacements, apiKey);
  const newBasic = newSecrets.find(row => row.id === -1);
  const isProviderFlow = workerMode && showProviders;
  const canContinue = isProviderFlow ? !!source && !!model : !!model.trim();

  function selectModel(reference: DashboardModelProviderReference | null, nextModel: string, label?: string) {
    setSource(reference);
    setModel(nextModel);
    setModelLabel(label ?? nextModel);
    if (!editing && (!name || name === autoName.current)) {
      const next = label ?? nextModel;
      autoName.current = next;
      setName(next);
    }
  }

  function next() {
    if (!canContinue || !form.current?.reportValidity()) return;
    if (!name && !editing) setName(modelLabel || model);
    setStep(2);
    setError("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (step === 1) { next(); return; }
    setSaving(true);
    onSavingChange(true);
    setError("");
    try {
      const revision = buildProfileRevision({
        agentType,
        model,
        executionDriver: driver,
        resume,
        workerMode: isProviderFlow,
        source,
        envText,
        configFiles,
        replacements,
        clearedSecrets,
        newSecrets,
        configuredKeys,
        descriptor,
      });
      const result = editing && onCreateRevision
        ? await onCreateRevision(editing.id, { ...revision, name: name.trim() })
        : await onCreate({ name, agentType, ...revision });
      const savedTarget = extractSavedRevisionTarget(result, editing?.id);
      onCancel();
      onSaved?.(savedTarget);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
    } finally {
      setSaving(false);
      onSavingChange(false);
    }
  }

  function basicKey(value: string) {
    if (configured) setReplacements(previous => ({ ...previous, [apiKey]: value }));
    else setNewSecrets(previous => [...previous.filter(row => row.id !== -1), ...(value ? [{ id: -1, key: apiKey, value }] : [])]);
  }

  return (
    <form ref={form} className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
      <SheetHeader className="border-b px-6 py-4 pr-12">
        <div className="mb-2 flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className={cn("rounded-full px-2.5 py-0.5 font-medium", step === 1 ? "bg-[#e9eee1] text-[#566847] dark:bg-accent dark:text-foreground" : "bg-muted")}>
            1 · {isProviderFlow ? "选择模型" : "连接信息"}
          </span>
          <ArrowRight className="size-3" />
          <span className={cn("rounded-full px-2.5 py-0.5 font-medium", step === 2 ? "bg-[#e9eee1] text-[#566847] dark:bg-accent dark:text-foreground" : "bg-muted")}>
            2 · 确认配置
          </span>
        </div>
        <SheetTitle className="text-base font-semibold">
          {editing ? `编辑配置 · ${editing.name}` : isProviderFlow ? "从 Provider 添加模型" : "手动配置 API"}
        </SheetTitle>
        <SheetDescription className="text-xs">
          {isProviderFlow
            ? "选择已登录账号的模型，连接与凭据由模型网关自动托管。"
            : "填写模型与 API 连接信息，再确认执行配置。"}
        </SheetDescription>
      </SheetHeader>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
        {error && <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs text-destructive">{error}</p>}

        {step === 1 ? (
          isProviderFlow ? (
            <div className="space-y-4">
              <div className="rounded-xl border bg-card p-4">
                <label className="block space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">客户端</span>
                  <SelectField
                    aria-label={t("Agent type")}
                    fullWidth
                    className="bg-background"
                    value={agentType}
                    disabled={!!editing}
                    onValueChange={value => setType(value as DashboardAgentType)}
                    options={types.map(type => ({ value: type.type, label: type.label }))}
                  />
                </label>
              </div>
              <ModelSourcePicker agentId={agentId ?? ""} selected={source ?? undefined} initial={hint} model={model} disabled={saving} onSelect={selectModel} />
            </div>
          ) : (
            <div className="space-y-4 rounded-xl border bg-card p-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">客户端</span>
                  <SelectField
                    aria-label={t("Agent type")}
                    fullWidth
                    className="bg-background"
                    value={agentType}
                    disabled={!!editing}
                    onValueChange={value => setType(value as DashboardAgentType)}
                    options={types.map(type => ({ value: type.type, label: type.label }))}
                  />
                </label>
                <label className="space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">模型 ID</span>
                  <Input
                    aria-label="模型 ID"
                    required
                    value={model}
                    onChange={e => { setModel(e.target.value); setModelLabel(e.target.value); }}
                    placeholder={agentType === "codex" ? "例如 gpt-5" : "例如 claude-sonnet-4"}
                  />
                </label>
              </div>

              <label className="block space-y-1.5 text-xs">
                <span className="font-medium text-foreground">API 地址</span>
                <Input
                  aria-label="API 地址"
                  type="url"
                  required={agentType === "codex"}
                  value={envValue(envText, baseKey)}
                  onChange={e => setEnvText(previous => setEnvValue(previous, baseKey, e.target.value))}
                  placeholder="https://api.example.com/v1"
                />
              </label>

              <div className="space-y-1.5 text-xs">
                <span className="block font-medium text-foreground">
                  {agentType === "codex" ? "API Key" : "Auth Token (ANTHROPIC_AUTH_TOKEN)"}
                </span>
                <div className="flex gap-2">
                  <Input
                    aria-label={agentType === "codex" ? "API Key" : "Auth Token"}
                    type="password"
                    autoComplete="new-password"
                    readOnly={configured && !replacing}
                    required={replacing || (!configured && !!descriptor?.envFields.find(field => field.key === apiKey)?.required)}
                    value={configured ? (replacing ? replacements[apiKey] : "••••••••") : (newBasic?.value ?? "")}
                    onChange={e => basicKey(e.target.value)}
                    placeholder={configured ? (agentType === "codex" ? "输入新的 API Key" : "输入新的 Auth Token") : "sk-…"}
                  />
                  {configured && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setReplacements(previous => {
                          const next = { ...previous };
                          if (replacing) delete next[apiKey];
                          else next[apiKey] = "";
                          return next;
                        })
                      }
                    >
                      {replacing ? "取消" : "替换"}
                    </Button>
                  )}
                </div>
                {configured && (
                  <p className="text-[11px] text-muted-foreground">已有凭据保持隐藏，未替换则继续沿用原值。</p>
                )}
              </div>
            </div>
          )
        ) : (
          <div className="space-y-4">
            <div className="flex items-center gap-3.5 rounded-2xl border bg-[#f7f9f3] p-4 dark:bg-muted">
              <ModelMark />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="truncate text-sm font-semibold text-foreground">{modelLabel || model}</h3>
                  <Badge variant="secondary" className="text-[10px]">
                    {agentType === "codex" ? "Codex" : "Claude Code"}
                  </Badge>
                </div>
                {modelLabel && modelLabel !== model && (
                  <code className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">{model}</code>
                )}
                <p className="mt-1 truncate text-[11px] text-muted-foreground">
                  {isProviderFlow
                    ? `${source?.providerId} · 经模型网关自动绑定`
                    : `${agentType === "codex" ? "自定义网关" : "API"} · ${envValue(envText, baseKey) || "默认地址"}`}
                </p>
              </div>
              <CheckCircle2 className="size-4 shrink-0 text-[#718466] dark:text-emerald-400" />
            </div>

            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-foreground">配置名称</span>
              <Input
                aria-label={t("Profile name")}
                required
                value={name}
                onChange={e => setName(e.target.value)}
              />
            </label>

            <div className="space-y-1.5 text-xs">
              <span className="block font-medium text-foreground">终端类型</span>
              <div role="radiogroup" aria-label="终端类型" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
                {(
                  [
                    { value: "pty", label: "TUI 交互终端" },
                    { value: "stdio", label: "stdio 标准管道" },
                  ] as const
                ).map(option => {
                  const active = driver === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={saving}
                      onClick={() => setDriver(option.value)}
                      className={cn(
                        "rounded-md px-2.5 py-1.5 text-xs font-medium transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                        active ? "bg-background text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {isProviderFlow && (
              <p className="flex items-start gap-2 rounded-xl border bg-muted/20 p-3 text-xs leading-5 text-muted-foreground">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-[#718466] dark:text-emerald-400" />
                <span>账号与调用凭据由模型网关自动提供，使用 OpenAI Responses 协议。</span>
              </p>
            )}

            <details className="rounded-xl border bg-muted/15 px-4 py-3">
              <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-foreground">
                <Settings2 className="size-3.5 text-muted-foreground" />
                <span>高级配置</span>
                <ChevronDown className="ml-auto size-3.5 text-muted-foreground" />
              </summary>
              <div className="mt-3.5 space-y-4 border-t border-border/60 pt-3.5">
                <label className="flex items-center justify-between gap-3 text-xs">
                  <span className="text-foreground">仅切换模型时继续原会话</span>
                  <Switch aria-label={t("Resume after model-only changes")} checked={resume} onCheckedChange={setResume} />
                </label>
                {!isProviderFlow && (
                  <>
                    <label className="block space-y-1.5 text-xs">
                      <span className="font-medium text-foreground">{t("Environment variables")}</span>
                      <textarea
                        aria-label={t("Environment variables")}
                        className="min-h-20 w-full rounded-lg border bg-background p-2.5 font-mono text-xs leading-5"
                        value={envText}
                        onChange={e => setEnvText(e.target.value)}
                        placeholder="KEY=VALUE"
                      />
                    </label>
                    <section aria-label={t("Secrets")} className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-xs font-medium text-foreground">额外密钥</h4>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setNewSecrets(previous => [...previous, { id: nextSecretId.current++, key: "", value: "" }])}
                        >
                          <Plus className="size-3" />
                          添加密钥
                        </Button>
                      </div>
                      {configuredKeys.filter(key => key !== apiKey).map(key => {
                        const isReplacing = Object.hasOwn(replacements, key);
                        const isCleared = clearedSecrets.includes(key);
                        return (
                          <div key={key} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                            <Input className={cn("h-8 bg-background font-mono text-xs", isCleared && "line-through opacity-50")} readOnly value={key} />
                            <Input
                              aria-label={`${t("New value for")} ${key}`}
                              className={cn("h-8 bg-background text-xs", isCleared && "opacity-50")}
                              type="password"
                              autoComplete="new-password"
                              readOnly={!isReplacing || isCleared}
                              required={isReplacing && !isCleared}
                              value={isCleared ? "" : isReplacing ? replacements[key] : "••••••••"}
                              placeholder={isCleared ? "保存后删除" : undefined}
                              onChange={e => setReplacements(previous => ({ ...previous, [key]: e.target.value }))}
                            />
                            <div className="flex items-center gap-1">
                              {!isCleared && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  onClick={() =>
                                    setReplacements(previous => {
                                      const next = { ...previous };
                                      if (isReplacing) delete next[key];
                                      else next[key] = "";
                                      return next;
                                    })
                                  }
                                >
                                  {isReplacing ? "取消" : "替换"}
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                className={isCleared ? undefined : "text-destructive hover:text-destructive"}
                                onClick={() => {
                                  setClearedSecrets(previous =>
                                    isCleared ? previous.filter(item => item !== key) : [...previous, key],
                                  );
                                  if (!isCleared) {
                                    setReplacements(previous => {
                                      const next = { ...previous };
                                      delete next[key];
                                      return next;
                                    });
                                  }
                                }}
                              >
                                {isCleared ? "撤销" : "删除"}
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                      {newSecrets.filter(row => row.id !== -1).map(secret => (
                        <div key={secret.id} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                          <Input
                            aria-label={t("New secret key")}
                            className="h-8 bg-background font-mono text-xs"
                            required
                            value={secret.key}
                            onChange={e => setNewSecrets(previous => previous.map(row => (row.id === secret.id ? { ...row, key: e.target.value } : row)))}
                            placeholder="环境变量名"
                          />
                          <Input
                            aria-label={t("New secret value")}
                            className="h-8 bg-background text-xs"
                            type="password"
                            autoComplete="new-password"
                            required
                            value={secret.value}
                            onChange={e => setNewSecrets(previous => previous.map(row => (row.id === secret.id ? { ...row, value: e.target.value } : row)))}
                          />
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={t("Remove new secret")}
                            onClick={() => setNewSecrets(previous => previous.filter(row => row.id !== secret.id))}
                          >
                            <X className="size-3" />
                          </Button>
                        </div>
                      ))}
                      {descriptor?.allowedCustomPrefixes.length ? (
                        <p className="text-[11px] text-muted-foreground">
                          {t("Allowed custom prefixes:")} {descriptor.allowedCustomPrefixes.join(", ")}
                        </p>
                      ) : null}
                    </section>
                  </>
                )}

                <section aria-label="测试配置文件" className="space-y-2.5 border-t border-border/60 pt-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-xs font-medium text-foreground">测试配置文件（可选）</h4>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        仅在点击「测试连接」时挂载到测试容器的 <code className="font-mono">$HOME</code> 下。
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(agentType === "claude"
                        ? [
                            { path: ".claude.json", sample: '{\n  "hasCompletedOnboarding": true\n}' },
                            { path: ".claude/settings.json", sample: "{\n  \n}" },
                          ]
                        : [{ path: ".codex/config.toml", sample: "" }]
                      ).map(preset => (
                        <Button
                          key={preset.path}
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={configFiles.some(file => file.path.trim() === preset.path)}
                          onClick={() =>
                            setConfigFiles(previous => [
                              ...previous,
                              { id: nextConfigFileId.current++, path: preset.path, content: preset.sample },
                            ])
                          }
                        >
                          <Plus className="size-3" />
                          {preset.path}
                        </Button>
                      ))}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          setConfigFiles(previous => [
                            ...previous,
                            { id: nextConfigFileId.current++, path: "", content: "" },
                          ])
                        }
                      >
                        <Plus className="size-3" />
                        自定义文件
                      </Button>
                    </div>
                  </div>
                  {configFiles.map(file => (
                    <div key={file.id} className="space-y-2 rounded-lg border bg-background p-2.5">
                      <div className="flex items-center gap-2">
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">$HOME/</span>
                        <Input
                          aria-label="测试配置文件路径"
                          className="h-7 bg-background font-mono text-xs"
                          required
                          value={file.path}
                          onChange={e =>
                            setConfigFiles(previous =>
                              previous.map(row => (row.id === file.id ? { ...row, path: e.target.value } : row)),
                            )
                          }
                          placeholder=".claude.json"
                        />
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="移除测试配置文件"
                          onClick={() => setConfigFiles(previous => previous.filter(row => row.id !== file.id))}
                        >
                          <X className="size-3" />
                        </Button>
                      </div>
                      <textarea
                        aria-label={`测试配置文件内容 ${file.path || file.id}`}
                        className="min-h-24 w-full rounded-md border bg-muted/20 p-2 font-mono text-xs leading-5"
                        value={file.content}
                        onChange={e =>
                          setConfigFiles(previous =>
                            previous.map(row => (row.id === file.id ? { ...row, content: e.target.value } : row)),
                          )
                        }
                        placeholder="文件内容（.json 文件会自动校验 JSON 格式）"
                      />
                    </div>
                  ))}
                </section>
              </div>
            </details>

            <p className="flex items-start gap-2 text-xs leading-5 text-muted-foreground">
              <FlaskConical className="mt-0.5 size-3.5 shrink-0" />
              <span>保存后将自动测试连接，验证通过即可设为默认。编辑现有配置会创建新版本。</span>
            </p>
          </div>
        )}
      </div>

      <footer className="flex shrink-0 items-center justify-between gap-3 border-t bg-background px-6 py-3.5">
        <span className="max-w-52 truncate text-[11px] text-muted-foreground">
          {step === 1
            ? isProviderFlow
              ? modelLabel ? `已选：${modelLabel}` : "请先选择一个模型"
              : model.trim() ? `模型：${model.trim()}` : "填写模型与 API 信息"
            : editing
              ? "保存后生成新版本并自动测试"
              : "保存后将自动测试连接"}
        </span>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={step === 1 ? onCancel : () => setStep(1)}>
            {step === 1 ? "取消" : <><ArrowLeft className="size-3.5" />上一步</>}
          </Button>
          {step === 1 ? (
            <Button key="next" type="button" size="sm" disabled={!canContinue || saving} onClick={event => { event.preventDefault(); next(); }}>
              下一步
              <ArrowRight className="size-3.5" />
            </Button>
          ) : (
            <Button key="save" type="submit" size="sm" disabled={saving}>
              {saving ? t("Saving…") : "保存配置"}
            </Button>
          )}
        </div>
      </footer>
    </form>
  );
}
