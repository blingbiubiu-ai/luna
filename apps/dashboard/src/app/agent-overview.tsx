import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useState } from "react";

import { ShadowPicker, useShadowScope } from "@/components/shadow-picker";
import { useAgentBasePath, useRouteAgent } from "@/lib/agent-route";
import {
  useAgentConfigStatus,
  useProactivityOverview,
  useRuntimeStatus,
  useSessions,
  useTasks,
} from "@/lib/api";
import { useAgentOnboarding } from "@/lib/api/lineage";

import { HomeOverview } from "./home-overview";
import { AgentOnboardingView } from "./onboarding";

export const Route = createFileRoute("/$agentId/")({ component: AgentHome });

/** A team member's home in a team Agent is its conversations; the overview is the owner's. */
function AgentHome() {
  const agent = useRouteAgent();
  return agent.access === "member" ? <Navigate to={`/${encodeURIComponent(agent.id)}/sessions`} replace /> : <AgentOverview />;
}

function AgentOverview() {
  const agent = useRouteAgent();
  const base = useAgentBasePath();
  const selection = useShadowScope();
  const { scope } = selection;
  const [showRuntimeOverview, setShowRuntimeOverview] = useState(false);

  const onboardingQuery = useAgentOnboarding(agent.id);
  const onboarding = onboardingQuery.data;
  const { data: tasks = [], isLoading: tasksLoading } = useTasks(scope);
  const { data: sessions = [], isLoading: sessionsLoading } = useSessions(scope);
  const { data: proactivity } = useProactivityOverview(scope);
  const {
    data: runtimeStatus,
    isLoading: runtimeLoading,
    error: runtimeError,
  } = useRuntimeStatus(agent.id);
  const configStatus = useAgentConfigStatus(agent.id);
  const activeProfile = configStatus.data?.active;
  const activeModelLabel = activeProfile
    ? `${activeProfile.agentType} · ${activeProfile.model}`
    : undefined;

  const hasCoreConfig = Boolean(onboarding?.checks.hasModel && onboarding?.checks.hasWorker);
  const needsOnboarding = Boolean(onboarding && !hasCoreConfig);

  if (needsOnboarding && !showRuntimeOverview) {
    return (
      <AgentOnboardingView
        embedded
        onViewOverview={() => setShowRuntimeOverview(true)}
      />
    );
  }

  return (
    <HomeOverview
      activeModelLabel={activeModelLabel}
      shadowCount={selection.availableShadows.length}
      scopePicker={
        selection.availableShadows.length > 1 ? (
          <ShadowPicker selection={selection} size="sm" />
        ) : null
      }
      scopeError={selection.error}
      tasks={tasks}
      sessions={sessions}
      tasksLoading={tasksLoading}
      sessionsLoading={sessionsLoading}
      runtimeStatus={runtimeStatus}
      runtimeLoading={runtimeLoading}
      runtimeError={runtimeError}
      proactivity={proactivity}
      proactivityHref={`${base}/proactivity`}
    />
  );
}
