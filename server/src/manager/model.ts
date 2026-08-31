export type ManagerRuntimeStatus =
  | 'idle'
  | 'deciding'
  | 'executing'
  | 'waiting_user'
  | 'completed'
  | 'error';

export interface ManagerRuntimeState {
  status: ManagerRuntimeStatus;
  revision: number;
  lastDecisionAt?: number;
  lastError?: string;
  pendingUserInput: boolean;
}

export type ManagerAction =
  | {
      type: 'dispatch';
      clientTaskId: string;
      title: string;
      assignee: string;
      prompt: string;
      dependsOn: string[];
    }
  | { type: 'report'; content: string }
  | { type: 'ask_user'; content: string }
  | { type: 'wait' }
  | { type: 'complete'; content: string };

export interface ManagerDecision {
  summary: string;
  actions: ManagerAction[];
}
