import { desc, eq } from "drizzle-orm";

import type { DrizzleDB } from "@/data";
import { taskRuns, tasks } from "@/data/schema";

/**
 * Resolves the display Task status from the persistent Task row and its latest
 * Task Run. A `waiting` run is a terminal outcome for that run attempt (paused),
 * so a subsequent task-level transition (e.g. cancelling a waiting task) updates
 * `tasks.status` without mutating the historical run row; terminal task statuses
 * must not regress back to `waiting`.
 */
export function resolveProjectedTaskStatus(
  taskStatus: string,
  latestRunStatus: string | undefined,
): string {
  if (latestRunStatus === undefined || latestRunStatus === taskStatus) {
    return taskStatus;
  }
  if (
    latestRunStatus === "waiting" &&
    (taskStatus === "cancelled" ||
      taskStatus === "completed" ||
      taskStatus === "failed")
  ) {
    return taskStatus;
  }
  return latestRunStatus;
}

/**
 * Projects the display Task status from the latest Task Run when one exists.
 */
export function taskWithLatestRunStatus(
  db: DrizzleDB,
  task: typeof tasks.$inferSelect,
): typeof tasks.$inferSelect {
  const latestRun = db
    .select({ status: taskRuns.status })
    .from(taskRuns)
    .where(eq(taskRuns.task_id, task.id))
    .orderBy(desc(taskRuns.run_index))
    .limit(1)
    .get();
  const projectedStatus = resolveProjectedTaskStatus(
    task.status,
    latestRun?.status,
  );
  if (projectedStatus === task.status) {
    return task;
  }
  return {
    ...task,
    status: projectedStatus,
  };
}
