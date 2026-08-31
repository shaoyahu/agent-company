import type { AgentConfig, Task } from '../types/company.js';

export interface SchedulerInput {
  tasks: Task[];
  agents: AgentConfig[];
  managerAgentId: string;
}

function countRunningByAssignee(tasks: Task[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (task.status !== 'running') continue;
    counts.set(task.assignee, (counts.get(task.assignee) ?? 0) + 1);
  }
  return counts;
}

function hasCompletedDependencies(
  task: Task,
  tasksById: Map<string, Task>,
): boolean {
  if (!Array.isArray(task.dependsOn)) return false;
  for (let index = 0; index < task.dependsOn.length; index += 1) {
    if (!Object.hasOwn(task.dependsOn, index)) return false;
    const dependencyId = task.dependsOn[index];
    if (
      typeof dependencyId !== 'string'
      || dependencyId.trim().length === 0
      || tasksById.get(dependencyId)?.status !== 'done'
    ) return false;
  }
  return true;
}

export function selectRunnableManagerTasks(input: SchedulerInput): Task[] {
  const tasksById = new Map(input.tasks.map(task => [task.id, task]));
  const runningByAgent = countRunningByAssignee(input.tasks);
  const selectedByAgent = new Map<string, number>();

  return input.tasks
    .filter(task => task.status === 'pending')
    .sort((left, right) =>
      left.createdAt - right.createdAt || left.id.localeCompare(right.id)
    )
    .filter(task => {
      if (task.assignee === input.managerAgentId) return false;
      if (!hasCompletedDependencies(task, tasksById)) return false;

      const agent = input.agents.find(candidate => candidate.id === task.assignee);
      if (!agent || agent.enabled === false) return false;

      const capacity = Math.max(1, agent.maxConcurrent ?? 1);
      const used = (runningByAgent.get(agent.id) ?? 0)
        + (selectedByAgent.get(agent.id) ?? 0);
      if (used >= capacity) return false;

      selectedByAgent.set(
        agent.id,
        (selectedByAgent.get(agent.id) ?? 0) + 1,
      );
      return true;
    });
}
