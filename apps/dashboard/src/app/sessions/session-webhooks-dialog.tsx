import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  Shield,
  Trash2,
  Webhook,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api/client";
import { copyTextToClipboard } from "@/lib/clipboard";

export type SessionWebhookMode = "notify" | "trigger";

export interface SessionWebhookItem {
  readonly id: string;
  readonly agentId: string;
  readonly shadowId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly name: string;
  readonly mode: SessionWebhookMode;
  readonly tokenPrefix: string;
  readonly keywords: readonly string[];
  readonly ipAllowlist: readonly string[];
  readonly signatureRequired: boolean;
  readonly hasSigningSecret: boolean;
  readonly enabled: boolean;
  readonly lastUsedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface CreatedWebhookReceipt {
  readonly name: string;
  readonly mode: SessionWebhookMode;
  readonly webhookUrl?: string;
  readonly signingSecret?: string | null;
  readonly keywords: readonly string[];
  readonly signatureRequired: boolean;
}

interface FormState {
  readonly editingId: string | null;
  readonly name: string;
  readonly mode: SessionWebhookMode;
  readonly enableKeywords: boolean;
  readonly keywordsText: string;
  readonly enableIpAllowlist: boolean;
  readonly ipAllowlistText: string;
  readonly signatureRequired: boolean;
}

const EMPTY_FORM: FormState = {
  editingId: null,
  name: "",
  mode: "notify",
  enableKeywords: false,
  keywordsText: "",
  enableIpAllowlist: false,
  ipAllowlistText: "",
  signatureRequired: false,
};

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function buildCurlExample(receipt: CreatedWebhookReceipt): string {
  const url = receipt.webhookUrl ?? "<WEBHOOK_URL>";
  const sampleKeyword = receipt.keywords[0] ? `[${receipt.keywords[0]}] ` : "";
  const body = JSON.stringify({
    title: `${sampleKeyword}构建通知`,
    text: `${sampleKeyword}来自外部系统的测试消息`,
  });
  if (receipt.signatureRequired && receipt.signingSecret) {
    return [
      `TS=$(date +%s)`,
      `BODY='${body}'`,
      `SIG=$(printf "%s\\n%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "${receipt.signingSecret}" | awk '{print $2}')`,
      `curl -X POST "${url}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "X-Luna-Timestamp: $TS" \\`,
      `  -H "X-Luna-Signature: sha256=$SIG" \\`,
      `  -d "$BODY"`,
    ].join("\n");
  }
  return [
    `curl -X POST "${url}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${body}'`,
  ].join("\n");
}

function formatLastUsed(ts: number | null): string {
  if (!ts) return "尚未使用";
  return new Date(ts).toLocaleString();
}

export function SessionWebhooksDialog({
  open,
  onOpenChange,
  agentId,
  sessionId,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly agentId: string;
  readonly sessionId: string;
}) {
  const queryClient = useQueryClient();
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [receipt, setReceipt] = useState<CreatedWebhookReceipt | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const queryKey = ["luna", "session-webhooks", agentId, sessionId];
  const sessionQuery = `?agentId=${encodeURIComponent(agentId)}`;

  const { data, isLoading } = useQuery({
    queryKey,
    enabled: open,
    queryFn: () =>
      apiFetch<{ readonly webhooks: readonly SessionWebhookItem[] }>(
        `/sessions/${encodeURIComponent(sessionId)}/webhooks${sessionQuery}`,
      ),
  });

  const webhooks = data?.webhooks ?? [];

  const createMutation = useMutation({
    mutationFn: (payload: {
      name: string;
      mode: SessionWebhookMode;
      keywords: string[];
      ipAllowlist: string[];
      signatureRequired: boolean;
    }) =>
      apiFetch<{
        readonly webhook: SessionWebhookItem;
        readonly token: string;
        readonly webhookPath: string;
        readonly signingSecret: string | null;
      }>(`/sessions/${encodeURIComponent(sessionId)}/webhooks${sessionQuery}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    onSuccess: (res) => {
      setFormOpen(false);
      setForm(EMPTY_FORM);
      setFormError(null);
      setReceipt({
        name: res.webhook.name,
        mode: res.webhook.mode,
        webhookUrl: `${window.location.origin}${res.webhookPath}`,
        signingSecret: res.signingSecret,
        keywords: res.webhook.keywords,
        signatureRequired: res.webhook.signatureRequired,
      });
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : "创建失败");
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      webhookId,
      patch,
    }: {
      webhookId: string;
      patch: Record<string, unknown>;
    }) =>
      apiFetch<{
        readonly webhook: SessionWebhookItem;
        readonly signingSecret?: string;
      }>(
        `/sessions/${encodeURIComponent(sessionId)}/webhooks/${encodeURIComponent(webhookId)}${sessionQuery}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        },
      ),
    onSuccess: (res) => {
      setFormOpen(false);
      setForm(EMPTY_FORM);
      setFormError(null);
      if (res.signingSecret) {
        setReceipt({
          name: res.webhook.name,
          mode: res.webhook.mode,
          signingSecret: res.signingSecret,
          keywords: res.webhook.keywords,
          signatureRequired: res.webhook.signatureRequired,
        });
      }
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : "更新失败");
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (webhookId: string) =>
      apiFetch(
        `/sessions/${encodeURIComponent(sessionId)}/webhooks/${encodeURIComponent(webhookId)}${sessionQuery}`,
        { method: "DELETE" },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  async function handleCopy(key: string, value: string) {
    await copyTextToClipboard(value);
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  }

  function openCreateForm() {
    setReceipt(null);
    setFormError(null);
    setForm(EMPTY_FORM);
    setFormOpen(true);
  }

  function openEditForm(item: SessionWebhookItem) {
    setReceipt(null);
    setFormError(null);
    setForm({
      editingId: item.id,
      name: item.name,
      mode: item.mode,
      enableKeywords: item.keywords.length > 0,
      keywordsText: item.keywords.join("\n"),
      enableIpAllowlist: item.ipAllowlist.length > 0,
      ipAllowlistText: item.ipAllowlist.join("\n"),
      signatureRequired: item.signatureRequired,
    });
    setFormOpen(true);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const name = form.name.trim();
    if (!name) {
      setFormError("请输入 Webhook 名称");
      return;
    }
    const keywords = form.enableKeywords ? parseLines(form.keywordsText) : [];
    const ipAllowlist = form.enableIpAllowlist ? parseLines(form.ipAllowlistText) : [];
    if (form.enableKeywords && keywords.length === 0) {
      setFormError("已勾选自定义关键词，请至少填写一个关键词");
      return;
    }
    if (form.enableIpAllowlist && ipAllowlist.length === 0) {
      setFormError("已勾选 IP 白名单，请至少填写一个 IP 或 CIDR");
      return;
    }

    if (form.editingId) {
      updateMutation.mutate({
        webhookId: form.editingId,
        patch: {
          name,
          mode: form.mode,
          keywords,
          ipAllowlist,
          signatureRequired: form.signatureRequired,
        },
      });
    } else {
      createMutation.mutate({
        name,
        mode: form.mode,
        keywords,
        ipAllowlist,
        signatureRequired: form.signatureRequired,
      });
    }
  }

  const saving = createMutation.isPending || updateMutation.isPending;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setFormOpen(false);
          setFormError(null);
        }
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Webhook className="size-4" />
            会话 Webhook
          </DialogTitle>
          <DialogDescription>
            通过 HTTP Webhook 向当前分身会话推送消息（渠道无关；若该会话绑定了飞书等外部渠道会自动同步）。
          </DialogDescription>
        </DialogHeader>

        {receipt ? (
          <div className="grid gap-3 rounded-lg border border-border bg-muted/40 p-3.5 text-sm">
            <div className="flex items-center justify-between gap-2">
              <div className="font-medium text-foreground">
                {receipt.webhookUrl ? "Webhook 已创建（以下凭证仅展示一次）" : "已生成新签名密钥（仅展示一次）"}
              </div>
              <Button variant="ghost" size="sm" onClick={() => setReceipt(null)}>
                关闭提示
              </Button>
            </div>

            {receipt.webhookUrl ? (
              <div className="grid gap-1">
                <span className="text-xs text-muted-foreground">Webhook URL</span>
                <div className="flex items-center gap-2">
                  <code className="flex-1 overflow-x-auto rounded border border-border bg-background px-2.5 py-1.5 text-xs">
                    {receipt.webhookUrl}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopy("url", receipt.webhookUrl!)}
                  >
                    {copiedKey === "url" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </Button>
                </div>
              </div>
            ) : null}

            {receipt.signingSecret ? (
              <div className="grid gap-1">
                <span className="text-xs text-muted-foreground">签名密钥（Signing Secret）</span>
                <div className="flex items-center gap-2">
                  <code className="flex-1 overflow-x-auto rounded border border-border bg-background px-2.5 py-1.5 text-xs">
                    {receipt.signingSecret}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopy("secret", receipt.signingSecret!)}
                  >
                    {copiedKey === "secret" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </Button>
                </div>
              </div>
            ) : null}

            {receipt.webhookUrl ? (
              <div className="grid gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">调用示例（curl）</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => void handleCopy("curl", buildCurlExample(receipt))}
                  >
                    {copiedKey === "curl" ? "已复制" : "复制命令"}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded border border-border bg-background p-2.5 text-[11px] leading-relaxed">
                  {buildCurlExample(receipt)}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}

        {formOpen ? (
          <form onSubmit={handleSubmit} className="grid gap-4 rounded-lg border border-border p-4">
            <div className="text-sm font-medium">
              {form.editingId ? "编辑 Webhook" : "新建 Webhook"}
            </div>

            <div className="grid gap-1.5">
              <label className="text-xs font-medium text-foreground">名称</label>
              <Input
                placeholder="例如：Code Review、CI 告警"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                maxLength={80}
              />
            </div>

            <div className="grid gap-1.5">
              <label className="text-xs font-medium text-foreground">推送模式</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, mode: "notify" }))}
                  className={`rounded-lg border p-2.5 text-left transition-colors ${
                    form.mode === "notify"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-accent/50"
                  }`}
                >
                  <div className="text-xs font-medium text-foreground">仅推送（Notify）</div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                    直接写入会话并同步绑定渠道，不唤醒分身回复
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, mode: "trigger" }))}
                  className={`rounded-lg border p-2.5 text-left transition-colors ${
                    form.mode === "trigger"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-accent/50"
                  }`}
                >
                  <div className="text-xs font-medium text-foreground">触发分身（Trigger）</div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                    以独立 Webhook 主体入站，唤醒分身处理并回复
                  </div>
                </button>
              </div>
            </div>

            <div className="grid gap-3 rounded-lg border border-border/80 bg-muted/20 p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Shield className="size-3.5" />
                安全设置（可选，勾选多项时需全部满足）
              </div>

              <div className="grid gap-1.5">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={form.enableKeywords}
                    onChange={(e) => setForm((f) => ({ ...f, enableKeywords: e.target.checked }))}
                    className="size-3.5 rounded border-border accent-primary"
                  />
                  自定义关键词
                </label>
                {form.enableKeywords ? (
                  <Textarea
                    rows={3}
                    placeholder={"每行一个关键词，例如：\nCode Review\n告警"}
                    value={form.keywordsText}
                    onChange={(e) => setForm((f) => ({ ...f, keywordsText: e.target.value }))}
                    className="font-mono text-xs"
                  />
                ) : null}
              </div>

              <div className="grid gap-1.5">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={form.enableIpAllowlist}
                    onChange={(e) => setForm((f) => ({ ...f, enableIpAllowlist: e.target.checked }))}
                    className="size-3.5 rounded border-border accent-primary"
                  />
                  IP 白名单
                </label>
                {form.enableIpAllowlist ? (
                  <Textarea
                    rows={3}
                    placeholder={"每行一个 IP 或 CIDR 网段，例如：\n127.0.0.1\n10.0.0.0/8"}
                    value={form.ipAllowlistText}
                    onChange={(e) => setForm((f) => ({ ...f, ipAllowlistText: e.target.value }))}
                    className="font-mono text-xs"
                  />
                ) : null}
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={form.signatureRequired}
                  onChange={(e) => setForm((f) => ({ ...f, signatureRequired: e.target.checked }))}
                  className="size-3.5 rounded border-border accent-primary"
                />
                签名校验（HMAC-SHA256，校验 X-Luna-Timestamp 与 X-Luna-Signature）
              </label>
            </div>

            {formError ? (
              <p role="alert" className="text-xs text-destructive">
                {formError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setFormOpen(false);
                  setFormError(null);
                }}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={saving}>
                {saving ? "保存中…" : form.editingId ? "保存修改" : "创建 Webhook"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex justify-end">
            <Button type="button" size="sm" onClick={openCreateForm}>
              <Plus className="mr-1.5 size-3.5" />
              新建 Webhook
            </Button>
          </div>
        )}

        <div className="grid gap-2">
          {isLoading ? (
            <div className="py-6 text-center text-xs text-muted-foreground">加载中…</div>
          ) : webhooks.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
              当前会话还没有配置 Webhook
            </div>
          ) : (
            webhooks.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {item.name}
                    </span>
                    <Badge variant={item.mode === "trigger" ? "default" : "secondary"}>
                      {item.mode === "trigger" ? "触发分身" : "仅推送"}
                    </Badge>
                    {!item.enabled ? <Badge variant="outline">已停用</Badge> : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Switch
                      checked={item.enabled}
                      aria-label={`切换 ${item.name} 启用状态`}
                      onCheckedChange={(checked) =>
                        updateMutation.mutate({
                          webhookId: item.id,
                          patch: { enabled: checked },
                        })
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      title="编辑"
                      onClick={() => openEditForm(item)}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-destructive hover:text-destructive"
                      title="吊销并删除"
                      disabled={deleteMutation.isPending}
                      onClick={() => deleteMutation.mutate(item.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  <code className="rounded bg-muted px-1.5 py-0.5">{item.tokenPrefix}</code>
                  {item.keywords.length > 0 ? (
                    <Badge variant="outline" className="text-[10px]">
                      关键词 ({item.keywords.length})
                    </Badge>
                  ) : null}
                  {item.ipAllowlist.length > 0 ? (
                    <Badge variant="outline" className="text-[10px]">
                      IP 白名单 ({item.ipAllowlist.length})
                    </Badge>
                  ) : null}
                  {item.signatureRequired ? (
                    <Badge variant="outline" className="gap-1 text-[10px]">
                      <KeyRound className="size-2.5" />
                      签名校验
                    </Badge>
                  ) : null}
                  <span className="ml-auto">最近调用：{formatLastUsed(item.lastUsedAt)}</span>
                </div>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
