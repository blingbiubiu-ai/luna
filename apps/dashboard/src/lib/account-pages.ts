/** Account-level resource pages beside "Agents" on the platform rail; they are not inside any Agent route. */
export type AccountPage = "models" | "plugins" | "workers";

/**
 * Link to an account page. Model activation and Worker model logins still act on one Agent,
 * named by the `agent` query parameter.
 */
export function accountPageHref(page: AccountPage, agentId?: string, params?: Record<string, string>): string {
  const query = new URLSearchParams(params);
  if (agentId) query.set("agent", agentId);
  const search = query.toString();
  return `/account/${page}${search ? `?${search}` : ""}`;
}
