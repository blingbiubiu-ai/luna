import { createFileRoute } from "@tanstack/react-router";

import { AccountPageRedirect } from "@/components/account-page-redirect";
import { AgentConfigDashboardView } from "./agent-config-dashboard";
import { WorkerModels } from "../plugins/worker-models";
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

/** The account's profile library, with activation for the selected Agent. */
export function AgentProfiles({ agentId }: { agentId: string }) {
  const status = useAgentConfigStatus(agentId);
  const types = useAgentTypeDescriptors(agentId);
  const profiles = useAgentProfiles(agentId);
  const create = useCreateAgentProfile(agentId);
  const createRevision = useCreateAgentProfileRevision(agentId);
  const testRevision = useTestAgentProfileRevision(agentId);
  const activate = useActivateAgentProfileRevision(agentId);
  const remove = useDeleteAgentProfile(agentId);

  return (
    <div>{typeof window !== "undefined" && new URLSearchParams(window.location.search).has("modelLogin") ? <section className="mx-auto max-w-7xl px-4 pt-6 md:px-7"><h2 className="mb-3 text-sm font-semibold">完成账号绑定</h2><WorkerModels agentId={agentId} view="embedded" /></section> : null}<AgentConfigDashboardView
      key={agentId}
      agentId={agentId}
      error={status.error ?? types.error ?? profiles.error}
      loading={status.isLoading || types.isLoading || profiles.isLoading}
      onActivate={(revisionId) => activate.mutateAsync(revisionId)}
      onCreate={(input) => create.mutateAsync(input)}
      onCreateRevision={(profileId, revision) =>
        createRevision.mutateAsync({ profileId, revision })}
      onDelete={(profileId) => remove.mutateAsync(profileId)}
      onTest={(revisionId) => testRevision.mutateAsync(revisionId)}
      profiles={profiles.data ?? []}
      status={status.data ?? { status: "setup_required", active: null }}
      types={types.data ?? []}
    /></div>
  );
}
