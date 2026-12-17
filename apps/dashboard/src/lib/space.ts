import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import { useDashboardAgent, useDashboardMe } from "@/lib/api";

/**
 * A space is where the Dashboard currently works: the signed-in account's personal space, or one
 * of its teams. It decides where the rail's 智能体 / 模型 / 节点 / 团队 entries lead and which
 * colour marks the page. It is a view choice only; the Service authorizes every request itself.
 */
export type DashboardSpace =
  | { readonly kind: "personal"; readonly id: typeof PERSONAL_SPACE; readonly name: string; readonly color: SpaceColor }
  | { readonly kind: "team"; readonly id: string; readonly name: string; readonly role: "owner" | "admin" | "member"; readonly color: SpaceColor };

export interface SpaceColor {
  /** Marks, the active rail item and the header line. */
  readonly accent: string;
  /** Text on a tinted background in light mode. */
  readonly ink: string;
}

export const PERSONAL_SPACE = "personal";
const PERSONAL_COLOR: SpaceColor = { accent: "#748960", ink: "#4f6140" };
/** Team colours, picked by team id so a team keeps its colour on every page and device. */
const TEAM_PALETTE: readonly SpaceColor[] = [
  { accent: "#5866c2", ink: "#3b46a0" },
  { accent: "#b7791f", ink: "#7c5010" },
  { accent: "#2f8f86", ink: "#1d6159" },
  { accent: "#b4537a", ink: "#8a3459" },
  { accent: "#7a5bc4", ink: "#56399c" },
  { accent: "#3f7fbf", ink: "#285a8c" },
];

export function teamColor(teamId: string): SpaceColor {
  let hash = 0;
  for (const char of teamId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return TEAM_PALETTE[hash % TEAM_PALETTE.length]!;
}

/* The last chosen space, remembered per browser. */
const STORAGE_KEY = "luna.dashboard.space";
const listeners = new Set<() => void>();
let memory: string = PERSONAL_SPACE;
function readStored(): string {
  try { return (typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY)) ?? memory; } catch { return memory; }
}
export function selectSpace(id: string): void {
  if (readStored() === id) return;
  memory = id;
  try { localStorage.setItem(STORAGE_KEY, id); } catch { /* private mode keeps it in memory */ }
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useSelectedSpaceId(): string {
  return useSyncExternalStore(subscribe, readStored, () => PERSONAL_SPACE);
}

/**
 * The space a page itself belongs to, if any: a team page or team model page names its team, the
 * account's model and Worker pages are personal, and an Agent page follows the Agent.
 */
/** `/teams/` and `/teams` are the same page; the shell serves both. */
function normalize(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

export function spaceOfPath(rawPath: string, agentTeamId?: string | null): string | undefined {
  const path = normalize(rawPath);
  const team = /^\/teams\/([^/?]+)/.exec(path);
  if (team) return decodeURIComponent(team[1]!);
  // The team list is the personal space's 团队 page: from there you create or join teams.
  if (path.startsWith("/account/") || path === "/teams") return PERSONAL_SPACE;
  if (path.startsWith("/agent/") && agentTeamId !== undefined) return agentTeamId ?? PERSONAL_SPACE;
  return undefined;
}

/** Pages that belong to no space: they keep the current space but show no space label. */
export function isSpacelessPath(rawPath: string): boolean {
  const path = normalize(rawPath);
  return path.startsWith("/platform") || path.startsWith("/team-invite/") || path.startsWith("/invite/");
}

/**
 * The current space for a path. A page that belongs to a space selects it (so opening a team Agent
 * from anywhere switches to its team); other pages keep the last chosen space.
 */
export function useCurrentSpace(path: string): DashboardSpace {
  const me = useDashboardMe();
  const agentId = /^\/agent\/([^/]+)/.exec(path)?.[1];
  const agent = useDashboardAgent(agentId ? decodeURIComponent(agentId) : undefined);
  const stored = useSelectedSpaceId();
  const fromPath = spaceOfPath(path, agent.data ? agent.data.agent.teamId ?? null : undefined);
  const teams = me.data?.teams ?? [];
  const wanted = fromPath ?? stored;
  // Opening a page of a space makes it the current space for the pages that follow.
  useEffect(() => { if (fromPath) selectSpace(fromPath); }, [fromPath]);
  const team = teams.find(item => item.id === wanted);
  if (team) return { kind: "team", id: team.id, name: team.name, role: team.role, color: teamColor(team.id) };
  return { kind: "personal", id: PERSONAL_SPACE, name: "个人空间", color: PERSONAL_COLOR };
}

export type SpaceDestination = "agents" | "models" | "workers" | "team";

/** Where a rail entry leads in a space. Team Workers and settings are for team owners and admins only. */
export function spaceHref(space: DashboardSpace, destination: SpaceDestination): string | null {
  if (space.kind === "personal") {
    return { agents: "/", models: "/account/models", workers: "/account/workers", team: "/teams" }[destination];
  }
  const base = `/teams/${encodeURIComponent(space.id)}`;
  if ((destination === "workers" || destination === "team") && space.role === "member") return null;
  return { agents: "/", models: `${base}?tab=models`, workers: `${base}?tab=workers`, team: base }[destination];
}

/** The rail entry a path belongs to, so the matching entry stays highlighted after switching. */
export function destinationOfPath(rawPath: string, search: string): SpaceDestination | null {
  const path = normalize(rawPath);
  if (path === "/" || path.startsWith("/agent/")) return "agents";
  if (path === "/account/models") return "models";
  if (path === "/account/workers") return "workers";
  if (path === "/teams" || path.startsWith("/teams/")) {
    const tab = new URLSearchParams(search).get("tab");
    // The team's Agent tab belongs with 智能体; its default page with 团队 (personal) / 设置 (team).
    return tab === "models" ? "models" : tab === "workers" ? "workers" : tab === "agents" ? "agents" : "team";
  }
  return null;
}

/** The current space, provided once by the app frame for the rail, headers and dialogs. */
export const SpaceContext = createContext<DashboardSpace | null>(null);
export function useSpace(): DashboardSpace | null {
  return useContext(SpaceContext);
}

/** Inline style that sets the space colour variables for everything inside. */
export function spaceStyle(space: DashboardSpace): Record<string, string> {
  return { "--space-accent": space.color.accent, "--space-ink": space.color.ink };
}
