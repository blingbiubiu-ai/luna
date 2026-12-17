# Teams

A team is a set of accounts. An Agent may belong to a team: team members see it
and talk to it from the Dashboard, and its models and Workers belong to the team
rather than to any person. One member, the Agent's owner, manages it.

## Model

| Table | Meaning |
| --- | --- |
| `teams` | `id`, `name`, `status` (`active`, `deleted`), creator |
| `team_memberships` | `(team_id, account_id)`, `role` (`owner`, `admin`, `member`), `status` (`active`, `removed`), the invite used |
| `team_invites` | Shareable links: token hash, role granted, label, use limit, expiry, `active`/`revoked` |
| `luna_agents.team_id` | Set for a team Agent; null for a personal Agent |
| `agent_owner_transfers` | Audit of owner changes of team Agents |
| `agent_admins` | `(agent_id, account_id)`, `permissions_json`, `granted_by_account_id`: delegated administrators for team Agents |

`luna_agents.owner_account_id` stays the Agent's owner. For a team Agent it is the
member who manages it on the team's behalf; it can be transferred.

`TeamStore` (`src/teams/team-store.ts`) owns teams, memberships and invites.
`TeamAgentService` (`src/teams/team-agent-service.ts`) moves Agents between a
person and a team and transfers team Agents.

## Creating a team

`POST /api/teams` requires `canAccountCreateTeam(db, accountId)`: platform
administrators are always allowed, while other accounts need an explicit
platform grant (`authorization_rules` target `system.team.create`), toggled by
platform administrators via `PUT /api/accounts/:id/team-create` on `/platform/accounts`.
`GET /api/auth/me` exposes `canCreateTeam` so the Dashboard shows or hides the
create-team entry points.

## Roles

Team roles govern the team itself:

| Role | May |
| --- | --- |
| owner | Everything an admin may; grant and remove the owner role; direct-add or invite admins; delete the team; transfer any team Agent |
| admin | Rename the team; direct-add or invite members (searching active non-member accounts via `GET /api/teams/:teamId/member-candidates` and adding via `POST /api/teams/:teamId/members`); change member and admin roles; remove non-owners; manage the team's model library, provider logins and Workers; move personal Agents into the team |
| member | See members and team Agents; create team Agents (becoming their owner); see team model names; leave |

Invariants: a team always keeps an active owner; a member who owns team Agents
transfers them before leaving or being removed; a team with Agents or Workers
cannot be deleted; deleting an account removes its memberships and is refused
while it is a team's only owner.

## Access to a team Agent

Access is derived on every request, never stored:
`AgentStore.accessOf(accountId, agentId)` is `owner` for the Agent's owner, `admin` for an
active member of its active team with delegated capability packs in `agent_admins`, and
`member` for any other active team member while the Agent is active. Platform administration
grants nothing.

- `requireOwner` keeps its meaning for ownership-only operations (delete, move, transfer,
  and managing `agent_admins`).
- `requirePermission(accountId, agentId, perm)` authorizes `owner` or a delegated `admin`
  holding one of the 5 extensible capability packs (`settings`, `memory`, `channels_access`,
  `sessions_audit`, `container_ops`, defined in `src/agents/agent-admin-permissions.ts`).
- `actorFor(..., { allow: "member" })` lets a team member (or delegated admin) act on
  conversation routes using their own user (`users.account_id`). Admins granted
  `sessions_audit` gain visibility into all group sessions and group-linked tasks through
  `ResourceRouteAccess`, while other users' 1-on-1 direct/private sessions remain hidden.
- Leaving a team, moving the Agent out of its team, or transferring ownership to an admin
  clears the corresponding `agent_admins` rows.
- The Dashboard shows members only 会话 and 任务, and shows delegated admins the sidebar
  sections matching their granted `permissions`. Owner manages admins under
  `/agent/:agentId/settings/general` (`AgentAdminsSection`).

## Resources

`resourceOwnerOf(agent)` is the team for a team Agent and the owner's account
otherwise; `resourceOwnerKey` names it outside the Service database (`team:<id>` or
the account id).

- **Models.** `agent_profiles.team_id` marks a profile of a team's library;
  `account_id` then records the account that created it. `space_default_models`
  stores the team's default model under `owner_key = team:<id>`, managed by team
  owners and admins independently of whether any team Agent exists or who owns it.
  A team Agent without an explicit `active_agent_config` override automatically
  inherits its team's default model, and may only use its team's profiles for
  overrides, Shadow selections, task roles and task defaults. `profileServesAgent`
  checks this in the services, and database triggers enforce it for those tables,
  for invocation configuration, and for changing an Agent's `team_id` or owner
  while it still points at another library. See
  [Agent configuration](agent-configuration.md).
- **Provider logins.** A team's provider login is owned by `team:<id>` in the model
  gateway; Job keys of a team Agent use it. Members read the login state; owners and
  admins sign in and out. See [Model gateway](model-gateway.md).
- **Workers.** `workers.manager_kind = 'team'` with `manager_team_id`. A team Agent
  runs on its team's Workers or on platform Workers, never on a person's;
  `WorkerStore.allowedFor(owner)` is the single lookup for an Agent's Workers. See
  [Workers and placements](workers-and-placements.md).

## Moving and transferring

`PUT /api/agents/:id/team { teamId | null }` moves an Agent into a team (its owner,
who must manage the target team) or back to its owner. It refuses while invocations
are unsettled, releases placements on the previous kind of Worker (platform
placements stay), clears per-Agent overrides, Shadow selections, task roles and task
defaults; the moved Agent then inherits the target space's `space_default_models` if
configured, or is `setup_required` until one is set. Files on Workers are not migrated.

`PUT /api/agents/:id/owner { accountId }` hands a team Agent to another active
member; the current owner or a team owner may do it, admins may not, since the new
owner sees every conversation. Owner-derived behaviour (background routines,
notifications, approvals, trust, full visibility) follows `owner_account_id`. In the
same transaction the service rewrites records that persisted the former owner's
user as the acting user: `session_schedules`, pending `session_commands`, and the
creator of the heartbeat, consolidation and onboarding sessions. Personal Agents
cannot be transferred.

## Team semantics for Runners

A team Agent's `<soul>` carries `team: {id, name}`; senders carry
`team: "owner" | "admin" | "member"` when their user belongs to an account still in
the team (`shadowPeople`). For team Agents only, the `<soul>` text adds that a team role
marks a colleague and grants nothing (`TEAM_NOTE` in `runner-instructions.ts`). Verified channel claims of team members resolve to
their users like the owner's (`IdentityDirectory.resolveMatchingOwnerUserByClaims`),
when exactly one recognized account matches.

## APIs and Dashboard

`/api/teams` (list, create, rename, delete, members, roles, invites, team Agents),
`/api/team-invites/:token` (preview, accept), `POST /api/agents { teamId }`,
`PUT /api/agents/:id/team`, `PUT /api/agents/:id/owner`, and `teams` in
`/api/auth/me`. `/api/agent-config/*?teamId=` addresses a team's library and
`/api/model-providers/*?teamId=` its logins; `/api/workers?manager=team&teamId=` and
binding codes with `manager: "team"` its Workers.

Dashboard: the space switcher on the Luna brand (see [Dashboard](dashboard.md)),
`/teams` (team cards, 新建团队, 加入团队 by pasting an invite link) and `/teams/:id` (the team
home: members, the team's Agents and, for owners and admins, invite links; `?tab=agents`,
`?tab=models` and `?tab=workers` show one resource, the last for owners and admins), `/team-invite/:token`, the Agent switcher listing only
the current space's Agents, an 归属 choice when creating an Agent, an
归属 section on Agent settings (move, transfer), and 团队节点 instead of 我的 Worker
in a team Agent's Shadow placement.
