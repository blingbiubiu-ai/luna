import { useSyncExternalStore } from "react";

import { useDashboardAgents, useDashboardMe } from "@/lib/api";
import { appHistory } from "@/lib/app-history";
import { AgentPlugins } from "./plugins/agent-plugins";
import { AgentProfiles } from "./settings/agents";
import { AccountWorkers } from "./settings/workers";

/** The signed-in account's active Agents and the one named by `?agent=`, defaulting to the first. */
function useAccountAgent() {
  const me = useDashboardMe();
  const agents = useDashboardAgents();
  const search = useSyncExternalStore(appHistory.subscribe, () => appHistory.location.search, () => "");
  const accountId = me.data?.account?.id;
  const owned = (agents.data?.agents ?? []).filter(agent => agent.ownerAccountId === accountId && agent.status === "active");
  const requested = new URLSearchParams(search).get("agent");
  const selected = owned.find(agent => agent.id === requested) ?? owned[0];
  return { owned, selected };
}

/** Model profile library of the account; profiles work even before creating an Agent, and activating applies to all active Agents. */
export function AccountModelsPage() {
  const state = useAccountAgent();
  const allAgentIds = state.owned.map(agent => agent.id);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AgentProfiles agentId={state.selected?.id} allAgentIds={allAgentIds} />
    </div>
  );
}

/** Plugin enablement, configuration and model logins of the account, shared by all of its Agents. */
export function AccountPluginsPage() {
  return (
    <section className="mx-auto w-full max-w-7xl p-4 pb-8 md:p-7">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">插件</h1>
          <p className="mt-1 text-xs text-muted-foreground">插件的启用与配置属于你的账号，对你所有的 Agent 生效。</p>
        </div>
      </header>
      <AgentPlugins agentId="" />
    </section>
  );
}

export function AccountWorkersPage() {
  return <AccountWorkers />;
}
