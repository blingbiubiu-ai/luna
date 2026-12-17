import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api/client";
import { dashboardAgentsKey, type DashboardAgentChoice } from "@/lib/api/hooks";
import { teamsKey } from "@/lib/api/teams";
import { appHistory } from "@/lib/app-history";
import { useSpace } from "@/lib/space";

/**
 * Creates an Agent in the given team (or the current space when omitted) and opens its workspace.
 */
export function CreateAgentDialog({ open, onOpenChange, team: explicitTeam }: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly team?: { readonly id: string; readonly name: string } | null;
}) {
  const inputId = useId();
  const queryClient = useQueryClient();
  const space = useSpace();
  const team = explicitTeam !== undefined
    ? explicitTeam
    : space?.kind === "team" ? { id: space.id, name: space.name } : null;
  const [name, setName] = useState("");
  const request = useRef<{ name: string; key: string } | null>(null);

  const create = useMutation({
    mutationFn: async ({ name: agentName, key }: { name: string; key: string }) => {
      const { agent } = await apiFetch<{ agent: DashboardAgentChoice }>("/agents", {
        method: "POST",
        headers: { "Idempotency-Key": `${key}:${team?.id ?? "personal"}` },
        body: JSON.stringify(team ? { name: agentName, teamId: team.id } : { name: agentName }),
      });
      // The Agent switcher must list it before its page opens.
      await queryClient.invalidateQueries({ queryKey: dashboardAgentsKey });
      if (team) await queryClient.invalidateQueries({ queryKey: teamsKey });
      return agent;
    },
    onSuccess: (agent) => {
      request.current = null;
      setName("");
      onOpenChange(false);
      appHistory.push(`/agent/${encodeURIComponent(agent.id)}`);
    },
  });

  function handleOpenChange(nextOpen: boolean) {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setName("");
      request.current = null;
      create.reset();
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const value = name.trim();
    if (!value || create.isPending) return;
    if (request.current?.name !== value) {
      request.current = { name: value, key: crypto.getRandomValues(new Uint32Array(4)).join("-") };
    }
    create.mutate(request.current);
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>新建智能体</DialogTitle>
            <DialogDescription>
              {team
                ? `将在团队「${team.name}」下创建，使用团队的模型和节点，团队成员都能看到它。`
                : "将在个人空间创建，使用你自己的模型和 Worker。"}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <label htmlFor={inputId} className="text-sm font-medium leading-none">智能体名称</label>
            <Input
              id={inputId}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (create.error) create.reset();
              }}
              maxLength={100}
              autoFocus
              disabled={create.isPending}
              placeholder="例如：代码助手、运维巡检"
              required
            />
          </div>
          {create.error && (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {create.error.message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={create.isPending} onClick={() => handleOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={!name.trim() || create.isPending}>
              {create.isPending ? "正在创建…" : "创建智能体"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
