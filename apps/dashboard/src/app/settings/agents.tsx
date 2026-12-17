import { useSyncExternalStore } from "react";
import { createFileRoute } from "@tanstack/react-router";

import { AccountPageRedirect } from "@/components/account-page-redirect";
import { AgentConfigDashboardView } from "./agent-config-dashboard";
import { WorkerModels } from "../plugins/worker-models";
import { appHistory } from "@/lib/app-history";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  useActivateAgentProfileRevision,
  useAgentConfigStatus,
  useAgentProfiles,
  useAgentTypeDescriptors,
  useCreateAgentProfile,
  useCreateAgentProfileRevision,
  useDeleteAgentProfile,
  useTestAgentProfileRevision,
} from "@/lib/api";

/** Model configuration moved to the account-level page on the platform rail. */
export const Route = createFileRoute("/$agentId/settings/agents/")({
  component: () => <AccountPageRedirect page="models" />,
});

/**
 * A space-level model profile library and its default model. Without `teamId` it manages the
 * signed-in account's personal library and account default model; with `teamId` it manages the
 * team's library and team default model, independent of individual Agents.
 */
export function AgentProfiles({ teamId, title, description, canManage = true }: {
  teamId?: string; title?: string; description?: string; canManage?: boolean;
}) {
  const scope = teamId ? `team:${teamId}` : undefined;
  const status = useAgentConfigStatus(scope);
  const types = useAgentTypeDescriptors(scope);
  const profiles = useAgentProfiles(scope);
  const create = useCreateAgentProfile(scope);
  const createRevision = useCreateAgentProfileRevision(scope);
  const testRevision = useTestAgentProfileRevision(scope);
  const activate = useActivateAgentProfileRevision(scope);
  const remove = useDeleteAgentProfile(scope);
  const providerScope = teamId ? `team:${teamId}` : "";

  return (
    <div>
      <ModelAccountsSheet agentId={providerScope} />
      <AgentConfigDashboardView
        providerScope={providerScope}
        canManage={canManage}
        {...(title ? { title } : {})}
        {...(description ? { description } : {})}
        enableProviderSources
        error={status.error ?? types.error ?? profiles.error}
        loading={status.isLoading || types.isLoading || profiles.isLoading}
        onActivate={canManage ? (revisionId) => activate.mutateAsync(revisionId) : undefined}
        onCreate={(input) => create.mutateAsync(input)}
        onCreateRevision={(profileId, revision) => createRevision.mutateAsync({ profileId, revision })}
        onDelete={(profileId) => remove.mutateAsync(profileId)}
        onTest={(revisionId) => testRevision.mutateAsync(revisionId)}
        profiles={profiles.data ?? []}
        status={status.data ?? { status: "setup_required", active: null }}
        types={types.data ?? []}
      />
    </div>
  );
}

const ACCOUNT_PANEL_PARAMS = ["modelAccount", "modelLogin", "modelPlugin", "modelProvider"] as const;

/**
 * Provider logins of the account, opened from the model page's 模型账号 card (`?modelAccount=1`)
 * and on return from a provider's browser authorization (`?modelLogin=`).
 */
function ModelAccountsSheet({ agentId }: { agentId: string }) {
  const search = useSyncExternalStore(appHistory.subscribe, () => appHistory.location.search, () => "");
  const params = new URLSearchParams(search);
  const open = params.has("modelAccount") || params.has("modelLogin");
  function close() {
    const next = new URLSearchParams(search);
    for (const key of ACCOUNT_PANEL_PARAMS) next.delete(key);
    const query = next.toString();
    appHistory.replace(`${appHistory.location.pathname}${query ? `?${query}` : ""}`);
  }
  return (
    <Sheet open={open} onOpenChange={value => { if (!value) close(); }}>
      <SheetContent side="right" className="w-full gap-0 overflow-hidden sm:max-w-[640px]">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <SheetTitle>模型账号</SheetTitle>
          <SheetDescription>登录平台提供的模型 Provider，对你名下所有智能体生效，无需填写 API Key。</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {open && <WorkerModels agentId={agentId} view="embedded" />}
        </div>
      </SheetContent>
    </Sheet>
  );
}
