import { Check, Copy } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { RolePill } from "@/components/role-pill";
import { copyTextToClipboard } from "@/lib/clipboard";

export interface InviteLinkItem {
  readonly id: string;
  readonly label: string;
  /** The shareable URL, or null when the token is no longer shown. */
  readonly url: string | null;
  readonly usedCount: number;
  readonly maxUses: number | null;
  readonly expiresAt: number | null;
  readonly status: "active" | "revoked";
  /** What joining grants, such as a team role. */
  readonly grants?: string;
}

/** Whether an invite can still be used. */
export function inviteUsable(invite: Pick<InviteLinkItem, "status" | "expiresAt" | "maxUses" | "usedCount">, now = Date.now()): boolean {
  return invite.status === "active" && (invite.expiresAt === null || invite.expiresAt > now) && (invite.maxUses === null || invite.usedCount < invite.maxUses);
}

function useCopied() {
  const [copied, setCopied] = useState<string | null>(null);
  async function copy(url: string, key: string) {
    if (await copyTextToClipboard(url)) {
      setCopied(key);
      setTimeout(() => setCopied(current => current === key ? null : current), 1800);
    }
  }
  return { copied, copy };
}

/** A copy button that confirms with a check mark. */
export function CopyLinkButton({ url, label = "复制链接" }: { readonly url: string; readonly label?: string }) {
  const { copied, copy } = useCopied();
  return (
    <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => void copy(url, "one")}>
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      {copied ? "已复制" : label}
    </Button>
  );
}

/** A just-created link, highlighted until it is copied away. */
export function LatestInviteLink({ url }: { readonly url: string }) {
  return (
    <div className="flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-xl border border-primary/30 bg-primary/5 p-3 text-xs">
      <code className="min-w-0 flex-1 truncate">{url}</code>
      <CopyLinkButton url={url} label="复制" />
    </div>
  );
}

/**
 * Invite links with the same row everywhere (platform registration, team invites): name, what it
 * grants, state and usage, then copy, revoke and any extra actions.
 */
export function InviteLinkList({ invites, onRevoke, revoking = false, extraActions }: {
  readonly invites: readonly InviteLinkItem[];
  readonly onRevoke?: (id: string) => void;
  readonly revoking?: boolean;
  readonly extraActions?: (invite: InviteLinkItem) => ReactNode;
}) {
  return (
    <div className="divide-y">
      {invites.map(invite => {
        const usable = inviteUsable(invite);
        const expired = invite.expiresAt !== null && invite.expiresAt <= Date.now();
        const state = usable ? "有效" : invite.status === "revoked" ? "已撤销" : expired ? "已过期" : "已用完";
        return (
          <div key={invite.id} className="flex items-center gap-3 px-5 py-3 text-xs" data-testid="invite-link-row">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-medium">{invite.label || "未命名邀请"}</span>
                {invite.grants && <RolePill>{invite.grants}</RolePill>}
                <RolePill tone={usable ? "admin" : "outline"}>{state}</RolePill>
              </div>
              <p className="mt-0.5 text-muted-foreground">
                已使用 {invite.usedCount}{invite.maxUses !== null ? ` / ${invite.maxUses}` : ""} 次
                {invite.expiresAt ? ` · ${new Date(invite.expiresAt).toLocaleDateString()} 过期` : ""}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {usable && invite.url && <CopyLinkButton url={invite.url} />}
              {usable && onRevoke && (
                <Button size="sm" variant="ghost" className="h-7 text-xs text-muted-foreground hover:text-destructive"
                  disabled={revoking} onClick={() => onRevoke(invite.id)}>撤销</Button>
              )}
              {extraActions?.(invite)}
            </div>
          </div>
        );
      })}
    </div>
  );
}
