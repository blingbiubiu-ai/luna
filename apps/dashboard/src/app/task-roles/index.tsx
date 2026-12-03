import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  LayersIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useMemo, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SelectField } from "@/components/ui/select-field";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api/client";
import { useAgentConfigStatus, useAgentProfiles } from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/$agentId/task-roles/")({
  component: TaskRolesPage,
});

export interface AgentTaskRoleItem {
  readonly id: string;
  readonly agentId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly profileId: string;
  readonly revisionId: string;
  readonly profileName: string | null;
  readonly agentType: string | null;
  readonly model: string | null;
  readonly executionDriver: string | null;
  readonly available: boolean;
  readonly promptInstructions: string | null;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AgentTaskDefaultModel {
  readonly mode: "inherit" | "fixed";
  readonly profileId: string | null;
  readonly revisionId: string | null;
  readonly profileName: string | null;
  readonly agentType: string | null;
  readonly model: string | null;
  readonly executionDriver: string | null;
  readonly available: boolean;
  readonly updatedAt: number | null;
}

interface TaskRoleFormState {
  slug: string;
  name: string;
  description: string;
  revisionId: string;
  promptInstructions: string;
  enabled: boolean;
}

type FilterMode = "all" | "enabled" | "disabled";

const EMPTY_FORM: TaskRoleFormState = {
  slug: "",
  name: "",
  description: "",
  revisionId: "",
  promptInstructions: "",
  enabled: true,
};

const QUICK_TEMPLATES: readonly {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly hint: string;
}[] = [
  {
    slug: "coding-deep",
    name: "深度编码",
    description: "适合复杂代码重构、多文件排障、架构设计与疑难 Bug 定位等需要强推理能力的研发任务。",
    hint: "强推理模型",
  },
  {
    slug: "research",
    name: "资料调研",
    description: "适合多来源检索、竞品对比、长文档深度阅读与结构化分析总结类任务。",
    hint: "长上下文分析",
  },
  {
    slug: "fast",
    name: "快速响应",
    description: "适合简单信息查询、轻量格式整理、常规状态巡检等追求低延迟与低成本的任务。",
    hint: "轻量低延迟",
  },
];

const ERROR_MESSAGES: Record<string, string> = {
  invalid_task_role_slug: "角色标识仅支持小写字母、数字、连字符 (-) 和下划线 (_)，且需以字母或数字开头。",
  invalid_task_role_name: "请填写 1~80 字的角色名称。",
  invalid_task_role_description: "请填写 1~500 字的适用场景描述。",
  invalid_task_role_prompt: "角色指令长度不能超过 8000 字。",
  task_role_slug_conflict: "该角色标识已存在，请更换一个标识。",
  task_role_model_not_validated: "所选模型配置尚未通过连接验证，请先在模型配置页完成验证。",
  task_role_model_unavailable: "所选模型配置不可用或已被删除。",
  task_default_model_not_validated: "所选 Task 默认模型尚未通过连接验证，请先在模型配置页完成验证。",
  task_default_model_unavailable: "所选 Task 默认模型不可用或已被删除。",
};

function formatRoleError(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && ERROR_MESSAGES[code]) {
      return ERROR_MESSAGES[code];
    }
    if (error instanceof Error && error.message) {
      return error.message;
    }
  }
  return "操作失败，请稍后重试。";
}

function formatAgentType(type: string | null): string {
  if (type === "codex") return "Codex";
  if (type === "claude") return "Claude Code";
  return type ?? "";
}

function TaskRolesPage() {
  const { agentId } = Route.useParams();
  const client = useQueryClient();
  const basePath = `/agents/${encodeURIComponent(agentId)}/task-roles`;

  const rolesQuery = useQuery({
    queryKey: ["luna", "task-roles", agentId],
    queryFn: () =>
      apiFetch<{ roles: AgentTaskRoleItem[]; defaultModel?: AgentTaskDefaultModel }>(basePath),
  });
  const profilesQuery = useAgentProfiles(agentId);
  const configStatusQuery = useAgentConfigStatus(agentId);

  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<AgentTaskRoleItem | null>(null);
  const [deletingRole, setDeletingRole] = useState<AgentTaskRoleItem | null>(null);
  const [form, setForm] = useState<TaskRoleFormState>(EMPTY_FORM);
  const [showPromptField, setShowPromptField] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [defaultModelError, setDefaultModelError] = useState<string | null>(null);

  const roles = rolesQuery.data?.roles ?? [];
  const defaultModel: AgentTaskDefaultModel = rolesQuery.data?.defaultModel ?? {
    mode: "inherit",
    profileId: null,
    revisionId: null,
    profileName: null,
    agentType: null,
    model: null,
    executionDriver: null,
    available: true,
    updatedAt: null,
  };
  const activeDefault =
    configStatusQuery.data?.status === "ready" ? configStatusQuery.data.active : null;

  const profileOptions = useMemo(
    () =>
      (profilesQuery.data ?? []).map((profile) => {
        const rev = profile.latestRevision;
        const validated = rev.validationState === "validated";
        return {
          value: rev.id,
          label: `${profile.name} · ${rev.model} (${formatAgentType(profile.agentType)})${validated ? "" : " · 未验证"}`,
          model: rev.model,
          profileName: profile.name,
          agentType: profile.agentType,
          disabled: !validated,
          validated,
        };
      }),
    [profilesQuery.data],
  );

  const selectedProfile = useMemo(
    () => profileOptions.find((opt) => opt.value === form.revisionId),
    [profileOptions, form.revisionId],
  );

  const defaultModelValue =
    defaultModel.mode === "fixed" && defaultModel.revisionId ? defaultModel.revisionId : "inherit";

  const defaultModelOptions = useMemo(() => {
    const inheritLabel = activeDefault
      ? `跟随分身 / Agent 默认 · ${activeDefault.name} (${activeDefault.model})`
      : "跟随分身 / Agent 默认";
    const options: { value: string; label: string; disabled?: boolean }[] = [
      { value: "inherit", label: inheritLabel },
    ];
    if (
      defaultModel.mode === "fixed" &&
      defaultModel.revisionId &&
      !profileOptions.some((opt) => opt.value === defaultModel.revisionId)
    ) {
      const suffix = defaultModel.agentType ? ` (${formatAgentType(defaultModel.agentType)})` : "";
      options.push({
        value: defaultModel.revisionId,
        label: `${defaultModel.profileName ?? "已选配置"} · ${defaultModel.model ?? "旧版本"}${suffix}（当前已固定）`,
      });
    }
    for (const opt of profileOptions) {
      options.push({ value: opt.value, label: opt.label, disabled: opt.disabled });
    }
    return options;
  }, [activeDefault, defaultModel, profileOptions]);

  const counts = useMemo(() => {
    let enabled = 0;
    let disabled = 0;
    for (const role of roles) {
      if (role.enabled) enabled += 1;
      else disabled += 1;
    }
    return { all: roles.length, enabled, disabled };
  }, [roles]);

  const filteredRoles = useMemo(() => {
    const q = query.trim().toLowerCase();
    return roles.filter((role) => {
      if (filterMode === "enabled" && !role.enabled) return false;
      if (filterMode === "disabled" && role.enabled) return false;
      if (!q) return true;
      return (
        role.name.toLowerCase().includes(q) ||
        role.slug.toLowerCase().includes(q) ||
        role.description.toLowerCase().includes(q) ||
        (role.model ?? "").toLowerCase().includes(q) ||
        (role.profileName ?? "").toLowerCase().includes(q)
      );
    });
  }, [roles, query, filterMode]);

  const refresh = () => client.invalidateQueries({ queryKey: ["luna", "task-roles", agentId] });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        slug: form.slug.trim().toLowerCase(),
        name: form.name.trim(),
        description: form.description.trim(),
        revisionId: form.revisionId,
        promptInstructions: form.promptInstructions.trim() || null,
        enabled: form.enabled,
      };
      if (editingRole) {
        return apiFetch<{ role: AgentTaskRoleItem }>(
          `${basePath}/${encodeURIComponent(editingRole.id)}`,
          { method: "PATCH", body: JSON.stringify(payload) },
        );
      }
      return apiFetch<{ role: AgentTaskRoleItem }>(basePath, {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    onSuccess: async () => {
      await refresh();
      setSheetOpen(false);
      setEditingRole(null);
      setFormError(null);
    },
    onError: (err) => {
      setFormError(formatRoleError(err));
    },
  });

  const toggleMutation = useMutation({
    mutationFn: ({ roleId, enabled }: { roleId: string; enabled: boolean }) =>
      apiFetch<{ role: AgentTaskRoleItem }>(`${basePath}/${encodeURIComponent(roleId)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      }),
    onSuccess: () => refresh(),
  });

  const deleteMutation = useMutation({
    mutationFn: (roleId: string) =>
      apiFetch<{ ok: boolean }>(`${basePath}/${encodeURIComponent(roleId)}`, {
        method: "DELETE",
      }),
    onSuccess: async () => {
      await refresh();
      setDeletingRole(null);
    },
  });

  const saveDefaultModelMutation = useMutation({
    mutationFn: (value: string) =>
      apiFetch<{ defaultModel: AgentTaskDefaultModel }>(`${basePath}/default-model`, {
        method: "PUT",
        body: JSON.stringify(
          value === "inherit" ? { mode: "inherit" } : { mode: "fixed", revisionId: value },
        ),
      }),
    onSuccess: async () => {
      setDefaultModelError(null);
      await refresh();
    },
    onError: (err) => {
      setDefaultModelError(formatRoleError(err));
    },
  });

  const openCreate = (preset?: { slug: string; name: string; description: string }) => {
    const firstValidated = profileOptions.find((opt) => opt.validated)?.value ?? "";
    setEditingRole(null);
    setForm({
      ...EMPTY_FORM,
      slug: preset?.slug ?? "",
      name: preset?.name ?? "",
      description: preset?.description ?? "",
      revisionId: firstValidated,
    });
    setShowPromptField(false);
    setFormError(null);
    setSheetOpen(true);
  };

  const openEdit = (role: AgentTaskRoleItem) => {
    setEditingRole(role);
    setForm({
      slug: role.slug,
      name: role.name,
      description: role.description,
      revisionId: role.revisionId,
      promptInstructions: role.promptInstructions ?? "",
      enabled: role.enabled,
    });
    setShowPromptField(Boolean(role.promptInstructions));
    setFormError(null);
    setSheetOpen(true);
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 md:px-7">
      {/* Header matching Model Configuration */}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">任务角色</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            为不同能力的任务绑定专属模型；主会话派发任务时按场景自动选型，你也可以在对话中直接点名指定。
          </p>
        </div>
        <Button size="sm" onClick={() => openCreate()}>
          <PlusIcon className="size-3.5" />
          新增角色
        </Button>
      </header>

      {/* Sage-tinted overview card matching Luna Model Configuration */}
      <section className="rounded-2xl border bg-[#f7f9f3] p-5 dark:bg-card">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[#e9eee1] text-[#566847] dark:bg-accent dark:text-foreground">
            <LayersIcon className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Task 默认模型（未指定角色时优先使用）
              </span>
              {defaultModel.mode === "fixed" ? (
                defaultModel.available ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#e9eee1] px-2 py-0.5 text-[11px] font-medium text-[#566847] dark:bg-accent dark:text-foreground">
                    <span className="size-1.5 rounded-full bg-[#748960]" />
                    已固定
                  </span>
                ) : (
                  <Badge variant="destructive" className="h-5 px-1.5 text-[10px]">
                    模型不可用
                  </Badge>
                )
              ) : (
                <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                  跟随分身 / Agent 默认
                </span>
              )}
              {counts.enabled > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-[#e9eee1] px-2 py-0.5 text-[11px] font-medium text-[#566847] dark:bg-accent dark:text-foreground">
                  <span className="size-1.5 rounded-full bg-[#748960]" />
                  {counts.enabled} 个角色生效中
                </span>
              ) : null}
            </div>
            <h2 className="mt-0.5 truncate text-base font-semibold tracking-tight text-foreground">
              {defaultModel.mode === "fixed"
                ? `${defaultModel.profileName ?? "已选配置"} · ${defaultModel.model ?? "未知模型"}${defaultModel.agentType ? ` · ${formatAgentType(defaultModel.agentType)}` : ""}`
                : activeDefault
                  ? `${activeDefault.name} · ${activeDefault.model} · ${formatAgentType(activeDefault.agentType)}`
                  : "尚未激活默认模型"}
            </h2>
          </div>
          <div className="w-full sm:w-80">
            <SelectField
              aria-label="Task 默认模型"
              value={defaultModelValue}
              fullWidth
              disabled={saveDefaultModelMutation.isPending || rolesQuery.isLoading}
              onValueChange={(value) => {
                if (value !== defaultModelValue) {
                  saveDefaultModelMutation.mutate(value);
                }
              }}
              options={defaultModelOptions}
            />
          </div>
        </div>
        {defaultModelError && (
          <p
            role="alert"
            className="mt-3 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          >
            {defaultModelError}
          </p>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-border/60 pt-3 text-xs text-muted-foreground">
          <span>解析优先级：任务指定角色 → Task 默认模型 → 分身固定模型 → Agent 默认模型</span>
          <span>未配置或全部停用时零额外上下文开销</span>
        </div>
      </section>

      {rolesQuery.error && (
        <p
          role="alert"
          className="rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-xs text-destructive"
        >
          无法加载任务角色：{rolesQuery.error.message}
        </p>
      )}

      {/* Main content card matching Luna's rounded-2xl card container */}
      <section className="rounded-2xl border bg-card p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <nav aria-label="角色状态筛选" className="flex flex-wrap gap-1">
            {(
              [
                { key: "all", label: "全部角色", count: counts.all },
                { key: "enabled", label: "已启用", count: counts.enabled },
                { key: "disabled", label: "已停用", count: counts.disabled },
              ] as const
            ).map((tab) => {
              const active = filterMode === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilterMode(tab.key)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "bg-[#e9eee1] text-[#566847] dark:bg-accent dark:text-foreground"
                      : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                  )}
                >
                  {tab.label}
                  <span className="text-[11px] opacity-75">{tab.count}</span>
                </button>
              );
            })}
          </nav>

          {roles.length > 0 && (
            <div className="relative w-full sm:w-64">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索名称、标识或模型…"
                className="h-8 pl-8 text-xs"
              />
            </div>
          )}
        </div>

        {rolesQuery.isLoading ? (
          <div className="space-y-3 py-2">
            {Array.from({ length: 3 }).map((_, index) => (
              <Skeleton key={index} className="h-16 w-full rounded-xl" />
            ))}
          </div>
        ) : roles.length === 0 ? (
          <div className="space-y-4 py-2">
            <div className="text-xs text-muted-foreground">
              暂未配置任务角色。你可以从以下常见角色模板快速开始，或点击右上角「新增角色」自由定义：
            </div>
            <div className="grid gap-3 md:grid-cols-3">
              {QUICK_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.slug}
                  type="button"
                  onClick={() => openCreate(tpl)}
                  className="group flex flex-col justify-between gap-3 rounded-xl border border-border/70 bg-background/60 p-4 text-left transition-all hover:border-[#748960]/60 hover:bg-[#f7f9f3]/70 dark:hover:bg-accent/40"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-foreground">{tpl.name}</span>
                      <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {tpl.hint}
                      </span>
                    </div>
                    <code className="block font-mono text-[11px] text-[#566847] dark:text-muted-foreground">
                      {tpl.slug}
                    </code>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {tpl.description}
                    </p>
                  </div>
                  <div className="flex items-center gap-1 text-xs font-medium text-[#566847] opacity-85 transition-opacity group-hover:opacity-100 dark:text-foreground">
                    <PlusIcon className="size-3.5" />
                    使用此模板
                  </div>
                </button>
              ))}
            </div>
          </div>
        ) : filteredRoles.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted-foreground">
            没有匹配当前筛选条件的任务角色。
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {filteredRoles.map((role) => (
              <div
                key={role.id}
                className={cn(
                  "flex flex-col gap-3 py-3.5 transition-opacity first:pt-1 last:pb-1 sm:flex-row sm:items-center sm:justify-between",
                  !role.enabled && "opacity-60",
                )}
              >
                {/* Left: Role name, slug, description */}
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">{role.name}</span>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {role.slug}
                    </code>
                    {role.promptInstructions ? (
                      <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-normal">
                        含专属指令
                      </Badge>
                    ) : null}
                    {!role.available && (
                      <Badge variant="destructive" className="h-5 px-1.5 text-[10px]">
                        模型不可用
                      </Badge>
                    )}
                  </div>
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {role.description}
                  </p>
                </div>

                {/* Middle: Bound model info (clean, no boxy border clutter) */}
                <div className="flex shrink-0 flex-col gap-0.5 sm:w-56 sm:text-right">
                  <div className="flex items-center gap-1.5 sm:justify-end">
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        role.available ? "bg-[#748960]" : "bg-destructive",
                      )}
                    />
                    <span className="truncate font-mono text-xs font-medium text-foreground">
                      {role.model ?? "未找到模型"}
                    </span>
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {role.profileName ?? "配置已失效"}
                    {role.agentType ? ` · ${formatAgentType(role.agentType)}` : ""}
                  </div>
                </div>

                {/* Right: Toggle + Actions */}
                <div className="flex shrink-0 items-center gap-1.5 sm:pl-2">
                  <Switch
                    aria-label={`启用角色 ${role.name}`}
                    checked={role.enabled}
                    disabled={toggleMutation.isPending}
                    onCheckedChange={(enabled) =>
                      toggleMutation.mutate({ roleId: role.id, enabled })
                    }
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-8 text-muted-foreground hover:text-foreground"
                    aria-label={`编辑角色 ${role.name}`}
                    onClick={() => openEdit(role)}
                  >
                    <PencilIcon className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-8 text-muted-foreground hover:text-destructive"
                    aria-label={`删除角色 ${role.name}`}
                    onClick={() => setDeletingRole(role)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Right-side editor Sheet */}
      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
          <SheetHeader className="border-b px-6 py-4">
            <SheetTitle>{editingRole ? "编辑任务角色" : "新增任务角色"}</SheetTitle>
            <SheetDescription>
              定义角色定位与底层模型。建议每个 Agent 保持 3～5 个职责清晰的角色，便于主会话精准路由。
            </SheetDescription>
          </SheetHeader>

          <form
            id="task-role-form"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            onSubmit={(e) => {
              e.preventDefault();
              saveMutation.mutate();
            }}
          >
            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-5 p-6">
                <div className="space-y-3">
                  <div className="text-xs font-medium text-muted-foreground">基础信息</div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1.5 text-xs font-medium">
                      <span>角色名称</span>
                      <Input
                        required
                        maxLength={80}
                        placeholder="例如：深度编码"
                        value={form.name}
                        onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                      />
                    </label>
                    <label className="block space-y-1.5 text-xs font-medium">
                      <span>角色标识（slug）</span>
                      <Input
                        required
                        maxLength={48}
                        placeholder="例如：coding-deep"
                        className="font-mono"
                        value={form.slug}
                        onChange={(e) => setForm((prev) => ({ ...prev, slug: e.target.value }))}
                      />
                    </label>
                  </div>
                  <label className="block space-y-1.5 text-xs font-medium">
                    <div className="flex items-center justify-between">
                      <span>适用场景描述</span>
                      <span className="font-normal text-muted-foreground">
                        {form.description.length} / 500
                      </span>
                    </div>
                    <Textarea
                      required
                      rows={3}
                      maxLength={500}
                      placeholder="用 1~2 句话说明什么任务应该交给这个角色，主会话将直接依据此描述选型。"
                      value={form.description}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, description: e.target.value }))
                      }
                    />
                  </label>
                </div>

                <Separator />

                <div className="space-y-3">
                  <div className="text-xs font-medium text-muted-foreground">能力模型</div>
                  <label className="block space-y-1.5 text-xs font-medium">
                    <span>绑定模型配置</span>
                    <SelectField
                      aria-label="绑定模型配置"
                      value={form.revisionId}
                      fullWidth
                      placeholder={
                        profileOptions.length > 0
                          ? "选择已通过连接验证的模型配置"
                          : "请先在模型配置页添加并验证模型"
                      }
                      onValueChange={(revisionId) =>
                        setForm((prev) => ({ ...prev, revisionId }))
                      }
                      options={profileOptions}
                    />
                    <p className="text-[11px] font-normal text-muted-foreground">
                      仅可绑定已通过连接验证的账户模型配置；未验证的配置会置灰显示。
                    </p>
                  </label>

                  <div className="flex items-center justify-between rounded-xl border bg-muted/25 px-3.5 py-2.5">
                    <div>
                      <div className="text-xs font-medium">启用该角色</div>
                      <div className="text-[11px] text-muted-foreground">
                        停用后主会话不会在派发任务时看到此角色。
                      </div>
                    </div>
                    <Switch
                      checked={form.enabled}
                      onCheckedChange={(enabled) => setForm((prev) => ({ ...prev, enabled }))}
                    />
                  </div>
                </div>

                <Separator />

                <div className="space-y-2">
                  <div className="text-xs font-medium text-muted-foreground">主会话路由预览</div>
                  <div className="rounded-xl border border-border/70 bg-[#f7f9f3]/80 p-3.5 font-mono text-[11px] leading-relaxed text-muted-foreground dark:bg-muted/30">
                    <div>
                      <span className="text-foreground">role:</span>{" "}
                      {form.slug.trim().toLowerCase() || "your-role-slug"}
                    </div>
                    <div>
                      <span className="text-foreground">name:</span> {form.name.trim() || "角色名称"}
                    </div>
                    <div>
                      <span className="text-foreground">model:</span>{" "}
                      {selectedProfile?.model ?? "未选择模型"}
                    </div>
                    <div className="mt-1 whitespace-pre-wrap">
                      <span className="text-foreground">description:</span>{" "}
                      {form.description.trim() || "主会话将根据此描述判断是否选用该角色…"}
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                    onClick={() => setShowPromptField((v) => !v)}
                  >
                    {showPromptField ? (
                      <ChevronDownIcon className="size-3.5" />
                    ) : (
                      <ChevronRightIcon className="size-3.5" />
                    )}
                    角色指令（预留 Prompt，可选）
                  </button>
                  {showPromptField && (
                    <div className="space-y-1.5">
                      <Textarea
                        rows={4}
                        maxLength={8000}
                        placeholder="可选：为该角色补充专属执行心法、代码规范或输出格式要求，任务启动时将自动注入。"
                        value={form.promptInstructions}
                        onChange={(e) =>
                          setForm((prev) => ({ ...prev, promptInstructions: e.target.value }))
                        }
                      />
                      <p className="text-[11px] text-muted-foreground">
                        留空时仅切换底层能力模型，不注入额外指令。
                      </p>
                    </div>
                  )}
                </div>

                {formError && (
                  <p
                    role="alert"
                    className="rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                  >
                    {formError}
                  </p>
                )}
              </div>
            </ScrollArea>

            <SheetFooter className="border-t px-6 py-4">
              <Button type="button" variant="outline" onClick={() => setSheetOpen(false)}>
                取消
              </Button>
              <Button
                type="submit"
                disabled={
                  saveMutation.isPending ||
                  !form.name.trim() ||
                  !form.slug.trim() ||
                  !form.description.trim() ||
                  !form.revisionId
                }
              >
                {saveMutation.isPending
                  ? "保存中…"
                  : editingRole
                    ? "保存修改"
                    : "创建角色"}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>

      {/* Delete confirmation */}
      <AlertDialog
        open={Boolean(deletingRole)}
        onOpenChange={(open) => !open && setDeletingRole(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除任务角色「{deletingRole?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后主会话将无法再选择该角色；历史任务记录会保留角色标识留痕，进行中的任务不受影响。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deletingRole && deleteMutation.mutate(deletingRole.id)}
            >
              {deleteMutation.isPending ? "删除中…" : "确认删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
