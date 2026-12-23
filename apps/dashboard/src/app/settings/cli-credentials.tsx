import { useCallback, useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LogOutIcon,
  RefreshCwIcon,
  SparklesIcon,
  UploadIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useRouteAgent } from "@/lib/agent-route";
import { apiFetch } from "@/lib/api/client";

export const Route = createFileRoute("/$agentId/settings/credentials/")({
  component: AgentCliCredentialsPage,
});

interface CliCredentialAccountSummary {
  readonly id: string;
  readonly agentId: string;
  readonly pluginId: string;
  readonly providerId: string;
  readonly status: "active" | "expired" | "signed_out";
  readonly accountLabel: string | null;
  readonly materialExpiresAt: number | null;
  readonly lastRefreshedAt: number | null;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

interface GitSshPublicMetadata {
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly source: "generated" | "imported";
}

interface CliCredentialProviderItem {
  readonly pluginId: string;
  readonly pluginDisplayName: string;
  readonly providerId: string;
  readonly displayName: string;
  readonly description?: string;
  readonly authMode: "oauth_redirect" | "device_flow" | "ssh_key";
  readonly account: CliCredentialAccountSummary | null;
  readonly sshPublic?: GitSshPublicMetadata | null;
}

interface ActiveDeviceFlow {
  readonly pluginId: string;
  readonly providerId: string;
  readonly flowId: string;
  readonly authorizationUrl: string;
  readonly userCode?: string;
  readonly expiresAt: number;
}

function formatTime(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

export function AgentCliCredentialsPage() {
  const { id: agentId } = useRouteAgent();
  const basePath = `/agents/${encodeURIComponent(agentId)}/cli-credentials`;
  const pageUrl = `/agent/${encodeURIComponent(agentId)}/settings/credentials`;

  const [providers, setProviders] = useState<CliCredentialProviderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [activeFlow, setActiveFlow] = useState<ActiveDeviceFlow | null>(null);
  const [importingSshKey, setImportingSshKey] = useState(false);
  const [sshPrivateKeyInput, setSshPrivateKeyInput] = useState("");
  const [sshLabelInput, setSshLabelInput] = useState("");
  const [copiedSshPub, setCopiedSshPub] = useState(false);

  const load = useCallback(async () => {
    try {
      setError(null);
      const data = await apiFetch<{ providers: CliCredentialProviderItem[] }>(`${basePath}/accounts`);
      setProviders(data.providers);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载 CLI 凭据列表失败");
    } finally {
      setLoading(false);
    }
  }, [basePath]);

  useEffect(() => {
    setLoading(true);
    setActiveFlow(null);
    setImportingSshKey(false);
    void load();
    const params = new URLSearchParams(window.location.search);
    if (params.get("cliAuthOk") === "1") {
      toast.success("CLI 凭据授权成功，已自动同步到该智能体的运行中分身容器");
      params.delete("cliAuthOk");
      params.delete("pluginId");
      params.delete("providerId");
      const next = params.toString();
      window.history.replaceState(null, "", `${pageUrl}${next ? `?${next}` : ""}`);
    } else if (params.get("cliAuthError")) {
      toast.error(`CLI 凭据授权失败：${params.get("cliAuthError")}`);
      params.delete("cliAuthError");
      const next = params.toString();
      window.history.replaceState(null, "", `${pageUrl}${next ? `?${next}` : ""}`);
    }
  }, [load, pageUrl]);

  useEffect(() => {
    if (!activeFlow) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      if (cancelled) return;
      try {
        const res = await apiFetch<{ status: "pending" | "completed" | "expired" | "failed"; error?: string }>(
          `${basePath}/auth/poll`,
          { method: "POST", body: JSON.stringify({ flowId: activeFlow.flowId }) },
        );
        if (cancelled) return;
        if (res.status === "completed") {
          setActiveFlow(null);
          toast.success("授权成功，短期票据已自动同步到该智能体的分身容器");
          await load();
        } else if (res.status === "expired" || res.status === "failed") {
          setActiveFlow(null);
          toast.error(`授权未完成：${res.error ?? res.status}`);
        }
      } catch {
        // Keep polling until user cancels or flow expires.
      }
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeFlow, basePath, load]);

  async function handleStartAuth(item: CliCredentialProviderItem) {
    const key = `${item.pluginId}:${item.providerId}`;
    setBusyKey(key);
    try {
      const res = await apiFetch<{
        flowId: string;
        authMode: "oauth_redirect" | "device_flow";
        authorizationUrl: string;
        userCode?: string;
        expiresAt: number;
      }>(`${basePath}/auth/start`, {
        method: "POST",
        body: JSON.stringify({ pluginId: item.pluginId, providerId: item.providerId }),
      });
      if (res.authMode === "oauth_redirect") {
        window.location.href = res.authorizationUrl;
        return;
      }
      setActiveFlow({
        pluginId: item.pluginId,
        providerId: item.providerId,
        flowId: res.flowId,
        authorizationUrl: res.authorizationUrl,
        ...(res.userCode ? { userCode: res.userCode } : {}),
        expiresAt: res.expiresAt,
      });
      window.open(res.authorizationUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动授权失败");
    } finally {
      setBusyKey(null);
    }
  }

  async function handlePollNow() {
    if (!activeFlow) return;
    setBusyKey(`poll:${activeFlow.flowId}`);
    try {
      const res = await apiFetch<{ status: "pending" | "completed" | "expired" | "failed"; error?: string }>(
        `${basePath}/auth/poll`,
        { method: "POST", body: JSON.stringify({ flowId: activeFlow.flowId }) },
      );
      if (res.status === "completed") {
        setActiveFlow(null);
        toast.success("授权成功，短期票据已自动同步到该智能体的分身容器");
        await load();
      } else if (res.status === "pending") {
        toast.info("尚未检测到浏览器授权完成，请在打开的页面完成登录后重试");
      } else {
        setActiveFlow(null);
        toast.error(`授权失败：${res.error ?? res.status}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "检查授权状态失败");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCancelFlow() {
    if (!activeFlow) return;
    try {
      await apiFetch(`${basePath}/auth/cancel`, {
        method: "POST",
        body: JSON.stringify({ flowId: activeFlow.flowId }),
      });
    } catch {
      // Ignore cancel errors.
    } finally {
      setActiveFlow(null);
    }
  }

  async function handleRefresh(item: CliCredentialProviderItem) {
    const key = `refresh:${item.pluginId}:${item.providerId}`;
    setBusyKey(key);
    try {
      await apiFetch(`${basePath}/refresh`, {
        method: "POST",
        body: JSON.stringify({ pluginId: item.pluginId, providerId: item.providerId }),
      });
      toast.success("已刷新短期票据并同步到该智能体的运行中容器");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新凭据失败");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleLogout(item: CliCredentialProviderItem) {
    const key = `logout:${item.pluginId}:${item.providerId}`;
    setBusyKey(key);
    try {
      await apiFetch(`${basePath}/logout`, {
        method: "POST",
        body: JSON.stringify({ pluginId: item.pluginId, providerId: item.providerId }),
      });
      toast.success(item.authMode === "ssh_key" ? "已断开并清空该智能体容器内的 Git SSH 私钥" : "已断开连接并清空该智能体容器内的短期票据");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "断开连接失败");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleGenerateSshKey(item: CliCredentialProviderItem) {
    const key = `ssh-gen:${item.pluginId}:${item.providerId}`;
    setBusyKey(key);
    try {
      await apiFetch(`${basePath}/ssh-key/generate`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setImportingSshKey(false);
      toast.success("已生成独立 ed25519 SSH 密钥并同步到该智能体容器，请复制公钥添加到 Codebase / GitHub");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "生成 SSH Key 失败");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleImportSshKey(item: CliCredentialProviderItem) {
    if (!sshPrivateKeyInput.trim()) {
      toast.error("请粘贴 SSH 私钥内容");
      return;
    }
    const key = `ssh-imp:${item.pluginId}:${item.providerId}`;
    setBusyKey(key);
    try {
      await apiFetch(`${basePath}/ssh-key/import`, {
        method: "POST",
        body: JSON.stringify({
          privateKey: sshPrivateKeyInput,
          ...(sshLabelInput.trim() ? { label: sshLabelInput.trim() } : {}),
        }),
      });
      setSshPrivateKeyInput("");
      setSshLabelInput("");
      setImportingSshKey(false);
      toast.success("已导入 SSH 私钥并同步到该智能体容器");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "导入 SSH 私钥失败");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCopyPublicKey(publicKey: string) {
    try {
      await navigator.clipboard.writeText(publicKey);
      setCopiedSshPub(true);
      toast.success("已复制 SSH 公钥");
      setTimeout(() => setCopiedSshPub(false), 2000);
    } catch {
      toast.error("复制失败，请手动选中公钥复制");
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 p-6">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <KeyRoundIcon className="size-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">容器 CLI 凭据</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          在这里为当前智能体授权或配置一次，Luna 服务端会自动维护长期刷新态，并将短期票据或独立密钥以只读内存文件方式安全注入到该智能体下所有分身容器中，无需在容器内反复登录。
        </p>
      </div>

      {loading && <p className="text-sm text-muted-foreground">正在加载 CLI 凭据提供方…</p>}
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {error}
        </div>
      )}

      {!loading && !error && providers.length === 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">暂无可用的 CLI 凭据提供方</CardTitle>
            <CardDescription>
              请在「平台管理 → 插件管理」中安装并启用支持 CLI 凭据注入的插件（例如 Luna ByteDance）。
            </CardDescription>
          </CardHeader>
        </Card>
      )}

      <div className="grid gap-4">
        {providers.map((item) => {
          const key = `${item.pluginId}:${item.providerId}`;
          const status = item.account?.status ?? "signed_out";
          const isActive = status === "active";
          const isExpired = status === "expired";
          const isFlowForItem = activeFlow?.pluginId === item.pluginId && activeFlow?.providerId === item.providerId;

          return (
            <Card key={key} data-testid={`cli-credential-card-${item.providerId}`}>
              <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle className="text-base">{item.displayName}</CardTitle>
                    <Badge variant="outline">{item.pluginDisplayName}</Badge>
                    {isActive && (
                      <Badge className="gap-1 bg-emerald-600 text-white hover:bg-emerald-600">
                        <CheckCircle2Icon className="size-3" />
                        已连接
                      </Badge>
                    )}
                    {isExpired && (
                      <Badge variant="destructive" className="gap-1">
                        <AlertTriangleIcon className="size-3" />
                        已过期，需重新授权
                      </Badge>
                    )}
                    {!isActive && !isExpired && <Badge variant="secondary">未连接</Badge>}
                  </div>
                  {item.description && <CardDescription>{item.description}</CardDescription>}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {item.authMode === "ssh_key" ? (
                    <>
                      {isActive && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyKey !== null}
                          onClick={() => void handleLogout(item)}
                        >
                          <LogOutIcon className="mr-1.5 size-3.5" />
                          断开
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyKey !== null}
                        onClick={() => setImportingSshKey((prev) => !prev)}
                      >
                        <UploadIcon className="mr-1.5 size-3.5" />
                        {isActive ? "导入替换" : "导入私钥"}
                      </Button>
                      <Button
                        size="sm"
                        variant={isActive ? "secondary" : "default"}
                        disabled={busyKey !== null}
                        onClick={() => void handleGenerateSshKey(item)}
                      >
                        <SparklesIcon className="mr-1.5 size-3.5" />
                        {isActive ? "重新生成" : "生成 SSH Key"}
                      </Button>
                    </>
                  ) : (
                    <>
                      {isActive && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyKey !== null}
                            onClick={() => void handleRefresh(item)}
                          >
                            <RefreshCwIcon className="mr-1.5 size-3.5" />
                            立即刷新
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyKey !== null}
                            onClick={() => void handleLogout(item)}
                          >
                            <LogOutIcon className="mr-1.5 size-3.5" />
                            断开
                          </Button>
                        </>
                      )}
                      <Button
                        size="sm"
                        variant={isActive ? "secondary" : "default"}
                        disabled={busyKey !== null}
                        onClick={() => void handleStartAuth(item)}
                      >
                        {isActive ? "重新授权" : "授权连接"}
                      </Button>
                    </>
                  )}
                </div>
              </CardHeader>

              <CardContent className="space-y-3 text-sm">
                {item.account && status !== "signed_out" && (
                  item.authMode === "ssh_key" ? (
                    <div className="space-y-3">
                      <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-3">
                        <div className="truncate" title={item.sshPublic?.fingerprint ?? item.account.accountLabel ?? ""}>
                          <span className="font-medium text-foreground">指纹：</span>
                          {item.sshPublic?.fingerprint ?? item.account.accountLabel ?? "—"}
                        </div>
                        <div>
                          <span className="font-medium text-foreground">来源：</span>
                          {item.sshPublic?.source === "imported" ? "手动导入" : "平台生成 (ed25519)"}
                        </div>
                        <div>
                          <span className="font-medium text-foreground">更新时间：</span>
                          {formatTime(item.account.updatedAt)}
                        </div>
                      </div>
                      {item.sshPublic?.publicKey && (
                        <div className="space-y-1.5 rounded-md border bg-muted/40 p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-foreground">
                              SSH 公钥（请添加到 Codebase / GitHub SSH Keys）
                            </span>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-xs"
                              onClick={() => void handleCopyPublicKey(item.sshPublic!.publicKey)}
                            >
                              {copiedSshPub ? (
                                <>
                                  <CheckIcon className="mr-1 size-3" />
                                  已复制
                                </>
                              ) : (
                                <>
                                  <CopyIcon className="mr-1 size-3" />
                                  复制公钥
                                </>
                              )}
                            </Button>
                          </div>
                          <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-background p-2 font-mono text-[11px] text-muted-foreground border">
                            {item.sshPublic.publicKey}
                          </pre>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-3">
                      <div>
                        <span className="font-medium text-foreground">账号：</span>
                        {item.account.accountLabel ?? "—"}
                      </div>
                      <div>
                        <span className="font-medium text-foreground">短期票据到期：</span>
                        {formatTime(item.account.materialExpiresAt)}
                      </div>
                      <div>
                        <span className="font-medium text-foreground">最近刷新：</span>
                        {formatTime(item.account.lastRefreshedAt)}
                      </div>
                    </div>
                  )
                )}

                {item.authMode === "ssh_key" && importingSshKey && (
                  <div className="space-y-2.5 rounded-md border bg-muted/40 p-3 text-xs">
                    <div className="font-medium text-foreground">
                      导入无口令 SSH 私钥（建议使用专用于容器的独立密钥，不要粘贴个人开发机主私钥）
                    </div>
                    <input
                      type="text"
                      value={sshLabelInput}
                      onChange={(e) => setSshLabelInput(e.target.value)}
                      placeholder="可选备注（例如：codebase-bot）"
                      className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:ring-1 focus:ring-ring"
                    />
                    <textarea
                      rows={5}
                      value={sshPrivateKeyInput}
                      onChange={(e) => setSshPrivateKeyInput(e.target.value)}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;...&#10;-----END OPENSSH PRIVATE KEY-----"
                      className="w-full rounded-md border bg-background p-2.5 font-mono text-[11px] text-foreground outline-none focus:ring-1 focus:ring-ring"
                    />
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="default"
                        disabled={busyKey !== null}
                        onClick={() => void handleImportSshKey(item)}
                      >
                        保存并注入容器
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setImportingSshKey(false);
                          setSshPrivateKeyInput("");
                          setSshLabelInput("");
                        }}
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                )}

                {item.account?.lastError && (
                  <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                    最近错误：{item.account.lastError}
                  </div>
                )}

                {isFlowForItem && activeFlow && (
                  <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-xs">
                    <div className="font-medium text-foreground">请在浏览器中完成授权：</div>
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={activeFlow.authorizationUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-primary underline break-all"
                      >
                        打开授权页面
                        <ExternalLinkIcon className="size-3" />
                      </a>
                      {activeFlow.userCode && (
                        <span className="rounded bg-background px-2 py-0.5 font-mono text-foreground border">
                          授权码：{activeFlow.userCode}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 pt-1">
                      <Button size="sm" variant="default" disabled={busyKey !== null} onClick={() => void handlePollNow()}>
                        我已完成授权
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void handleCancelFlow()}>
                        取消
                      </Button>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
