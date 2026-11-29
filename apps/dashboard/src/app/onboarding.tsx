import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FileText,
  GitBranch,
  MessageSquare,
  Play,
  Sparkles,
  UserCheck,
  Wrench,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAgentBasePath, useRouteAgent } from "@/lib/agent-route";
import { useAgentOnboarding, useLaunchAgentOnboarding } from "@/lib/api/lineage";
import { appHistory } from "@/lib/app-history";

export const Route = createFileRoute("/$agentId/onboarding/")({ component: AgentOnboardingPage });

function AgentOnboardingPage() {
  return <AgentOnboardingView />;
}

export function AgentOnboardingView({
  embedded = false,
  onViewOverview,
}: {
  embedded?: boolean;
  onViewOverview?: () => void;
} = {}) {
  const agent = useRouteAgent();
  const base = useAgentBasePath();
  const onboardingQuery = useAgentOnboarding(agent.id);
  const launchOnboarding = useLaunchAgentOnboarding(agent.id);

  if (onboardingQuery.isPending) {
    return <div className="p-8 text-xs text-muted-foreground">正在加载启动引导…</div>;
  }

  const data = onboardingQuery.data;
  if (!data) {
    return <div className="p-8 text-xs text-destructive">无法加载启动引导状态，请刷新重试。</div>;
  }

  const { checks, lineage, subscription, memoryCount, shadowOnboardings } = data;
  const onboarding = lineage?.template.onboarding;
  const hasLineage = subscription?.status === "active" && Boolean(lineage);
  const coreDone = Number(checks.hasModel) + Number(checks.hasWorker);
  const platformReady = checks.hasModel && checks.hasWorker;
  const singleShadow = shadowOnboardings.length === 1 ? shadowOnboardings[0]! : null;
  const unlaunchedCount = shadowOnboardings.filter(s => !s.sessionId).length;
  const allLaunched = shadowOnboardings.length > 0 && unlaunchedCount === 0;

  const handleLaunch = (shadowId?: string) => {
    launchOnboarding.mutate(shadowId, {
      onSuccess: ({ launched }) => {
        if (launched.length === 1 && launched[0]?.sessionId) {
          appHistory.push(`${base}/sessions/${encodeURIComponent(launched[0].sessionId)}`);
        }
      },
    });
  };

  const rows = [
    {
      step: "1",
      done: checks.hasModel,
      optional: false,
      title: "配置模型",
      desc: checks.hasModel ? "已激活可用模型，可正常推理对话" : "必选 · 配置并激活至少一个模型",
      actionLabel: checks.hasModel ? "查看" : "去配置",
      href: `${base}/settings/agents`,
    },
    {
      step: "2",
      done: checks.hasWorker,
      optional: false,
      title: "连接执行环境（托管容器 / Worker）",
      desc: checks.hasWorker ? "已接入可用执行环境" : "必选 · 分配托管容器或绑定本地 Worker",
      actionLabel: checks.hasWorker ? "管理" : "去配置",
      href: `${base}/settings/containers`,
    },
    {
      step: "3",
      done: checks.hasChannel,
      optional: true,
      title: "绑定飞书机器人",
      desc: checks.hasChannel
        ? "已启用飞书机器人，启动后将优先在飞书发起对话"
        : "可选 · 绑定后启动初始化与日常对话将优先走飞书机器人",
      actionLabel: checks.hasChannel ? "管理" : "去绑定",
      href: `${base}/settings/channels`,
    },
  ] as const;

  const initItems: Array<{ icon: typeof UserCheck; title: string; desc: string }> = [
    { icon: UserCheck, title: "对齐定位与边界", desc: "确认分工与请示规则" },
  ];
  if (hasLineage && onboarding) {
    const toolsCount = onboarding.tools?.length ?? 0;
    if (toolsCount > 0) {
      initItems.push({
        icon: Wrench,
        title: "检查与安装工具",
        desc: `传承清单 ${toolsCount} 项工具`,
      });
    }
    const reposCount = onboarding.repos?.length ?? 0;
    const hasGit = Boolean(onboarding.gitSshGuide?.trim()) || reposCount > 0;
    if (hasGit) {
      initItems.push({
        icon: GitBranch,
        title: "配置 Git 与仓库",
        desc: reposCount > 0 ? `配置 SSH 并拉取 ${reposCount} 个仓库` : "按传承指引配置 SSH / Git",
      });
    }
    if (onboarding.customInstructions?.trim()) {
      initItems.push({
        icon: FileText,
        title: "传承补充要求",
        desc: "按传承模板逐项确认",
      });
    }
  }

  return (
    <main className="min-h-0 flex-1 overflow-y-auto bg-background">
      <div className="mx-auto max-w-2xl space-y-6 px-6 py-8">
        {/* Clean Minimal Header */}
        <header className="space-y-3">
          {!embedded && (
            <button
              type="button"
              onClick={() => appHistory.push(base)}
              className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" />
              返回概览
            </button>
          )}

          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight text-foreground">快速启动引导</h1>
                <Badge variant="secondary" className="text-xs">{agent.name}</Badge>
                {hasLineage && lineage && (
                  <Badge variant="outline" className="text-xs">{lineage.name}</Badge>
                )}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {onboarding?.welcomeNote?.trim()
                  || "完成下方 2 项核心平台配置即可启动使用；飞书机器人可按需绑定。"}
              </p>
            </div>
            {embedded && onViewOverview && (
              <button
                type="button"
                onClick={onViewOverview}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 pt-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                查看运行概览
                <ArrowRight className="size-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-3 pt-1">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full rounded-full bg-[#5b8a72] transition-all dark:bg-[#7fb096]"
                style={{ width: `${Math.round((coreDone / 2) * 100)}%` }}
              />
            </div>
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              核心进度 {coreDone} / 2
            </span>
          </div>
        </header>

        {/* Single Unified Platform Checklist Card */}
        <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-[0_2px_6px_#00000004]">
          <div className="divide-y divide-border">
            {rows.map(row => (
              <div key={row.step} className="flex items-center justify-between gap-4 px-5 py-4">
                <div className="flex min-w-0 items-center gap-3.5">
                  {row.done ? (
                    <CheckCircle2 className="size-5 shrink-0 text-[#5b8a72] dark:text-[#7fb096]" />
                  ) : (
                    <span
                      className={`grid size-5 shrink-0 place-items-center rounded-full font-mono text-[11px] font-semibold ${
                        row.optional
                          ? "bg-muted text-muted-foreground"
                          : "bg-[#b07d4f]/15 text-[#9a6738] dark:bg-[#d1a273]/20 dark:text-[#e0b68a]"
                      }`}
                    >
                      {row.step}
                    </span>
                  )}
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{row.title}</span>
                      {row.optional && <Badge variant="outline" className="px-1.5 py-0 text-[10px]">可选</Badge>}
                    </div>
                    <p className="text-xs text-muted-foreground">{row.desc}</p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={row.done ? "ghost" : row.optional ? "secondary" : "default"}
                  className="h-8 shrink-0 px-3 text-xs"
                  onClick={() => appHistory.push(row.href)}
                >
                  {row.actionLabel}
                  <ArrowRight className="ml-1 size-3.5" />
                </Button>
              </div>
            ))}

            {hasLineage && lineage && (
              <div className="flex items-center justify-between gap-4 bg-muted/20 px-5 py-3.5">
                <div className="flex min-w-0 items-center gap-3.5">
                  <Sparkles className="size-4 shrink-0 text-[#5b8a72] dark:text-[#7fb096]" />
                  <div className="min-w-0 text-xs">
                    <span className="font-medium text-foreground">已接收传承「{lineage.name}」</span>
                    <span className="ml-2 text-muted-foreground">已挂载 {memoryCount} 条经验，对话时按需召回</span>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 px-2.5 text-xs"
                  onClick={() => appHistory.push(`${base}/memory`)}
                >
                  查看传承
                </Button>
              </div>
            )}
          </div>
        </section>

        {/* Next Step: User-Triggered Launch Card */}
        <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-[0_2px_6px_#00000004]">
          <div className="flex items-center justify-between gap-4 px-5 py-4">
            <div className="flex min-w-0 flex-1 items-center gap-3.5">
              <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-[#5b8a72]/10 text-[#5b8a72] dark:bg-[#7fb096]/15 dark:text-[#7fb096]">
                <Sparkles className="size-4" />
              </div>
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-medium text-foreground">启动 Agent 初始化</h2>
                  <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                    下一步
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {initItems.length > 1
                    ? "完成上方模型与执行环境配置后点击启动；若已绑定飞书机器人将优先发往飞书，否则在控制台按传承清单完成初始化"
                    : "完成上方模型与执行环境配置后点击启动；若已绑定飞书机器人将优先发往飞书，否则在控制台对齐工作定位与请示边界"}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {!platformReady ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-[#b07d4f]/10 px-2.5 py-1 text-[11px] font-medium text-[#8f5f35] dark:bg-[#d1a273]/15 dark:text-[#e0b68a]">
                  <span className="size-1.5 rounded-full bg-[#b07d4f] dark:bg-[#d1a273]" />
                  等待平台就绪
                </span>
              ) : allLaunched && singleShadow?.sessionId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-3 text-xs"
                  onClick={() => appHistory.push(`${base}/sessions/${encodeURIComponent(singleShadow.sessionId!)}`)}
                >
                  <MessageSquare className="mr-1.5 size-3.5" />
                  打开对话
                </Button>
              ) : allLaunched ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-[#5b8a72]/10 px-2.5 py-1 text-[11px] font-medium text-[#456e59] dark:bg-[#7fb096]/15 dark:text-[#9cc7b0]">
                  <span className="size-1.5 rounded-full bg-[#5b8a72] dark:bg-[#7fb096]" />
                  已全部启动
                </span>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  className="h-8 px-3 text-xs"
                  disabled={launchOnboarding.isPending}
                  onClick={() => handleLaunch()}
                >
                  <Play className="mr-1.5 size-3.5" />
                  {launchOnboarding.isPending ? "正在启动…" : "完成配置并启动"}
                </Button>
              )}
            </div>
          </div>

          {initItems.length > 1 && (
            <div className={`grid grid-cols-1 gap-3 border-t border-border/70 bg-muted/25 px-5 py-3.5 ${initItems.length === 2 ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}>
              {initItems.map(item => {
                const Icon = item.icon;
                return (
                  <div key={item.title} className="flex items-start gap-2.5">
                    <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-foreground">{item.title}</div>
                      <div className="text-[11px] text-muted-foreground">{item.desc}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {shadowOnboardings.length > 1 && (
            <div className="divide-y divide-border/70 border-t border-border/70">
              {shadowOnboardings.map(s => (
                <div key={s.shadowId} className="flex items-center justify-between gap-3 px-5 py-2.5 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium text-foreground">{s.shadowName}</span>
                    <span className="truncate text-muted-foreground">
                      {s.sessionId ? "已发起初始化对话" : platformReady ? "待启动" : "等待平台就绪"}
                    </span>
                  </div>
                  {s.sessionId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0 px-2.5 text-xs"
                      onClick={() => appHistory.push(`${base}/sessions/${encodeURIComponent(s.sessionId!)}`)}
                    >
                      <MessageSquare className="mr-1 size-3" />
                      打开对话
                    </Button>
                  ) : platformReady ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 px-2.5 text-xs"
                      disabled={launchOnboarding.isPending}
                      onClick={() => handleLaunch(s.shadowId)}
                    >
                      启动
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {launchOnboarding.isError && (
            <div className="border-t border-border/70 px-5 py-2.5 text-xs text-destructive">
              {launchOnboarding.error instanceof Error ? launchOnboarding.error.message : "启动失败，请先确认模型与执行环境已就绪。"}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
