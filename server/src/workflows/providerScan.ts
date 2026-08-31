import type { AgentConfig } from '../types/company.js';
import type { WorkflowGraph } from './model.js';

export type WorkflowAgentAvailable = (agentId: string) => boolean;

export function findUnavailableWorkflowAgent(
  graph: WorkflowGraph,
  agentAvailable: WorkflowAgentAvailable,
  defaultAgentId = '',
): string | null {
  const required = new Set<string>();
  for (const node of graph.nodes) {
    if (node.type === 'stage') required.add(node.agentId);
    if (node.type === 'loop_end') required.add(node.exitCondition.agentId);
  }
  for (const edge of graph.edges) {
    if (edge.type === 'condition') required.add(edge.condition.agentId);
  }
  for (const agentId of required) {
    const resolvedAgentId = agentId.trim() || defaultAgentId;
    if (!resolvedAgentId) {
      return '流程存在未选择 Agent 的节点，且公司没有启用且 LLM 可用的默认 Agent';
    }
    if (!agentAvailable(resolvedAgentId)) {
      return `流程 Agent “${resolvedAgentId}”不存在、未启用或其 LLM 不可用`;
    }
  }
  return null;
}

export function workflowAgentAvailable(agents: AgentConfig[], llmAvailable: (llmId: string) => boolean): WorkflowAgentAvailable {
  return (agentId) => {
    const agent = agents.find(item => item.id === agentId);
    return Boolean(agent?.enabled && agent.llm && llmAvailable(agent.llm));
  };
}

export function findDefaultWorkflowAgentId(
  agents: AgentConfig[],
  agentAvailable: WorkflowAgentAvailable,
): string {
  return agents.find((agent) => agentAvailable(agent.id))?.id ?? '';
}
