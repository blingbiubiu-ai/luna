import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  MessageSquare,
  Sparkles,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAgentBasePath, useRouteAgent } from "@/lib/agent-route";
import { useAgentOnboarding } from "@/lib/api/lineage";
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

  if (onboardingQuery.isPending) {
    return <div className="p-8 text-xs text-muted-foreground">正在加载启动引导…</div>;
  }

  const data = onboardingQuery.data;
  if (!data) {
    return <div className="p-8 text-xs text-destructive">无法加载启动引导状态，请刷新重试。</div>;
  }

  const { checks, lineage, subscription, memoryCount } = data;
  const hasLineage = subscription?.status === "active" && Boolean(lineage);
  const coreDone = Number(checks.hasModel) + Number(checks.hasWorker);
  const platformReady = checks.hasModel && checks.hasWorker;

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
        ? "已启用飞书机器人，分身将在飞书主动发起初始化与日常对话"
        : "可选 · 绑定后分身可在飞书私聊中自动打招呼，或在控制台直接开聊",
      actionLabel: checks.hasChannel ? "管理" : "去绑定",
      href: `${base}/settings/channels`,
    },
  ] as const;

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
                完成下方 2 项核心平台配置即可投入使用；每个分身在绑定机器人或收到第一条消息时会自动完成初始化引导。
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
                    <span className="font-medium text-foreground">已订阅共享记忆「{lineage.name}」</span>
                    <span className="ml-2 text-muted-foreground">已挂载 {memoryCount} 条经验，初始化与日常对话自动按需召回</span>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 px-2.5 text-xs"
                  onClick={() => appHistory.push(`${base}/memory`)}
                >
                  查看共享
                </Button>
              </div>
            )}

            {platformReady && (
              <div className="flex items-center justify-between gap-4 bg-[#f5f8f3] px-5 py-3.5 dark:bg-[#192019]">
                <div className="flex min-w-0 items-center gap-3">
                  <CheckCircle2 className="size-4 shrink-0 text-[#5b8a72] dark:text-[#7fb096]" />
                  <span className="text-xs text-foreground">
                    核心配置已就绪，给分身绑定飞书机器人或直接发起对话即可开始初始化。
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 shrink-0 px-3 text-xs"
                  onClick={() => appHistory.push(`${base}/sessions`)}
                >
                  <MessageSquare className="mr-1.5 size-3.5" />
                  去对话
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
