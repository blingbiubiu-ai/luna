import { AgentTeamSection } from "@/components/agent-team-section";
import { AgentAdminsSection } from "@/components/agent-admins-section";
import type { DashboardAgentChoice } from "@/lib/api/hooks";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { KnowledgeSourceSettings } from "./knowledge-source";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { useRouteAgent } from "@/lib/agent-route";
import { apiFetch } from "@/lib/api/client";

export const Route = createFileRoute("/$agentId/settings/general/")({ component: AgentSettingsPage });

export interface QuietHoursWindow {
  start: string;
  end: string;
}
export interface ProactivitySettings {
  heartbeatIntervalMs?: number | null;
  heartbeatApprovalRequired?: boolean | null;
  outboundPerSessionPerHour?: number | null;
  outboundPerRecipientPerDay?: number | null;
  outboundDedupWindowMs?: number | null;
  quietHours?: QuietHoursWindow | false | null;
  askDefaultExpiresMs?: number | null;
  scheduleFailureNotifyIntervalMs?: number | null;
}
export interface ProactivityDefaults {
  heartbeatIntervalMs: number;
  heartbeatApprovalRequired: boolean;
  outboundPerSessionPerHour: number;
  outboundPerRecipientPerDay: number;
  outboundDedupWindowMs: number;
  quietHours: QuietHoursWindow | null;
  askDefaultExpiresMs: number;
  scheduleFailureNotifyIntervalMs: number;
}
export interface AgentSettings {
  inbound: { processingReaction: boolean };
  main: { taskProgressCard: { send: boolean; sendOnQuietRuns?: boolean } };
  pty?: { idleTimeoutMinutes: number };
  container?: { idleStopMinutes: number };
  messages?: MessageSettings;
  listening?: ListeningSettings;
  proactivity?: ProactivitySettings;
}

const FALLBACK_PROACTIVITY_DEFAULTS: ProactivityDefaults = {
  heartbeatIntervalMs: 30 * 60_000,
  heartbeatApprovalRequired: true,
  outboundPerSessionPerHour: 3,
  outboundPerRecipientPerDay: 10,
  outboundDedupWindowMs: 24 * 3_600_000,
  quietHours: null,
  askDefaultExpiresMs: 120 * 60_000,
  scheduleFailureNotifyIntervalMs: 24 * 3_600_000,
};

type NumericProactivitySetting = Exclude<
  keyof ProactivitySettings,
  "quietHours" | "heartbeatApprovalRequired"
>;
const PROACTIVITY_FIELDS: Record<
  NumericProactivitySetting,
  { label: string; hint: string; unit: string; scale: number; min: number; max: number; step: number }
> = {
  heartbeatIntervalMs: {
    label: "分身心跳间隔（分钟）",
    hint: "有新消息、Task 或定时事件时按此最小间隔自驱唤醒；0 关闭该智能体心跳。",
    unit: "分钟",
    scale: 60_000,
    min: 0,
    max: 43200,
    step: 1,
  },
  outboundPerSessionPerHour: {
    label: "单会话每小时主动发言上限（条）",
    hint: "同一会话每小时最多发送多少条主动通知；0 不限制。",
    unit: "条",
    scale: 1,
    min: 0,
    max: 1000,
    step: 1,
  },
  outboundPerRecipientPerDay: {
    label: "单接收人每日主动发言上限（条）",
    hint: "同一用户每天最多收到多少条主动私聊通知；0 不限制。",
    unit: "条",
    scale: 1,
    min: 0,
    max: 1000,
    step: 1,
  },
  outboundDedupWindowMs: {
    label: "相同主动消息去重窗口（小时）",
    hint: "窗口内完全相同的主动通知会被拦截；0 关闭去重。",
    unit: "小时",
    scale: 3_600_000,
    min: 0,
    max: 720,
    step: 1,
  },
  askDefaultExpiresMs: {
    label: "主动提问（Ask）默认过期（分钟）",
    hint: "未单独指定过期时间时，跨会话提问等待回复的时长。",
    unit: "分钟",
    scale: 60_000,
    min: 1,
    max: 43200,
    step: 1,
  },
  scheduleFailureNotifyIntervalMs: {
    label: "定时失败通知最小间隔（小时）",
    hint: "同一计划任务执行失败向 Owner 发送告警的冷却时间；0 关闭告警。",
    unit: "小时",
    scale: 3_600_000,
    min: 0,
    max: 720,
    step: 1,
  },
};

/** Listening in group chats: when overheard messages are given to the Runner together. Times are in milliseconds. */
export interface ListeningSettings {
  defaultEnabled: boolean;
  quietMs: number;
  batchSize: number;
  maxWaitMs: number;
  backoffMaxMs: number;
  maxTurnsPerHour: number;
}
const DEFAULT_LISTENING: ListeningSettings = { defaultEnabled: false, quietMs: 30000, batchSize: 10, maxWaitMs: 180000, backoffMaxMs: 600000, maxTurnsPerHour: 12 };

type ListeningNumber = Exclude<keyof ListeningSettings, "defaultEnabled">;
const LISTENING_FIELDS: Record<ListeningNumber, { label: string; hint: string; unit: string; scale: number; min: number; max: number; step: number }> = {
  quietMs: { label: "群里安静多久后看一批（秒）", hint: "最后一条消息之后这么久没人说话，就把攒下的消息交给分身。", unit: "秒", scale: 1000, min: 5, max: 3600, step: 1 },
  batchSize: { label: "攒够几条就看", hint: "不等安静，攒到这么多条就交给分身。", unit: "条", scale: 1, min: 1, max: 100, step: 1 },
  maxWaitMs: { label: "最长攒多久（分钟）", hint: "从第一条消息起最多等这么久。", unit: "分钟", scale: 60000, min: 0.5, max: 60, step: 0.5 },
  backoffMaxMs: { label: "连续沉默后的间隔上限（分钟）", hint: "分身每次看完不说话，下次等待时间翻倍，最长到这个值；它开口或被 @ 后恢复。", unit: "分钟", scale: 60000, min: 0.5, max: 1440, step: 0.5 },
  maxTurnsPerHour: { label: "每个群每小时最多几轮", hint: "一个群一小时内最多旁听这么多轮，超出的消息攒到下一小时或有人 @ 时一起看。", unit: "轮", scale: 1, min: 1, max: 120, step: 1 },
};


/** How incoming messages become Runner turns; a field left out follows the Service configuration. */
export interface MessageSettings {
  coalesceIdleMs?: number;
  coalesceMaxWaitMs?: number;
  maxBatchSize?: number;
  groupBotAliases?: string[];
  followupWindowMs?: number;
  followupMaxMessages?: number;
  followupSenders?: FollowupSenders;
  followupInterruptOnOtherUser?: boolean;
  followupRecentMessages?: number;
  contextWindowMs?: number;
  contextMaxMessages?: number;
  contextMaxChars?: number;
  contextRecentUnprocessedMessages?: number;
}
export type FollowupSenders = "requester_only" | "requester_and_reporters";
export type MessageDefaults = Required<MessageSettings>;

/** The Service defaults, used until the server has said what they are. */
const FALLBACK_MESSAGE_DEFAULTS: MessageDefaults = {
  coalesceIdleMs: 1200, coalesceMaxWaitMs: 5000, maxBatchSize: 8, groupBotAliases: [],
  followupWindowMs: 300000, followupMaxMessages: 8, followupSenders: "requester_and_reporters",
  followupInterruptOnOtherUser: true, followupRecentMessages: 3,
  contextWindowMs: 300000, contextMaxMessages: 12, contextMaxChars: 6000, contextRecentUnprocessedMessages: 10,
};

type NumericMessageSetting = { [K in keyof MessageSettings]-?: MessageSettings[K] extends number | undefined ? K : never }[keyof MessageSettings];

/** Each number setting as shown on the page: the unit it is edited in and its allowed range in that unit. */
const NUMBER_FIELDS: Record<NumericMessageSetting, { label: string; hint: string; unit: string; scale: number; min: number; max: number; step: number }> = {
  coalesceIdleMs: { label: "合并等待（秒）", hint: "会话空闲时收到一条消息，等同一个人在这段时间内继续发，再一起交给分身。", unit: "秒", scale: 1000, min: 0.1, max: 60, step: 0.1 },
  coalesceMaxWaitMs: { label: "最长合并时间（秒）", hint: "从第一条消息起最多等这么久，不能短于合并等待。", unit: "秒", scale: 1000, min: 0.1, max: 300, step: 0.1 },
  maxBatchSize: { label: "每轮最多几条", hint: "一轮最多合并同一个人的几条消息。", unit: "条", scale: 1, min: 1, max: 50, step: 1 },
  followupWindowMs: { label: "追问有效时长（分钟）", hint: "群里有人叫过分身后，这段时间内不 @ 也算在叫它；0 表示关闭追问。", unit: "分钟", scale: 60000, min: 0, max: 60, step: 1 },
  followupMaxMessages: { label: "追问最多几条", hint: "一次唤醒之后最多把几条不 @ 的消息当作追问。", unit: "条", scale: 1, min: 0, max: 50, step: 1 },
  followupRecentMessages: { label: "判断追问时看最近几条", hint: "判断话题有没有转移、以及唤醒时至少带几条最近消息。", unit: "条", scale: 1, min: 0, max: 20, step: 1 },
  contextWindowMs: { label: "上下文时间窗口（分钟）", hint: "群里被叫时，把这段时间内的群消息作为上下文一起交给分身。", unit: "分钟", scale: 60000, min: 0, max: 1440, step: 1 },
  contextMaxMessages: { label: "上下文最多几条", hint: "带进去的群消息条数上限。", unit: "条", scale: 1, min: 0, max: 100, step: 1 },
  contextMaxChars: { label: "上下文最多多少字", hint: "带进去的群消息总字数上限。", unit: "字", scale: 1, min: 0, max: 50000, step: 100 },
  contextRecentUnprocessedMessages: { label: "补充未处理消息条数", hint: "时间窗口内消息太少时，最多再补几条还没交给过分身的消息。", unit: "条", scale: 1, min: 0, max: 100, step: 1 },
};

/** Whether a value typed in a field's unit is allowed; the stored value is in milliseconds or a count. */
function validNumber(field: NumericMessageSetting, shown: number): boolean {
  const { min, max, scale } = NUMBER_FIELDS[field];
  if (!Number.isFinite(shown) || shown < min || shown > max) return false;
  // Counts are whole numbers; a time may have a fraction as long as it is a whole number of milliseconds.
  return scale === 1 ? Number.isInteger(shown) : Math.abs(shown * scale - Math.round(shown * scale)) < 1e-6;
}

const PTY_TIMEOUT_PRESETS: ReadonlyArray<{ readonly minutes: number; readonly label: string }> = [
  { minutes: 5, label: "5 分钟" },
  { minutes: 10, label: "10 分钟（默认）" },
  { minutes: 30, label: "30 分钟" },
  { minutes: 60, label: "1 小时" },
  { minutes: 120, label: "2 小时" },
  { minutes: 360, label: "6 小时" },
  { minutes: 1440, label: "24 小时" },
  { minutes: 0, label: "常驻不自动休眠" },
];

const CONTAINER_IDLE_STOP_PRESETS = [
  { minutes: 0, label: "常驻不挂起（默认）" },
  { minutes: 30, label: "30 分钟" },
  { minutes: 60, label: "1 小时" },
  { minutes: 120, label: "2 小时" },
  { minutes: 360, label: "6 小时" },
  { minutes: 1440, label: "24 小时" },
] as const;

function normalizeSettings(settings: AgentSettings): Required<AgentSettings> {
  return {
    inbound: settings.inbound,
    main: settings.main,
    pty: { idleTimeoutMinutes: settings.pty?.idleTimeoutMinutes ?? 10 },
    container: { idleStopMinutes: settings.container?.idleStopMinutes ?? 0 },
    messages: settings.messages ?? {},
    listening: settings.listening ?? DEFAULT_LISTENING,
    proactivity: settings.proactivity ?? {},
  };
}

function AgentSettingsPage() {
  const agent = useRouteAgent();
  return <AgentSettingsLoader key={agent.id} agentId={agent.id} agentName={agent.name} agent={agent} />;
}

function AgentSettingsLoader({ agentId, agentName, agent }: { agentId: string; agentName: string; agent: DashboardAgentChoice }) {
  const client = useQueryClient();
  const path = `/agents/${encodeURIComponent(agentId)}/settings`;
  const query = useQuery({
    queryKey: [path],
    queryFn: ({ signal }) =>
      apiFetch<{
        settings: AgentSettings;
        messageDefaults?: MessageDefaults;
        proactivityDefaults?: ProactivityDefaults;
      }>(path, { signal }),
  });

  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [saveError, setSaveError] = useState<Error | null>(null);
  const [nameDraft, setNameDraft] = useState(agentName);
  const [renaming, setRenaming] = useState(false);
  const [renameSaved, setRenameSaved] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const latestReqIdRef = useRef(0);

  useEffect(() => {
    setNameDraft(agentName);
  }, [agentName]);

  const handleRename = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === agentName) return;
    setRenaming(true);
    setRenameError(null);
    setRenameSaved(false);
    try {
      await apiFetch(`/agents/${encodeURIComponent(agentId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name: trimmed }),
      });
      await client.invalidateQueries();
      setRenameSaved(true);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : "重命名失败");
    } finally {
      setRenaming(false);
    }
  };

  const enqueueSave = (nextSettings: AgentSettings) => {
    const reqId = ++latestReqIdRef.current;
    setSaving(true);
    setSaveError(null);
    saveChainRef.current = saveChainRef.current
      .catch(() => {})
      .then(async () => {
        try {
          const data = await apiFetch<{
            settings: AgentSettings;
            messageDefaults?: MessageDefaults;
            proactivityDefaults?: ProactivityDefaults;
          }>(path, {
            method: "PUT",
            body: JSON.stringify(nextSettings),
          });
          if (reqId === latestReqIdRef.current) {
            client.setQueryData([path], data);
            setSaving(false);
            setSavedAt(Date.now());
          }
        } catch (err) {
          if (reqId === latestReqIdRef.current) {
            setSaving(false);
            setSaveError(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });
  };

  return (
    <main className="mx-auto w-full min-w-0 max-w-3xl space-y-6 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold">智能体设置</h1>
          <p className="text-muted-foreground">{agentName} 的设置对所有分身生效。通用设置自动保存，知识库通过下方按钮初始化。</p>
        </div>
        <div className="text-xs text-muted-foreground" role="status" aria-live="polite">
          {saving ? "正在自动保存…" : saveError ? null : savedAt ? "已自动保存" : null}
        </div>
      </div>
      {query.error && <p role="alert" className="text-destructive">无法加载设置。{query.error.message}</p>}
      {query.isLoading && <p role="status">正在加载…</p>}
      <section className="rounded-xl border border-border bg-card p-5">
        <form className="space-y-3" onSubmit={e => void handleRename(e)}>
          <div>
            <h2 className="text-sm font-semibold">智能体名称</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">修改后将同步更新侧边栏、概览页与邀请展示名称。</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="智能体名称"
              maxLength={100}
              value={nameDraft}
              disabled={renaming}
              onChange={e => { setNameDraft(e.target.value); setRenameSaved(false); }}
              className="h-9 max-w-sm text-sm"
            />
            <Button
              type="submit"
              size="sm"
              className="h-9 px-4"
              disabled={renaming || !nameDraft.trim() || nameDraft.trim() === agentName}
            >
              {renaming ? "保存中…" : "保存名称"}
            </Button>
            {renameSaved && <span className="text-xs text-emerald-600">已更新</span>}
          </div>
          {renameError && <p role="alert" className="text-xs text-destructive">{renameError}</p>}
        </form>
      </section>
      <AgentTeamSection agent={agent} />
      <AgentAdminsSection agent={agent} />
      {(agent.access !== "admin" || agent.permissions?.includes("memory")) && (
        <KnowledgeSourceSettings agentId={agentId} />
      )}
      {query.data && (
        <AgentSettingsForm
          settings={query.data.settings}
          {...(query.data.messageDefaults ? { messageDefaults: query.data.messageDefaults } : {})}
          {...(query.data.proactivityDefaults ? { proactivityDefaults: query.data.proactivityDefaults } : {})}
          error={saveError}
          onChange={enqueueSave}
        />
      )}
    </main>
  );
}

export function AgentSettingsForm({
  settings,
  messageDefaults = FALLBACK_MESSAGE_DEFAULTS,
  proactivityDefaults = FALLBACK_PROACTIVITY_DEFAULTS,
  error,
  onChange,
}: {
  readonly settings: AgentSettings;
  /** What each message setting the Agent leaves unset follows. */
  readonly messageDefaults?: MessageDefaults;
  /** Platform defaults for proactivity settings left unset on this Agent. */
  readonly proactivityDefaults?: ProactivityDefaults;
  readonly error: Error | null;
  readonly onChange: (value: AgentSettings) => void;
}) {
  const [value, setValue] = useState<Required<AgentSettings>>(() => normalizeSettings(settings));

  useEffect(() => {
    setValue(normalizeSettings(settings));
  }, [settings]);

  const update = (next: Required<AgentSettings>) => {
    setValue(next);
    const idle = next.messages.coalesceIdleMs ?? messageDefaults.coalesceIdleMs;
    const maxWait = next.messages.coalesceMaxWaitMs ?? messageDefaults.coalesceMaxWaitMs;
    if (maxWait >= idle) {
      onChange(next);
    }
  };

  const main = value.main.taskProgressCard;
  const ptyMinutes = value.pty.idleTimeoutMinutes;
  const hasPreset = PTY_TIMEOUT_PRESETS.some(p => p.minutes === ptyMinutes);
  const containerIdleMinutes = value.container.idleStopMinutes;
  const hasContainerPreset = CONTAINER_IDLE_STOP_PRESETS.some(p => p.minutes === containerIdleMinutes);
  const messages = value.messages;
  /** Sets or, with undefined, clears one message setting; the server checks the combination. */
  const setMessage = <K extends keyof MessageSettings>(key: K, next: MessageSettings[K] | undefined) => {
    const rest = { ...messages };
    delete rest[key];
    update({ ...value, messages: next === undefined ? rest : { ...rest, [key]: next } });
  };
  const effectiveIdle = messages.coalesceIdleMs ?? messageDefaults.coalesceIdleMs;
  const effectiveMaxWait = messages.coalesceMaxWaitMs ?? messageDefaults.coalesceMaxWaitMs;
  const numberRow = (field: NumericMessageSetting) => (
    <MessageNumberRow
      key={field}
      field={field}
      value={messages[field]}
      fallback={messageDefaults[field]}
      onChange={next => setMessage(field, next)}
    />
  );

  return (
    <div className="space-y-4">
      {error && <p role="alert" className="text-sm text-destructive">保存失败：{error.message}</p>}

      <section className="space-y-4 rounded-lg border p-4" aria-labelledby="inbound-title">
        <div>
          <h2 id="inbound-title" className="font-medium">收到消息</h2>
          <p className="text-sm text-muted-foreground">在聊天里 @ 或私聊分身时的即时反馈。</p>
        </div>
        <Row label="收到消息时添加表情回应" hint="分身开始处理前给这条消息加一个表情，回复后自动移除。">
          <Switch
            aria-label="收到消息时添加表情回应"
            checked={value.inbound.processingReaction}
            onCheckedChange={processingReaction => update({ ...value, inbound: { processingReaction } })}
          />
        </Row>
      </section>

      <section className="space-y-4 rounded-lg border p-4" aria-labelledby="messages-title">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 id="messages-title" className="font-medium">消息处理</h2>
            <p className="text-sm text-muted-foreground">
              消息怎么合并成一轮交给分身、群里什么算在叫分身、被叫时带多少群上下文。留空的项使用平台默认值（输入框里灰色显示）。
            </p>
          </div>
          <button
            type="button"
            className="rounded-md border px-3 py-1.5 text-xs disabled:opacity-50"
            disabled={Object.keys(messages).length === 0}
            onClick={() => update({ ...value, messages: {} })}
          >
            全部恢复默认
          </button>
        </div>

        <h3 className="text-sm font-medium text-muted-foreground">合并消息</h3>
        {numberRow("coalesceIdleMs")}
        {numberRow("coalesceMaxWaitMs")}
        {effectiveMaxWait < effectiveIdle && (
          <p role="alert" className="text-xs text-destructive">最长合并时间不能短于合并等待，这次修改没有保存。</p>
        )}
        {numberRow("maxBatchSize")}

        <h3 className="text-sm font-medium text-muted-foreground">群里怎么算叫分身</h3>
        <AliasRow
          value={messages.groupBotAliases}
          fallback={messageDefaults.groupBotAliases}
          onChange={next => setMessage("groupBotAliases", next)}
        />
        {numberRow("followupWindowMs")}
        {numberRow("followupMaxMessages")}
        <Row label="谁的消息算追问">
          <SelectField
            aria-label="谁的消息算追问"
            align="end"
            value={messages.followupSenders ?? ""}
            onValueChange={next => setMessage("followupSenders", (next || undefined) as FollowupSenders | undefined)}
            options={[
              { value: "", label: `默认（${SENDER_LABEL[messageDefaults.followupSenders]}）` },
              { value: "requester_only", label: SENDER_LABEL.requester_only },
              { value: "requester_and_reporters", label: SENDER_LABEL.requester_and_reporters },
            ]}
          />
        </Row>
        <Row label="别人插话时结束追问" hint="开启后，追问期间有其他人说话，就要重新 @ 分身。">
          <Switch
            aria-label="别人插话时结束追问"
            checked={messages.followupInterruptOnOtherUser ?? messageDefaults.followupInterruptOnOtherUser}
            onCheckedChange={next => setMessage("followupInterruptOnOtherUser", next === messageDefaults.followupInterruptOnOtherUser ? undefined : next)}
          />
        </Row>
        {numberRow("followupRecentMessages")}

        <h3 className="text-sm font-medium text-muted-foreground">被叫时带的群上下文</h3>
        {numberRow("contextWindowMs")}
        {numberRow("contextMaxMessages")}
        {numberRow("contextMaxChars")}
        {numberRow("contextRecentUnprocessedMessages")}
      </section>

      <section className="space-y-4 rounded-lg border p-4" aria-labelledby="listening-title">
        <div>
          <h2 id="listening-title" className="font-medium">旁听</h2>
          <p className="text-sm text-muted-foreground">
            在开了旁听的群里，没有 @ 分身的消息会攒成一批交给它，它觉得该说话时才开口，否则保持沉默。@ 它的消息仍然立即处理。
            每个群单独开关：在群里 @ 分身让它开始或停止旁听，或在该群的会话页面右上角切换。
          </p>
        </div>
        <Row label="新群默认开启旁听" hint="没有单独设置过的群是否旁听。开启后，这些群里所有人的消息都会发给模型。">
          <Switch
            aria-label="新群默认开启旁听"
            checked={value.listening.defaultEnabled}
            onCheckedChange={defaultEnabled => update({ ...value, listening: { ...value.listening, defaultEnabled } })}
          />
        </Row>
        {(Object.keys(LISTENING_FIELDS) as ListeningNumber[]).map(field => (
          <RequiredNumberRow
            key={field}
            meta={LISTENING_FIELDS[field]}
            value={value.listening[field]}
            onChange={next => update({ ...value, listening: { ...value.listening, [field]: next } })}
          />
        ))}
      </section>

      <ProactivitySection
        proactivity={value.proactivity}
        defaults={proactivityDefaults}
        onChange={proactivity => update({ ...value, proactivity })}
      />

      <section className="space-y-4 rounded-lg border p-4" aria-labelledby="pty-title">
        <div>
          <h2 id="pty-title" className="font-medium">TUI 伪终端</h2>
          <p className="text-sm text-muted-foreground">
            模型配置使用「交互式伪终端（pty）」时，控制空闲 CLI 进程在容器内的常驻保活时间。休眠后不丢失上下文，下次发消息自动恢复。
          </p>
        </div>
        <Row
          label="空闲保活时长"
          hint="每轮对话结束或手动接管输入后重新计时；设为「常驻不自动休眠」时进程一直保留到容器重启。"
        >
          <SelectField
            aria-label="TUI 空闲保活时长"
            align="end"
            value={String(ptyMinutes)}
            onValueChange={next => {
              const minutes = Number(next);
              if (Number.isInteger(minutes) && minutes >= 0) {
                update({ ...value, pty: { idleTimeoutMinutes: minutes } });
              }
            }}
            options={[
              ...(!hasPreset ? [{ value: String(ptyMinutes), label: `${ptyMinutes} 分钟` }] : []),
              ...PTY_TIMEOUT_PRESETS.map(item => ({
                value: String(item.minutes),
                label: item.label,
              })),
            ]}
          />
        </Row>
      </section>

      <section className="space-y-4 rounded-lg border p-4" aria-labelledby="container-idle-title">
        <div>
          <h2 id="container-idle-title" className="font-medium">容器闲置自动停止</h2>
          <p className="text-sm text-muted-foreground">
            控制分身 Docker 容器在无运行任务且无打开终端/桌面时是否自动停止以释放内存。系统盘、/home/luna 和 /data 完整保留，下次来消息或打开终端时自动唤醒（/tmp 与后台自启进程会被清理）。
          </p>
        </div>
        <Row
          label="闲置自动停止时长"
          hint="默认常驻不挂起；设为指定时长后，连续空闲达到阈值自动执行 docker stop。"
        >
          <SelectField
            aria-label="容器闲置自动停止时长"
            align="end"
            value={String(containerIdleMinutes)}
            onValueChange={next => {
              const minutes = Number(next);
              if (Number.isInteger(minutes) && minutes >= 0) {
                update({ ...value, container: { idleStopMinutes: minutes } });
              }
            }}
            options={[
              ...(!hasContainerPreset ? [{ value: String(containerIdleMinutes), label: `${containerIdleMinutes} 分钟` }] : []),
              ...CONTAINER_IDLE_STOP_PRESETS.map(item => ({
                value: String(item.minutes),
                label: item.label,
              })),
            ]}
          />
        </Row>
      </section>

      <section className="space-y-4 rounded-lg border p-4" aria-labelledby="main-progress-title">
        <div>
          <h2 id="main-progress-title" className="font-medium">Main 启动任务的进度卡</h2>
          <p className="text-sm text-muted-foreground">
            主会话启动任务时默认怎么发进度卡。用户或智能体对某个任务另有要求时，以那次的要求为准。
          </p>
        </div>
        <Row label="发送进度卡">
          <Switch
            aria-label="Main 启动任务时发送进度卡"
            checked={main.send}
            onCheckedChange={send => update({ ...value, main: { taskProgressCard: { ...main, send } } })}
          />
        </Row>
        <Row
          label="巡检 / 自动唤醒时单独发进度卡"
          hint="关闭时（默认），同一任务的多轮执行共用一张进度卡；开启后，每次巡检或唤醒都会新建一张进度卡。"
        >
          <Switch
            aria-label="巡检或自动唤醒时发送进度卡"
            checked={main.sendOnQuietRuns ?? false}
            disabled={!main.send}
            onCheckedChange={sendOnQuietRuns => update({ ...value, main: { taskProgressCard: { ...main, sendOnQuietRuns } } })}
          />
        </Row>
      </section>
    </div>
  );
}

const SENDER_LABEL: Record<FollowupSenders, string> = {
  requester_only: "只有叫分身的人",
  requester_and_reporters: "叫分身的人和向它汇报的人",
};

/**
 * One number setting, edited in its own unit. An empty box follows the default; a value out of range is not saved.
 * The typed text is kept while editing so a half-typed number is not overwritten.
 */
function MessageNumberRow({ field, value, fallback, onChange }: {
  field: NumericMessageSetting;
  value: number | undefined;
  fallback: number;
  onChange: (next: number | undefined) => void;
}) {
  const meta = NUMBER_FIELDS[field];
  const shown = (ms: number | undefined) => ms === undefined ? "" : String(Math.round((ms / meta.scale) * 1000) / 1000);
  const [text, setText] = useState(shown(value));
  useEffect(() => { setText(shown(value)); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const parsed = text.trim() === "" ? undefined : Number(text);
  const invalid = parsed !== undefined && !validNumber(field, parsed);
  return (
    <div className="space-y-1">
      <Row label={meta.label} hint={meta.hint}>
        <Input
          type="number"
          aria-label={meta.label}
          className="w-28"
          min={meta.min}
          max={meta.max}
          step={meta.step}
          placeholder={shown(fallback)}
          value={text}
          onChange={event => {
            const next = event.target.value;
            setText(next);
            if (next.trim() === "") { onChange(undefined); return; }
            const number = Number(next);
            if (validNumber(field, number)) onChange(Math.round(number * meta.scale));
          }}
        />
      </Row>
      {invalid && (
        <p role="alert" className="text-xs text-destructive">请输入 {meta.min} 到 {meta.max} {meta.unit}之间的数，这次修改没有保存。</p>
      )}
    </div>
  );
}

/** A number setting that always has a value, edited in its own unit; a value out of range is not saved. */
function RequiredNumberRow({ meta, value, onChange }: {
  meta: { label: string; hint: string; unit: string; scale: number; min: number; max: number; step: number };
  value: number;
  onChange: (next: number) => void;
}) {
  const shown = (stored: number) => String(Math.round((stored / meta.scale) * 1000) / 1000);
  const [text, setText] = useState(shown(value));
  useEffect(() => { setText(shown(value)); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const valid = (number: number) => Number.isFinite(number) && number >= meta.min && number <= meta.max && Number.isInteger(Math.round(number * meta.scale * 1000) / 1000);
  return (
    <div className="space-y-1">
      <Row label={meta.label} hint={meta.hint}>
        <Input
          type="number"
          aria-label={meta.label}
          className="w-28"
          min={meta.min}
          max={meta.max}
          step={meta.step}
          value={text}
          onChange={event => {
            setText(event.target.value);
            const number = Number(event.target.value);
            if (event.target.value.trim() !== "" && valid(number)) onChange(Math.round(number * meta.scale));
          }}
        />
      </Row>
      {(text.trim() === "" || !valid(Number(text))) && (
        <p role="alert" className="text-xs text-destructive">请输入 {meta.min} 到 {meta.max} {meta.unit}之间的数，这次修改没有保存。</p>
      )}
    </div>
  );
}

/** Group aliases as one comma-separated line, saved when the box loses focus; empty follows the default. */
function AliasRow({ value, fallback, onChange }: {
  value: string[] | undefined;
  fallback: string[];
  onChange: (next: string[] | undefined) => void;
}) {
  const [text, setText] = useState((value ?? []).join("，"));
  useEffect(() => { setText((value ?? []).join("，")); }, [value]);
  const aliases = text.split(/[,，]/).map(alias => alias.trim()).filter(Boolean);
  const invalid = aliases.length > 10 || aliases.some(alias => alias.length > 32);
  return (
    <div className="space-y-1">
      <Row label="唤醒别名" hint="群消息以这些名字开头时，和 @ 分身一样。多个用逗号分隔，最多 10 个，每个不超过 32 字。">
        <Input
          aria-label="唤醒别名"
          className="w-56"
          placeholder={fallback.length ? fallback.join("，") : "默认：无"}
          value={text}
          onChange={event => setText(event.target.value)}
          onBlur={() => { if (!invalid) onChange(aliases.length ? aliases : undefined); }}
        />
      </Row>
      {invalid && <p role="alert" className="text-xs text-destructive">最多 10 个别名，每个不超过 32 字，这次修改没有保存。</p>}
    </div>
  );
}

const AGENT_HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function ProactivitySection({
  proactivity,
  defaults,
  onChange,
}: {
  proactivity: ProactivitySettings;
  defaults: ProactivityDefaults;
  onChange: (next: ProactivitySettings) => void;
}) {
  const hasAnyOverride = Object.values(proactivity).some(
    v => v !== undefined && v !== null,
  );

  const setField = <K extends keyof ProactivitySettings>(
    key: K,
    next: ProactivitySettings[K] | undefined,
  ) => {
    const rest = { ...proactivity };
    delete rest[key];
    onChange(next === undefined || next === null ? rest : { ...rest, [key]: next });
  };

  const quietMode: "inherit" | "disabled" | "custom" =
    proactivity.quietHours === false
      ? "disabled"
      : proactivity.quietHours
        ? "custom"
        : "inherit";

  const platformQuietLabel = defaults.quietHours
    ? `${defaults.quietHours.start}–${defaults.quietHours.end}`
    : "未开启";

  const customWindow =
    proactivity.quietHours && typeof proactivity.quietHours === "object"
      ? proactivity.quietHours
      : defaults.quietHours ?? { start: "23:00", end: "08:00" };

  return (
    <section
      className="space-y-4 rounded-lg border p-4"
      aria-labelledby="proactivity-title"
      data-testid="agent-proactivity-settings-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="proactivity-title" className="font-medium">
            主动
          </h2>
          <p className="text-sm text-muted-foreground">
            控制分身自驱心跳、跨会话提问超时与主动消息频控/免打扰。留空的项继承平台默认值（当前生效值灰色显示）。
          </p>
        </div>
        <button
          type="button"
          className="rounded-md border px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={!hasAnyOverride}
          data-testid="agent-proactivity-reset-all"
          onClick={() => onChange({})}
        >
          全部恢复默认
        </button>
      </div>

      {(Object.keys(PROACTIVITY_FIELDS) as NumericProactivitySetting[]).map(
        field => (
          <ProactivityNumberRow
            key={field}
            field={field}
            value={proactivity[field] ?? undefined}
            fallback={defaults[field]}
            onChange={next => setField(field, next)}
          />
        ),
      )}

      <div className="pt-1">
        <Row
          label="心跳主动跟进需 Owner 审批"
          hint="开启后，心跳准备去群聊或私聊主动搭话跟进前，必须先向 Owner 发送审批卡片确认；后期跑稳后可关闭。"
        >
          <SelectField
            aria-label="心跳主动跟进审批策略"
            align="end"
            value={
              proactivity.heartbeatApprovalRequired === true
                ? "enabled"
                : proactivity.heartbeatApprovalRequired === false
                  ? "disabled"
                  : "inherit"
            }
            onValueChange={mode => {
              if (mode === "inherit") setField("heartbeatApprovalRequired", undefined);
              else setField("heartbeatApprovalRequired", mode === "enabled");
            }}
            options={[
              {
                value: "inherit",
                label: `继承平台默认（当前：${defaults.heartbeatApprovalRequired ? "需审批" : "免审直发"}）`,
              },
              { value: "enabled", label: "开启（先发审批卡片）" },
              { value: "disabled", label: "关闭（直接交办发言）" },
            ]}
          />
        </Row>
      </div>

      <div className="space-y-2 pt-1">
        <Row
          label="免打扰时段"
          hint="免打扰期间的主动通知会自动延后到窗口结束后投递；可继承平台默认、显式关闭或自定义时段。"
        >
          <SelectField
            aria-label="免打扰时段策略"
            align="end"
            value={quietMode}
            onValueChange={mode => {
              if (mode === "inherit") setField("quietHours", undefined);
              else if (mode === "disabled") setField("quietHours", false);
              else setField("quietHours", customWindow);
            }}
            options={[
              {
                value: "inherit",
                label: `继承平台默认（当前：${platformQuietLabel}）`,
              },
              { value: "disabled", label: "显式关闭免打扰" },
              { value: "custom", label: "自定义免打扰时段" },
            ]}
          />
        </Row>
        {quietMode === "custom" && (
          <div className="flex flex-wrap items-center justify-end gap-3">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>开始</span>
              <Input
                type="time"
                aria-label="自定义免打扰开始时间"
                className="w-32"
                value={customWindow.start}
                onChange={e => {
                  if (AGENT_HHMM.test(e.target.value)) {
                    setField("quietHours", {
                      start: e.target.value,
                      end: customWindow.end,
                    });
                  }
                }}
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>结束</span>
              <Input
                type="time"
                aria-label="自定义免打扰结束时间"
                className="w-32"
                value={customWindow.end}
                onChange={e => {
                  if (AGENT_HHMM.test(e.target.value)) {
                    setField("quietHours", {
                      start: customWindow.start,
                      end: e.target.value,
                    });
                  }
                }}
              />
            </label>
          </div>
        )}
      </div>
    </section>
  );
}

function ProactivityNumberRow({
  field,
  value,
  fallback,
  onChange,
}: {
  field: NumericProactivitySetting;
  value: number | undefined;
  fallback: number;
  onChange: (next: number | undefined) => void;
}) {
  const meta = PROACTIVITY_FIELDS[field];
  const shown = (stored: number | undefined) =>
    stored === undefined
      ? ""
      : String(Math.round((stored / meta.scale) * 1000) / 1000);
  const [text, setText] = useState(shown(value));
  useEffect(() => {
    setText(shown(value));
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const valid = (n: number) =>
    Number.isFinite(n) &&
    n >= meta.min &&
    n <= meta.max &&
    Number.isInteger(Math.round(n * meta.scale));
  const parsed = text.trim() === "" ? undefined : Number(text);
  const invalid = parsed !== undefined && !valid(parsed);
  return (
    <div className="space-y-1">
      <Row
        label={meta.label}
        hint={`${meta.hint}（继承平台默认：${shown(fallback)} ${meta.unit}）`}
      >
        <Input
          type="number"
          aria-label={meta.label}
          className="w-28"
          min={meta.min}
          max={meta.max}
          step={meta.step}
          placeholder={shown(fallback)}
          value={text}
          onChange={event => {
            const next = event.target.value;
            setText(next);
            if (next.trim() === "") {
              onChange(undefined);
              return;
            }
            const n = Number(next);
            if (valid(n)) onChange(Math.round(n * meta.scale));
          }}
        />
      </Row>
      {invalid && (
        <p role="alert" className="text-xs text-destructive">
          请输入 {meta.min} 到 {meta.max} {meta.unit}之间的整数，这次修改没有保存。
        </p>
      )}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="space-y-0.5">
        <p className="text-sm font-medium">{label}</p>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  );
}
