# Identity And Users

## Concept Boundaries

Luna handles external channel identities, internal users, authorization subjects, and artifact access relationships. These concepts must stay separate:

- **Canonical User**: Luna's stable internal user and the subject for authorization and audit.
- **Channel Identity**: an external identity snapshot visible in a channel, used for display, mentions, and provider debugging.
- **Related User**: the human user associated with a Luna-produced resource and authorized to access the artifact produced by that interaction.
- **Group/Channel Surface**: the place where a message happened; it is not the owner of a resource.

Luna is the agent that produces runtime data. Human users are not the sole producers of all Luna data, but Luna can authorize the relevant human user to access resources produced by their interaction.

## Canonical User

`users` is Luna's canonical user table. `kind` can be `human`, `bot`, `service`, or `system`, representing the subject types understood by the runtime.

Canonical users:

- Act as the authorization subject for Dashboard, CLI, MCP, and Service APIs.
- Participate in group membership and operation grant evaluation.
- Provide a stable identity for audit, resource access, and visibility decisions.
- Can connect multiple channel identities or login identities.

Authorization must not be granted directly to channel identities. External channel ids, open ids, union ids, local ids, or SSO claims should first resolve to a canonical user.

## Channel Identity

`channel_identities` stores external channel identities and profile snapshots such as Feishu open_id, union_id, avatar, and display name. It is a provider-neutral external actor record, not an authorization subject.

Channel identities:

- Display message senders, mention targets, and profile data.
- Preserve provider raw profile snapshots for debugging.
- Resolve canonical ownership through `channel_user_bindings`; claim evidence is recorded separately in `identity_observations`.
- Support channel rendering and provider fallback behavior.

`user_identity_links` connects canonical users to abstract identity claims such as `lark/open_id`, `wechat/open_id`, `sso/user_id`, or `local/local_id`. One canonical user can be linked to multiple channel identities.

## Profile Trust And Refresh

Channel identity profile fields are not all equally trustworthy.

Current rules:

- Strong sender or directory snapshots may update canonical channel-profile fields such as display name and avatar.
- Low-confidence mention-only snapshots are allowed for mention resolution, but they do not overwrite canonical profile fields.
- When a field is unknown, Luna prefers leaving it empty over filling it with a guessed fallback string.
- Later stronger channel signals can then fill missing display or avatar data without first undoing a synthetic placeholder.

This is important for imported history and mention enrichment, where the first seen profile may be incomplete.

## Bot And Human Classification

Canonical user kind should come from explicit provider signals, not display-name heuristics.

Current rules:

- `identity.kind === "bot"` maps to canonical `bot`.
- provider mention metadata such as `mentioned_type: "bot"` also maps to canonical `bot`.
- explicit `system` signals map to canonical `system`.
- plain user identities map to canonical `human`.

Luna should not special-case its own bot identity by matching display names such as `"Luna"` or other label keywords.

## Related User

Related user is the artifact access concept. It replaces the older `created_for_user_id` mental model: the resource is produced by Luna, but a relevant human user from the interaction should be authorized to access it.

This is more precise than "owner":

- The resource fact is managed by Luna Service.
- The actual producer may be a runner, diagnosis tool, or channel adapter.
- The human user is the person authorized to access the interaction output.
- After a signed link expires, the related user can still access their related artifact through authenticated authorization.

Related users affect Dashboard visibility, artifact access policy, Feishu reply link usability, and audit explanation.

## Group Chat Association

Group chat messages have two dimensions:

- The message occurred in a group/channel surface.
- The interaction may still be associated with the sender or another explicitly identified related user.

Images, files, or reports from a group chat can be related to the sender or relevant user. This does not change the group context for the message, and it does not make the group itself the user subject for the artifact. Channel-level context is still represented by session, surface, and timeline facts.

## Permission Impact

Authorization should be read in this order:

1. Resolve the request, login session, or runner token into a canonical user or runner scope.
2. Evaluate operations through user, group, and operation grants.
3. For artifacts, additionally check signed link validity, related user, runner scope, or internal service authority.
4. Dashboard, Feishu, and CLI should present the same authorization facts in surface-appropriate ways.

Service bearer token is a service operation. It should not be described as a user model that can read other users' resources arbitrarily.

## Data Flow

```mermaid
flowchart LR
  ProviderIdentity[External provider identity] --> ChannelIdentity[channel_identities]
  ChannelIdentity --> IdentityLink[user_identity_links]
  IdentityLink --> User[users canonical user]
  User --> Grants[groups and authorization_rules]
  User --> RelatedArtifacts[artifact related user]
```

When an inbound message reaches Luna, the adapter first converts provider identity into `ChannelIdentity`. The identity directory then materializes or resolves a canonical user from the channel identity and identity claims. Authorization, audit, and artifact access are based on the canonical user or runner scope.

## Primary Code Paths

- `src/data/schema/users.ts`
- `src/data/schema/channel-identities.ts`
- `src/channels/identity-profile-trust.ts`
- `src/identity/identity-directory.ts`
- `src/server/policy/authorization-subject.ts`
- `src/permissions/permission-engine.ts`

## Display-name fallback

User display names are resolved when identity/message data is written, and persisted in
`users.display_name`. `profile_source=mention` distinguishes a message mention fallback
from official channel data and manual profiles. Valid mentions update missing or
mention-sourced names through an existing scoped identity link. Manual and official
names take precedence; empty names and ID placeholders never overwrite valid names.
Official profile refresh promotes a mention name to channel source, even when the text
is identical. Avatars update independently; absent avatars render name initials.

Migration 0003 performs a one-time backfill from linked channel profiles and historical
mentions, preferring official profiles and then the newest valid mention. Dashboard
reads use the user table directly and never aggregate mention history for display names.
Name provenance affects profile updates only, never identity matching or authorization.

Feishu user and mention profile caches expire after one hour on success and five minutes
on failure. The next event retries an expired lookup; there is no polling task.

### Dashboard 删除用户

管理员可通过 `DELETE /api/users/:id` 逻辑删除用户。当前登录用户和系统身份不可删除，仍被活跃会话绑定的机器人也不可删除；有未完成消息或任务时返回 409。事务内将用户标记为 `deleted`，移除身份观察记录、渠道用户绑定、身份链接、群组成员关系和用户权限，撤销访问令牌、登录授权，并停用该用户的计划。历史消息作者和审计引用保留。已删除用户的 Dashboard cookie 不能继续访问受保护接口。用户列表隐藏删除记录；历史消息、提及和任务中的用户链接展示“已删除”标记，并允许关联 Agent 的所有者读取只读详情（保留原名称和历史活动，隐藏删除、身份与权限管理操作）。写接口仍拒绝已删除用户；后续外部来信通过正常身份标准化创建新用户，不继承旧权限。

### 系统身份类型

每个 Shadow 创建独立 `kind=system` 的回复用户。已验证的飞书机器人通过活跃 Shadow binding 关联到该用户；重新绑定不会合并旧 Shadow 用户或改写历史作者。旧全局 `luna:bot` 创建/绑定模块已删除，启动不再创建该用户。旧 ID 仅存在于历史 SQL 迁移和待离线转换的存量中；正式切换按归属改写并保留审计。

删除保护以 `kind=system` 为依据，不再依据 ID 或 `profileSource`；后者仅描述资料来源。当前登录用户单独保护。普通 `bot` 可删除，但活跃会话仍引用其 `bot_user_id` 时拒绝删除。


### 消息发送者约束

普通用户消息和 AI 回复写入 MessageStore 时必须提供 canonical 用户或可标准化的渠道发送者。缺失发送者失败。正常发送、工作状态卡及回复分发通过 SessionStore.requireReplyUserId 校验本会话 Shadow system 用户与活跃 Agent/Shadow/原绑定，不从回执推断作者。MessageStore 通用原始写入口的 assistant 作者一致性仍需继续收紧；内部事件作者仍独立处理。

### Canonical bot and channel identity presentation

Dashboard 本地会话使用所选 Shadow 回复用户，不声明虚拟 provider self identity。外部机器人由 recordShadowBotIdentity 关联当前 Shadow；不会无差别重写历史消息。用户详情通过 claim observations 展示各渠道标识。旧虚拟身份只由离线转换处理，不加入新运行时兼容逻辑。

Dashboard 在处理已认证的会话时，将 `luna-dashboard` 的发送者身份关联到登录用户。后续消息入站和消息持久化复用这个关联，渠道身份与消息作者使用同一 Luna 用户 ID。

Runner 使用 `luna users search --query <名称>` 查询当前通道的用户和机器人，按 Luna 用户 ID 查询详情时使用 `luna users get <ID>`。需要按类型筛选时可以加 `--kind user` 或 `--kind bot`。目录优先使用本地已关联记录，群会话按名称未命中时通过渠道适配器查询当前群。适配器负责提供商协议和身份归一化。对本 Agent 已绑定的分身，群列表和已验证机器人名称均唯一且目标机器人确认在群时，复用身份目录把观察到的通道身份关联到分身回复用户。飞书 @ 使用发送应用看到的 `open_id`，不同应用的身份记录可以关联同一 Luna 用户。

## Platform identity conversion in the current worktree

The platform migration adds `channel_user_bindings` (one canonical user per channel identity) and `identity_observations` (many channel observations per canonical claim). `user_identity_links` now owns only the canonical claim; its old `channel_identity_id` column is removed. Message persistence, recipient lookup, runner directory and Dashboard projections read channel ownership from the binding table. They no longer let the last bot observation overwrite another bot's link.

Materialization is transactional, including directory profile updates. Conflicting canonical claims or a conflict between an existing channel binding and a claim fail without automatically merging users. A human identity cannot silently change into a bot. Verified self-bot binding uses the current Shadow reply user. Once the previous Bot user has no remaining channel bindings or identity links, Luna records the Shadow reply user as its canonical identity. Historical message authors keep their stored IDs. The global luna-bot module and its historical-author rewriting path have been removed.

`feishu-identity-scopes.ts` builds provider claims using the authenticated application scope: `open_id` uses `app:<appId>`, `user_id` requires `tenant:<tenantKey>`, and `union_id` requires a trusted `developer:<developerId>`. Feishu and Lark namespaces are separate. Inbound normalization, history backfill and post-enrichment identity rebuilding use the shared builder. Ordinary external-ID observations use a channel scope. Empty or wrongly scoped Feishu/Lark claims are rejected. Trusted developer metadata still needs to be wired into channel configuration before union-based cross-application association is available; an unscoped union ID is not used as a substitute.

These changes are in the development worktree, not deployed against the existing local database. Service startup now rejects pre-platform or unfinished database conversion before running schema mutations. The offline migration must preserve old claim/channel associations in the new tables before removing the old column. Only a newly initialized empty database is marked ready by startup; an interrupted offline conversion cannot mark itself ready through a service restart.
