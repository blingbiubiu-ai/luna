import { useSyncExternalStore, type ReactNode } from "react";

import { useDashboardAgents, useDashboardMe } from "@/lib/api";
import { accountPageHref, type AccountPage } from "@/lib/account-pages";
import { appHistory } from "@/lib/app-history";
import { AgentPlugins } from "./plugins/agent-plugins";
import { AgentProfiles } from "./settings/agents";
import { AccountWorkers } from "./settings/workers";

/** The signed-in account's active Agents and the one named by `?agent=`, defaulting to the first. */
function useAccountAgent(page: AccountPage) {
  const me = useDashboardMe();
  const agents = useDashboardAgents();
  const search = useSyncExternalStore(appHistory.subscribe, () => appHistory.location.search, () => "");
  const accountId = me.data?.account?.id;
  const owned = (agents.data?.agents ?? []).filter(agent => agent.ownerAccountId === accountId && agent.status === "active");
  const requested = new URLSearchParams(search).get("agent");
  const selected = owned.find(agent => agent.id === requested) ?? owned[0];
  function select(agentId: string) {
    const params = Object.fromEntries(new URLSearchParams(appHistory.location.search));
    appHistory.replace(accountPageHref(page, agentId, params));
  }
  return { loading: me.isPending || agents.isPending, error: me.error ?? agents.error, owned, selected, select };
}

function AgentRequired({ state, children }: { readonly state: ReturnType<typeof useAccountAgent>; readonly children: (agentId: string) => ReactNode }) {
  if (state.loading) return <p role="status" className="p-6 text-sm text-muted-foreground">正在加载…</p>;
  if (state.error) return <p role="alert" className="p-6 text-sm text-destructive">无法加载 Agent。</p>;
  if (!state.selected) return <p className="p-6 text-sm text-muted-foreground">你还没有启用中的 Agent。新建 Agent 后即可在这里配置。</p>;
  return <>{children(state.selected.id)}</>;
}

/** Model profile library of the account; activating a default model applies to all active Agents. */
export function AccountModelsPage() {
  const state = useAccountAgent("models");
  const allAgentIds = state.owned.map(agent => agent.id);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AgentRequired state={state}>
        {agentId => <AgentProfiles key={agentId} agentId={agentId} allAgentIds={allAgentIds} />}
      </AgentRequired>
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
