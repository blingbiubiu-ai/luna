import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import type { DashboardAgentChoice } from "@/lib/api/hooks";
import {
  teamErrorMessage,
  useAgentAdmins,
  useRemoveAgentAdmin,
  useSetAgentAdmin,
  useTeamMembers,
  type AgentAdminPermission,
  type AgentAdminPermissionDefinition,
  type DashboardAgentAdmin,
} from "@/lib/api/teams";

function PermissionChecklist({
  catalog,
  selected,
  onToggle,
}: {
  readonly catalog: readonly AgentAdminPermissionDefinition[];
  readonly selected: readonly AgentAdminPermission[];
  readonly onToggle: (id: AgentAdminPermission) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="text-xs font-medium text-muted-foreground">授予管理权限（至少选择一项）</div>
      <div className="space-y-2">
        {catalog.map((item) => {
          const checked = selected.includes(item.id);
          return (
            <label
              key={item.id}
              className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border px-3 py-2.5 text-sm hover:bg-muted/40"
            >
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
                checked={checked}
                onChange={() => onToggle(item.id)}
              />
              <span className="min-w-0 flex-1">
                <span className="block font-medium leading-snug">{item.label}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{item.description}</span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

function EditAdminDialog({
  agentId,
  admin,
  catalog,
}: {
  readonly agentId: string;
  readonly admin: DashboardAgentAdmin;
  readonly catalog: readonly AgentAdminPermissionDefinition[];
}) {
  const setAdmin = useSetAgentAdmin(agentId);
  const [selected, setSelected] = useState<AgentAdminPermission[]>(admin.permissions);
  const toggle = (id: AgentAdminPermission) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));

  return (
    <ActionDialog
      title={`编辑管理员权限 · ${admin.displayName}`}
      submitLabel="保存权限"
      submitDisabled={selected.length === 0}
      error={setAdmin.error ? teamErrorMessage(setAdmin.error) : undefined}
      onSubmit={async () => {
        await setAdmin.mutateAsync({ accountId: admin.accountId, permissions: selected });
      }}
      trigger={<Button size="sm" variant="outline">权限</Button>}
    >
      <PermissionChecklist catalog={catalog} selected={selected} onToggle={toggle} />
    </ActionDialog>
  );
}

/**
 * Delegated administrators for a team Agent. Only the Agent's owner can add, edit, or remove
 * admins; delegated admins see a read-only list.
 */
export function AgentAdminsSection({ agent }: { readonly agent: DashboardAgentChoice }) {
  const isOwner = agent.access === "owner";
  const canView = isOwner || agent.access === "admin";
  const adminsQuery = useAgentAdmins(agent.id, Boolean(agent.teamId) && canView);
  const membersQuery = useTeamMembers(agent.teamId ?? "");
  const setAdmin = useSetAgentAdmin(agent.id);
  const removeAdmin = useRemoveAgentAdmin(agent.id);

  const catalog = adminsQuery.data?.permissionCatalog ?? [];
  const admins = adminsQuery.data?.admins ?? [];
  const defaultPermissions = catalog.filter((item) => item.defaultEnabled).map((item) => item.id);

  const [targetAccountId, setTargetAccountId] = useState("");
  const [selectedPermissions, setSelectedPermissions] = useState<AgentAdminPermission[]>([]);

  if (!agent.teamId || !canView) return null;

  const existingIds = new Set([agent.ownerAccountId, ...admins.map((item) => item.accountId)]);
  const candidates = (membersQuery.data ?? []).filter((member) => !existingIds.has(member.accountId));
  const labelById = new Map(catalog.map((item) => [item.id, item.label]));

  const effectiveSelected = selectedPermissions.length > 0 ? selectedPermissions : defaultPermissions;
  const toggleNewPermission = (id: AgentAdminPermission) => {
    setSelectedPermissions((prev) => {
      const base = prev.length > 0 ? prev : defaultPermissions;
      return base.includes(id) ? base.filter((item) => item !== id) : [...base, id];
    });
  };

  return (
    <section className="rounded-xl border border-border bg-card p-5">
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">智能体管理员</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              仅限当前团队的活跃成员，可按能力包授权共同维护；成员离开团队后权限自动失效。删除、迁移与转让仅负责人可操作。
            </p>
          </div>
          {isOwner && (
            <ActionDialog
              title="添加智能体管理员"
              submitLabel="确认授权"
              submitDisabled={!targetAccountId || effectiveSelected.length === 0}
              error={setAdmin.error ? teamErrorMessage(setAdmin.error) : undefined}
              onSubmit={async () => {
                await setAdmin.mutateAsync({ accountId: targetAccountId, permissions: effectiveSelected });
                setTargetAccountId("");
                setSelectedPermissions([]);
              }}
              trigger={
                <Button size="sm" variant="outline" disabled={candidates.length === 0}>
                  添加管理员
                </Button>
              }
            >
              <div className="space-y-4">
                <label className="block space-y-1.5 text-sm">
                  选择团队成员
                  <SelectField
                    aria-label="选择团队成员"
                    fullWidth
                    value={targetAccountId}
                    placeholder={candidates.length > 0 ? "选择团队成员" : "暂无可添加的团队成员"}
                    onValueChange={setTargetAccountId}
                    options={candidates.map((member) => ({
                      value: member.accountId,
                      label: member.displayName,
                    }))}
                  />
                </label>
                <PermissionChecklist
                  catalog={catalog}
                  selected={effectiveSelected}
                  onToggle={toggleNewPermission}
                />
              </div>
            </ActionDialog>
          )}
        </div>

        {adminsQuery.isLoading ? (
          <p className="text-xs text-muted-foreground">加载管理员列表…</p>
        ) : admins.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            暂未设置管理员。{isOwner && candidates.length === 0 ? "先在团队空间邀请成员后再授权。" : ""}
          </p>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border">
            {admins.map((admin) => (
              <div key={admin.accountId} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-sm font-medium">{admin.displayName}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {admin.permissions.map((perm) => (
                      <Badge key={perm} variant="secondary" className="text-[11px] font-normal">
                        {labelById.get(perm) ?? perm}
                      </Badge>
                    ))}
                  </div>
                </div>
                {isOwner && (
                  <div className="flex items-center gap-1.5">
                    <EditAdminDialog agentId={agent.id} admin={admin} catalog={catalog} />
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-muted-foreground hover:text-destructive"
                      disabled={removeAdmin.isPending}
                      onClick={() => removeAdmin.mutate(admin.accountId)}
                    >
                      移除
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
