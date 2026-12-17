import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { useDashboardMe } from "@/lib/api";
import type { DashboardAgentChoice } from "@/lib/api/hooks";
import { teamErrorMessage, useMoveAgentToTeam } from "@/lib/api/teams";
import { TransferOwnerDialog } from "@/app/teams";

/**
 * Who the Agent belongs to: its owner alone, or a team. Moving it changes whose models and Workers
 * it uses, so it needs a model of its new library afterwards and does not take files along.
 */
export function AgentTeamSection({ agent }: { readonly agent: DashboardAgentChoice }) {
  const me = useDashboardMe();
  const move = useMoveAgentToTeam(agent.id);
  const managedTeams = (me.data?.teams ?? []).filter(team => team.role === "owner" || team.role === "admin");
  const [target, setTarget] = useState("");
  const myRole = me.data?.teams?.find(team => team.id === agent.teamId)?.role;
  const consequences = "移动后智能体回到待配置状态，需要在新的模型库里重新选择默认模型；任务角色和分身固定模型会被清除。节点上的工作文件不会迁移，上下文会在新节点重建。智能体正在运行任务时不能移动。";
  return (
    <section className="rounded-xl border border-border bg-card p-5">
      <div className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold">归属</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {agent.teamId
              ? agent.access === "owner"
                ? `属于团队「${agent.teamName ?? "团队"}」：使用团队的模型和节点，团队成员都能看到它。你是它的负责人。`
                : `属于团队「${agent.teamName ?? "团队"}」：使用团队的模型和节点，团队成员都能看到它。你是它的管理员。`
              : "个人智能体：使用你自己的模型和 Worker，只有你能看到。"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {agent.teamId ? (
            <>
              {(agent.access === "owner" || myRole === "owner") && (
                <TransferOwnerDialog team={{ id: agent.teamId, name: agent.teamName ?? "" }}
                  agent={{ id: agent.id, name: agent.name, owner: { accountId: agent.ownerAccountId, displayName: "", avatarUrl: null } }}
                  trigger={<Button size="sm" variant="outline">转让负责人</Button>} />
              )}
              {agent.access === "owner" && (
                <ActionDialog title="移出团队" submitLabel="移出团队" description={consequences}
                  error={move.error ? teamErrorMessage(move.error) : undefined}
                  onSubmit={() => move.mutateAsync({ teamId: null })}
                  trigger={<Button size="sm" variant="ghost" className="text-muted-foreground">移出团队，改为个人智能体</Button>}>
                  <p className="text-sm">「{agent.name}」将改用你自己的模型和 Worker，团队成员将看不到它。</p>
                </ActionDialog>
              )}
            </>
          ) : managedTeams.length > 0 ? (
            <ActionDialog title="移入团队" submitLabel="移入团队" description={consequences}
              error={move.error ? teamErrorMessage(move.error) : undefined}
              submitDisabled={!target}
              onSubmit={() => move.mutateAsync({ teamId: target })}
              trigger={<Button size="sm" variant="outline">移入团队</Button>}>
              <label className="block space-y-1.5 text-sm">
                目标团队
                <SelectField aria-label="目标团队" fullWidth value={target} placeholder="选择团队" onValueChange={setTarget}
                  options={managedTeams.map(team => ({ value: team.id, label: team.name }))} />
              </label>
              <p className="text-xs text-muted-foreground">推荐直接在团队下新建智能体；移入适合把已调好的个人智能体交给团队使用。</p>
            </ActionDialog>
          ) : (
            <p className="text-xs text-muted-foreground">你还不是任何团队的所有者或管理员，无法移入团队。</p>
          )}
        </div>
      </div>
    </section>
  );
}
