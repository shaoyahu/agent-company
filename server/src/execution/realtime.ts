import type {
  ApprovalRequest,
  ExecutionEvent,
  ExecutionRun,
  ExecutionRunRepo,
} from '../store/execution.js';
import {
  toPublicApproval,
  toPublicExecutionEvent,
  toPublicExecutionRun,
  type PublicApproval,
  type PublicExecutionEvent,
  type PublicExecutionRun,
} from './executionDtos.js';

export type ExecutionRealtimeEvent =
  | { type: 'execution_updated'; run: PublicExecutionRun }
  | {
      type: 'execution_event';
      projectId: string;
      runId: string;
        event: PublicExecutionEvent;
    }
  | {
      type: 'approval_requested';
      projectId: string;
        approval: PublicApproval;
    };

type Listener = (event: ExecutionRealtimeEvent) => void;

export class ExecutionRealtime {
  private readonly runs: Pick<ExecutionRunRepo, 'get'>;
  private readonly listeners = new Set<Listener>();

  constructor(options: { runs: Pick<ExecutionRunRepo, 'get'> }) {
    this.runs = options.runs;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  executionUpdated(run: ExecutionRun): void {
    this.publish({
      type: 'execution_updated',
      run: toPublicExecutionRun(run),
    });
  }

  executionEvent(event: ExecutionEvent): void {
    const run = this.runs.get(event.executionRunId);
    if (!run) return;
    this.publish({
      type: 'execution_event',
      projectId: run.projectId,
      runId: run.id,
      event: toPublicExecutionEvent(event),
    });
  }

  approvalRequested(approval: ApprovalRequest): void {
    const run = this.runs.get(approval.executionRunId);
    if (!run) return;
    this.publish({
      type: 'approval_requested',
      projectId: run.projectId,
      approval: toPublicApproval(approval, run),
    });
  }

  private publish(event: ExecutionRealtimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 实时通知不能回滚已经持久化的执行状态。
      }
    }
  }
}
