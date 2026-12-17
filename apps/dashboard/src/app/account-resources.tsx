import { AgentProfiles } from "./settings/agents";
import { AccountWorkers } from "./settings/workers";

/** Model profile library and account default model; works independently of individual Agents. */
export function AccountModelsPage() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AgentProfiles />
    </div>
  );
}

export function AccountWorkersPage() {
  return <AccountWorkers />;
}
