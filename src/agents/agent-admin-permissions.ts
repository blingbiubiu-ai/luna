export const AGENT_ADMIN_PERMISSION_IDS = [
  "settings",
  "memory",
  "channels_access",
  "sessions_audit",
  "container_ops",
] as const;

export type AgentAdminPermission = typeof AGENT_ADMIN_PERMISSION_IDS[number];

export interface AgentAdminPermissionDefinition {
  readonly id: AgentAdminPermission;
  readonly label: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
}

/**
 * Single registry of grantable permissions for Team Agent administrators.
 * Adding, splitting, or merging permissions only updates this registry and
 * LEGACY_PERMISSION_EXPANSIONS; no database schema migration is required.
 */
export const AGENT_ADMIN_PERMISSION_CATALOG: readonly AgentAdminPermissionDefinition[] = [
  {
    id: "settings",
    label: "配置与模型",
    description: "切换默认模型、分身模型、任务角色、通用设置、定时任务与 Webhook",
    defaultEnabled: true,
  },
  {
    id: "memory",
    label: "记忆与人设",
    description: "查看与编辑分身人设、Agent 记忆、知识源与血统记忆",
    defaultEnabled: true,
  },
  {
    id: "channels_access",
    label: "通道与成员授权",
    description: "管理飞书机器人通道、分身增删及 Agent 内用户/群组授权规则",
    defaultEnabled: false,
  },
  {
    id: "sessions_audit",
    label: "群聊会话与排障",
    description: "查看该 Agent 下全部群聊会话、群聊任务与执行日志（不含他人单聊），清理异常任务",
    defaultEnabled: false,
  },
  {
    id: "container_ops",
    label: "节点与容器终端",
    description: "管理分身 Worker 节点挂载、容器 Root 开关并打开容器终端",
    defaultEnabled: false,
  },
] as const;

export const DEFAULT_AGENT_ADMIN_PERMISSIONS: readonly AgentAdminPermission[] =
  AGENT_ADMIN_PERMISSION_CATALOG
    .filter((item) => item.defaultEnabled)
    .map((item) => item.id);

const VALID_PERMISSION_SET = new Set<string>(AGENT_ADMIN_PERMISSION_IDS);

/**
 * Compatibility map for future permission splits or merges:
 * map a retired permission ID to one or more current permission IDs.
 */
const LEGACY_PERMISSION_EXPANSIONS: Readonly<Record<string, readonly AgentAdminPermission[]>> = {};

export function isAgentAdminPermission(value: unknown): value is AgentAdminPermission {
  return typeof value === "string" && VALID_PERMISSION_SET.has(value);
}

/** Normalize persisted or user-supplied permission IDs into a canonical, deduplicated list. */
export function normalizeAgentAdminPermissions(raw: unknown): AgentAdminPermission[] {
  let items: unknown[];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      items = Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  } else if (Array.isArray(raw)) {
    items = raw;
  } else {
    return [];
  }

  const seen = new Set<AgentAdminPermission>();
  for (const item of items) {
    if (typeof item !== "string") continue;
    if (isAgentAdminPermission(item)) {
      seen.add(item);
      continue;
    }
    const expanded = LEGACY_PERMISSION_EXPANSIONS[item];
    if (expanded) {
      for (const target of expanded) seen.add(target);
    }
  }
  return AGENT_ADMIN_PERMISSION_IDS.filter((id) => seen.has(id));
}
