import {
  Ban,
  CheckCircle2,
  History,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type ApprovalRequest,
  type ApprovalRequestRealtime,
  type ExecutionArtifact,
  type ExecutionEvent,
  type ExecutionRun,
  type ExecutionRunRealtime,
} from '../../api/client';
import type { SocketEvent } from '../messages/conversationEvents';
import { Button } from '../../components/ui/Button';
import { Modal } from '../../components/ui/Modal';
import { Tag } from '../../components/ui/Tag';
import { useToast } from '../../components/ui/Toast';
import { useConfirm } from '../../components/ui/useConfirm';
import { ExecutionApprovalDialog } from './ExecutionApprovalDialog';
import {
  advanceProjectGeneration,
  advanceSelectedRunGeneration,
  approvalActionState,
  appendExecutionEvent,
  boundedPayloadText,
  captureExecutionContext,
  captureProjectRequestContext,
  createApprovalPromptState,
  createExecutionReviewGenerationState,
  dismissApprovalPrompt,
  executionActionGate,
  executionConnectionRefresh,
  isExecutionContextCurrent,
  isProjectRequestContextCurrent,
  mergeApproval,
  mergeApprovalsForRun,
  mergeExecutionEventPage,
  mergeExecutionRun,
  mergeExecutionRunList,
  receiveApprovalPrompt,
  reconcileApprovalPrompt,
  resetApprovalPromptForProject,
  upsertProjectExecution,
} from './executionReviewModel';

export const EVENT_PAGE_SIZE = 100;

type ReviewTab = 'overview' | 'files' | 'diff' | 'verification' | 'logs' | 'approvals';
type ReviewApproval = ApprovalRequest | ApprovalRequestRealtime;

interface ExecutionDetail {
  execution: ExecutionRun;
  approvals: ApprovalRequest[];
  artifacts: ExecutionArtifact[];
}

interface ExecutionReviewPanelProps {
  open: boolean;
  projectId: string;
  projectTitle: string;
  agents: Array<{ id: string; name?: string }>;
  lastEvent?: SocketEvent | null;
  connectionGeneration: number;
  onClose: () => void;
}

const TABS: Array<{ id: ReviewTab; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'files', label: '变更文件' },
  { id: 'diff', label: 'Diff' },
  { id: 'verification', label: '验证' },
  { id: 'logs', label: '执行日志' },
  { id: 'approvals', label: '授权' },
];

const STATUS_LABELS = new Map<string, string>([
  ['created', '已创建'],
  ['preparing', '准备中'],
  ['running', '执行中'],
  ['awaiting_approval', '等待授权'],
  ['verifying', '验证中'],
  ['committing', '提交中'],
  ['completed', '已完成'],
  ['failed', '失败'],
  ['cancelled', '已取消'],
  ['security_blocked', '安全阻断'],
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusLabel(status: unknown): string {
  return typeof status === 'string'
    ? STATUS_LABELS.get(status) ?? '未知状态'
    : '未知状态';
}

function formatTime(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toLocaleString('zh-CN')
    : '未记录';
}

function artifactTitle(artifact: ExecutionArtifact): string {
  const labels = new Map<string, string>([
    ['git_diff', 'Git Diff'],
    ['changed_files', '变更文件'],
    ['test_report', '测试报告'],
    ['execution_log', '执行日志'],
    ['git_commit', 'Git 提交'],
  ]);
  return labels.get(artifact.type) ?? artifact.type;
}

function eventText(event: ExecutionEvent): string {
  const chunk = event.payload.chunk;
  if (typeof chunk === 'string') return boundedPayloadText(chunk);
  return boundedPayloadText(event.payload);
}

export function ExecutionReviewPanel({
  open,
  projectId,
  projectTitle,
  agents,
  lastEvent,
  connectionGeneration,
  onClose,
}: ExecutionReviewPanelProps) {
  const [runs, setRuns] = useState<ExecutionRunRealtime[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ExecutionDetail | null>(null);
  const [events, setEvents] = useState<ExecutionEvent[]>([]);
  const [tab, setTab] = useState<ReviewTab>('overview');
  const [loading, setLoading] = useState(false);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [hasMoreEvents, setHasMoreEvents] = useState(false);
  const [eventCursor, setEventCursor] = useState(0);
  const [action, setAction] = useState<string | null>(null);
  const [approvalPrompt, setApprovalPrompt] = useState(
    () => createApprovalPromptState<ReviewApproval>(projectId),
  );
  const [approvalBusy, setApprovalBusy] = useState(false);
  const generationStateRef = useRef(createExecutionReviewGenerationState());
  const runsRef = useRef<ExecutionRunRealtime[]>([]);
  const projectIdRef = useRef(projectId);
  const selectedRunRef = useRef<string | null>(null);
  const selectedGenerationRunRef = useRef<string | null>(null);
  const approvalByIdRef = useRef(new Map<string, ReviewApproval>());
  const eventCursorRef = useRef(0);
  const connectionGenerationRef = useRef(connectionGeneration);
  const toast = useToast();
  const { confirm, dialog, cancel: cancelConfirm } = useConfirm();
  const activeApproval = approvalPrompt.activeApproval;

  projectIdRef.current = projectId;
  selectedRunRef.current = selectedRunId;
  eventCursorRef.current = eventCursor;

  const loadRuns = useCallback(async () => {
    const requestedProjectId = projectId;
    const context = captureProjectRequestContext(
      generationStateRef.current,
      requestedProjectId,
    );
    setLoading(true);
    try {
      const response = await api.executions(requestedProjectId);
      if (!isProjectRequestContextCurrent(
        context,
        generationStateRef.current,
        projectIdRef.current,
      )) {
        return;
      }
      setRuns(current => {
        const merged = mergeExecutionRunList(
          current,
          response.executions,
          requestedProjectId,
        );
        runsRef.current = merged;
        return merged;
      });
      setSelectedRunId(current => (
        current ?? response.executions[0]?.id ?? null
      ));
    } catch (error) {
      if (!isProjectRequestContextCurrent(
        context,
        generationStateRef.current,
        projectIdRef.current,
      )) {
        return;
      }
      toast.push({
        title: '加载运行列表失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (isProjectRequestContextCurrent(
        context,
        generationStateRef.current,
        projectIdRef.current,
      )) {
        setLoading(false);
      }
    }
  }, [projectId, toast]);

  const loadEvents = useCallback(async (
    runId: string,
    afterSequence: number,
  ) => {
    const requestedProjectId = projectId;
    const context = captureExecutionContext(
      generationStateRef.current.projectGeneration,
      generationStateRef.current.selectedRunGeneration,
      requestedProjectId,
      runId,
    );
    setLoadingEvents(true);
    try {
      const response = await api.executionEvents(runId, {
        afterSequence,
        limit: EVENT_PAGE_SIZE,
      });
      if (!isExecutionContextCurrent(
        context,
        generationStateRef.current.projectGeneration,
        generationStateRef.current.selectedRunGeneration,
        projectIdRef.current,
        selectedRunRef.current,
      )) {
        return;
      }
      const page = mergeExecutionEventPage(
        [],
        response.events,
        afterSequence,
        EVENT_PAGE_SIZE,
      );
      setEvents(current => mergeExecutionEventPage(
        current,
        page.events,
        afterSequence,
        EVENT_PAGE_SIZE,
      ).events);
      eventCursorRef.current = page.cursor;
      setEventCursor(page.cursor);
      setHasMoreEvents(page.hasMore);
    } catch (error) {
      if (!isExecutionContextCurrent(
        context,
        generationStateRef.current.projectGeneration,
        generationStateRef.current.selectedRunGeneration,
        projectIdRef.current,
        selectedRunRef.current,
      )) {
        return;
      }
      toast.push({
        title: '加载执行事件失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (isExecutionContextCurrent(
        context,
        generationStateRef.current.projectGeneration,
        generationStateRef.current.selectedRunGeneration,
        projectIdRef.current,
        selectedRunRef.current,
      )) {
        setLoadingEvents(false);
      }
    }
  }, [projectId, toast]);

  const loadDetail = useCallback(async (
    runId: string,
    resetEvents = true,
    afterSequence = 0,
  ) => {
    const requestedProjectId = projectId;
    const context = captureExecutionContext(
      generationStateRef.current.projectGeneration,
      generationStateRef.current.selectedRunGeneration,
      requestedProjectId,
      runId,
    );
    setDetail(null);
    if (resetEvents) {
      setEvents([]);
      eventCursorRef.current = 0;
      setEventCursor(0);
      setHasMoreEvents(false);
    }
    try {
      const next = await api.execution(runId);
      if (
        !isExecutionContextCurrent(
          context,
          generationStateRef.current.projectGeneration,
          generationStateRef.current.selectedRunGeneration,
          projectIdRef.current,
          selectedRunRef.current,
        )
        || next.execution.projectId !== requestedProjectId
      ) {
        return;
      }
      const mergedExecution = mergeExecutionRun(
        runsRef.current.find(item => item.id === runId),
        next.execution,
      );
      setRuns(current => {
        const merged = upsertProjectExecution(
          current,
          mergedExecution,
          requestedProjectId,
        );
        runsRef.current = merged;
        return merged;
      });
      const mergedApprovals = mergeApprovalsForRun(
        [...approvalByIdRef.current.values()],
        next.approvals,
        runId,
      );
      approvalByIdRef.current = new Map(
        mergedApprovals.map(item => [item.id, item]),
      );
      setDetail(current => (
        current?.execution.id === runId
          ? {
              execution: mergeExecutionRun(
                current.execution,
                mergedExecution,
              ),
              approvals: mergeApprovalsForRun(
                current.approvals,
                mergedApprovals,
                runId,
              ),
              artifacts: next.artifacts,
            }
          : {
              ...next,
              execution: mergedExecution,
              approvals: mergedApprovals,
            }
      ));
      setApprovalPrompt(current => reconcileApprovalPrompt(
        current,
        mergedApprovals,
        runId,
        Date.now(),
      ));
      await loadEvents(runId, afterSequence);
    } catch (error) {
      if (!isExecutionContextCurrent(
        context,
        generationStateRef.current.projectGeneration,
        generationStateRef.current.selectedRunGeneration,
        projectIdRef.current,
        selectedRunRef.current,
      )) {
        return;
      }
      toast.push({
        title: '加载运行详情失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    }
  }, [loadEvents, projectId, toast]);

  useEffect(() => {
    generationStateRef.current = advanceProjectGeneration(
      generationStateRef.current,
    );
    runsRef.current = [];
    setRuns([]);
    setSelectedRunId(null);
    selectedGenerationRunRef.current = null;
    approvalByIdRef.current.clear();
    setDetail(null);
    setEvents([]);
    setAction(null);
    setApprovalBusy(false);
    setTab('overview');
    setApprovalPrompt(current => {
      const reset = resetApprovalPromptForProject(current, projectId);
      return open ? reset : dismissApprovalPrompt(reset);
    });
    cancelConfirm();
    if (open) void loadRuns();
  }, [cancelConfirm, loadRuns, open, projectId]);

  useEffect(() => {
    if (selectedGenerationRunRef.current !== selectedRunId) {
      selectedGenerationRunRef.current = selectedRunId;
      generationStateRef.current = advanceSelectedRunGeneration(
        generationStateRef.current,
      );
      setAction(null);
      setApprovalBusy(false);
      cancelConfirm();
      setApprovalPrompt(current => (
        current.activeApproval?.executionRunId === selectedRunId
          ? current
          : { ...current, activeApproval: null }
      ));
    }
    if (!open || !selectedRunId) return;
    setTab('overview');
    void loadDetail(selectedRunId);
  }, [cancelConfirm, loadDetail, open, selectedRunId]);

  useEffect(() => {
    const previousGeneration = connectionGenerationRef.current;
    connectionGenerationRef.current = connectionGeneration;
    const refresh = executionConnectionRefresh(
      previousGeneration,
      connectionGeneration,
      selectedRunRef.current,
      eventCursorRef.current,
    );
    if (!open || !refresh.shouldReloadRuns) return;
    generationStateRef.current = advanceProjectGeneration(
      generationStateRef.current,
    );
    generationStateRef.current = advanceSelectedRunGeneration(
      generationStateRef.current,
    );
    void loadRuns();
    if (
      refresh.detailRunId !== null
      && refresh.eventAfterSequence !== null
    ) {
      void loadDetail(
        refresh.detailRunId,
        false,
        refresh.eventAfterSequence,
      );
    }
  }, [connectionGeneration, loadDetail, loadRuns, open]);

  useEffect(() => {
    if (!lastEvent) return;
    if (
      lastEvent.type === 'execution_updated'
      && lastEvent.run.projectId === projectId
    ) {
      const mergedRun = mergeExecutionRun(
        runsRef.current.find(item => item.id === lastEvent.run.id),
        lastEvent.run,
      );
      setRuns(current => {
        const merged = upsertProjectExecution(current, mergedRun, projectId);
        runsRef.current = merged;
        return merged;
      });
      setDetail(current => (
        current?.execution.id === mergedRun.id
          ? {
              ...current,
              execution: mergeExecutionRun(
                current.execution,
                mergedRun,
              ),
            }
          : current
      ));
      if (mergedRun.status !== 'awaiting_approval') {
        setApprovalPrompt(current => (
          current.activeApproval?.executionRunId === mergedRun.id
            ? dismissApprovalPrompt(current)
            : current
        ));
      }
      return;
    }
    if (
      lastEvent.type === 'execution_event'
      && lastEvent.projectId === projectId
    ) {
      setEvents(current => appendExecutionEvent(
        current,
        lastEvent.event,
        lastEvent.projectId,
        selectedRunRef.current ?? '',
        projectId,
      ));
      return;
    }
    if (
      lastEvent.type === 'approval_requested'
      && lastEvent.projectId === projectId
      && lastEvent.approval.executionRunId === selectedRunRef.current
    ) {
      const mergedApproval = mergeApproval(
        approvalByIdRef.current.get(lastEvent.approval.id),
        lastEvent.approval,
      );
      approvalByIdRef.current.set(mergedApproval.id, mergedApproval);
      setDetail(current => (
        current?.execution.id === mergedApproval.executionRunId
          ? {
              ...current,
              approvals: mergeApprovalsForRun(
                current.approvals,
                [mergedApproval],
                current.execution.id,
              ),
            }
          : current
      ));
      setApprovalPrompt(current => receiveApprovalPrompt(
        current,
        mergedApproval,
        selectedRunRef.current ?? '',
        Date.now(),
      ));
    }
  }, [lastEvent, projectId]);

  const selectedRun = useMemo(
    () => detail?.execution
      ?? runs.find(run => run.id === selectedRunId)
      ?? null,
    [detail, runs, selectedRunId],
  );
  const gate = executionActionGate(selectedRun);
  const agentName = agents.find(agent => agent.id === selectedRun?.agentId)?.name
    ?? selectedRun?.agentId
    ?? '未知 Agent';

  const applyRun = useCallback((run: ExecutionRun) => {
    setRuns(current => {
      const merged = upsertProjectExecution(current, run, projectId);
      runsRef.current = merged;
      return merged;
    });
    setDetail(current => (
      current?.execution.id === run.id
        ? {
            ...current,
            execution: mergeExecutionRun(current.execution, run),
          }
        : current
    ));
  }, [projectId]);

  const requestIsCurrent = useCallback((
    context: ReturnType<typeof captureExecutionContext>,
  ) => isExecutionContextCurrent(
    context,
    generationStateRef.current.projectGeneration,
    generationStateRef.current.selectedRunGeneration,
    projectIdRef.current,
    selectedRunRef.current,
  ), []);

  const review = async (decision: 'accept' | 'rework') => {
    if (!selectedRun || action) return;
    const context = captureExecutionContext(
      generationStateRef.current.projectGeneration,
      generationStateRef.current.selectedRunGeneration,
      projectId,
      selectedRun.id,
    );
    setAction(decision);
    try {
      const response = await api.reviewExecution(selectedRun.id, decision);
      if (!requestIsCurrent(context)) return;
      applyRun(response.execution);
      toast.push({
        title: decision === 'accept' ? '已接受，未自动合并' : '已标记继续返工',
        description: decision === 'accept'
          ? '结果仅完成审查确认，受管分支不会自动合并。'
          : '当前工作区与产物会保留，供后续返工使用。',
        tone: 'ok',
      });
    } catch (error) {
      if (!requestIsCurrent(context)) return;
      toast.push({
        title: decision === 'accept' ? '接受结果失败' : '返工操作失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (requestIsCurrent(context)) setAction(null);
    }
  };

  const cancelRun = async () => {
    if (!selectedRun || !gate.canCancel || action) return;
    const context = captureExecutionContext(
      generationStateRef.current.projectGeneration,
      generationStateRef.current.selectedRunGeneration,
      projectId,
      selectedRun.id,
    );
    const approved = await confirm({
      title: '取消运行',
      message: '将终止当前执行并保留工作区用于审查。确认取消吗？',
      confirmText: '取消运行',
      danger: true,
    });
    if (!approved || !requestIsCurrent(context)) return;
    setAction('cancel');
    try {
      const response = await api.cancelExecution(context.runId);
      if (!requestIsCurrent(context)) return;
      applyRun(response.execution);
      toast.push({ title: '运行已取消', tone: 'ok' });
    } catch (error) {
      if (!requestIsCurrent(context)) return;
      toast.push({
        title: '取消运行失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (requestIsCurrent(context)) setAction(null);
    }
  };

  const discardRun = async () => {
    if (!selectedRun || !gate.canDiscard || action) return;
    const context = captureExecutionContext(
      generationStateRef.current.projectGeneration,
      generationStateRef.current.selectedRunGeneration,
      projectId,
      selectedRun.id,
    );
    const approved = await confirm({
      title: '废弃运行',
      message: '将删除该运行的受管工作区，但保留审计记录。确认废弃吗？',
      confirmText: '废弃运行',
      danger: true,
    });
    if (!approved || !requestIsCurrent(context)) return;
    setAction('discard');
    try {
      const response = await api.discardExecution(context.runId);
      if (!requestIsCurrent(context)) return;
      applyRun(response.execution);
      toast.push({ title: '运行已废弃', tone: 'ok' });
    } catch (error) {
      if (!requestIsCurrent(context)) return;
      toast.push({
        title: '废弃运行失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (requestIsCurrent(context)) setAction(null);
    }
  };

  const resolveApproval = async (decision: 'allow' | 'deny') => {
    if (
      !activeApproval
      || approvalBusy
      || !approvalActionState(activeApproval, Date.now()).canResolve
    ) {
      return;
    }
    const context = captureExecutionContext(
      generationStateRef.current.projectGeneration,
      generationStateRef.current.selectedRunGeneration,
      projectId,
      activeApproval.executionRunId,
    );
    if (!requestIsCurrent(context)) return;
    const approvalId = activeApproval.id;
    setApprovalBusy(true);
    try {
      const response = await api.resolveApproval(
        context.runId,
        approvalId,
        decision,
      );
      if (!requestIsCurrent(context)) return;
      if (
        response.approval.executionRunId !== context.runId
        || response.approval.id !== approvalId
      ) {
        throw new Error('授权响应与当前运行不匹配');
      }
      const mergedApproval = mergeApproval(
        approvalByIdRef.current.get(response.approval.id),
        response.approval,
      );
      approvalByIdRef.current.set(mergedApproval.id, mergedApproval);
      setApprovalPrompt(current => receiveApprovalPrompt(
        current,
        mergedApproval,
        context.runId,
        Date.now(),
      ));
      setDetail(current => current
        && current.execution.id === context.runId
        ? {
            ...current,
            approvals: mergeApprovalsForRun(
              current.approvals,
              [mergedApproval],
              context.runId,
            ),
          }
        : current);
      toast.push({
        title: decision === 'allow' ? '已允许本次操作' : '已拒绝本次操作',
        tone: decision === 'allow' ? 'ok' : 'warn',
      });
      if (selectedRunRef.current === context.runId) {
        await loadDetail(context.runId, false, eventCursorRef.current);
      }
    } catch (error) {
      if (!requestIsCurrent(context)) return;
      toast.push({
        title: '处理授权失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (requestIsCurrent(context)) setApprovalBusy(false);
    }
  };

  const artifacts = detail?.artifacts ?? [];
  const approvals = detail?.approvals ?? [];
  const changedFiles = artifacts.filter(item => item.type === 'changed_files');
  const diffs = artifacts.filter(item => item.type === 'git_diff');
  const verificationEvents = events.filter(item => item.type === 'verification');
  const testReports = artifacts.filter(item => item.type === 'test_report');
  const logEvents = events.filter(item => (
    item.type === 'log'
    || item.type === 'command'
    || item.type === 'status'
    || item.type === 'security'
  ));

  const artifactCards = (items: ExecutionArtifact[]) => (
    items.length === 0
      ? <div className="execution-review-empty">暂无对应产物</div>
      : items.map(artifact => (
          <article className="execution-artifact-card" key={artifact.id}>
            <header>
              <strong>{artifactTitle(artifact)}</strong>
              <Tag tone="neutral" size="xs" mono>{artifact.id}</Tag>
            </header>
            <div className="execution-artifact-path">{artifact.fileName}</div>
            <pre className="execution-code-block">
              {boundedPayloadText(
                artifact.metadata.contentPreview ?? artifact.metadata,
              )}
            </pre>
            {artifact.metadata.contentTruncated === true && (
              <div className="execution-artifact-truncated">
                内容预览已截断，共 {typeof artifact.metadata.contentBytes === 'number'
                  ? artifact.metadata.contentBytes
                  : '未知'} 字节
              </div>
            )}
          </article>
        ))
  );

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        size="full"
        title="运行审查"
        breadcrumb={(
          <>
            <span>项目</span>
            <span>/</span>
            <span>{projectTitle}</span>
            <span>/</span>
            <span>运行</span>
          </>
        )}
        footer={(
          <>
            <span className="execution-modal-footer-copy">
              事件按页读取，每页最多 {EVENT_PAGE_SIZE} 条
            </span>
            <Button type="button" variant="secondary" onClick={onClose}>
              关闭
            </Button>
          </>
        )}
      >
        <div className="execution-review">
          <aside className="execution-run-list" aria-label="项目运行列表">
            <div className="execution-run-list__header">
              <div>
                <span>项目运行</span>
                <strong>{runs.length}</strong>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                title="刷新运行列表"
                icon={<RefreshCw size={13} />}
                loading={loading}
                onClick={() => void loadRuns()}
              />
            </div>
            {runs.length === 0 && !loading ? (
              <div className="execution-review-empty">当前项目暂无运行</div>
            ) : runs.map(run => (
              <button
                type="button"
                key={run.id}
                className={`execution-run-item${selectedRunId === run.id ? ' is-active' : ''}`}
                onClick={() => setSelectedRunId(run.id)}
              >
                <span>
                  <strong>{statusLabel(run.status)}</strong>
                  <small>{run.workflowNodeId ?? '未关联节点'}</small>
                </span>
                <code>{run.id}</code>
                <time>{formatTime(run.updatedAt)}</time>
              </button>
            ))}
          </aside>

          <section className="execution-review-detail">
            {!selectedRun ? (
              <div className="execution-review-empty">请选择一条运行查看详情</div>
            ) : (
              <>
                <header className="execution-review-header">
                  <div>
                    <span>RUN · {selectedRun.id}</span>
                    <h3>{statusLabel(selectedRun.status)}</h3>
                    <p>{agentName} · {selectedRun.executorId}</p>
                  </div>
                  <div className="execution-review-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      title="接受本次运行结果，不自动合并"
                      icon={<CheckCircle2 size={13} />}
                      loading={action === 'accept'}
                      disabled={!gate.canAccept}
                      onClick={() => void review('accept')}
                    >
                      接受结果
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      title="标记结果需要继续返工"
                      icon={<RotateCcw size={13} />}
                      loading={action === 'rework'}
                      disabled={!gate.canRework}
                      onClick={() => void review('rework')}
                    >
                      继续返工
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      title="取消进行中的运行"
                      icon={<Ban size={13} />}
                      loading={action === 'cancel'}
                      disabled={!gate.canCancel}
                      onClick={() => void cancelRun()}
                    >
                      取消运行
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      title="废弃终态且未接受的运行"
                      icon={<Trash2 size={13} />}
                      loading={action === 'discard'}
                      disabled={!gate.canDiscard}
                      onClick={() => void discardRun()}
                    >
                      废弃运行
                    </Button>
                  </div>
                </header>

                <nav
                  className="execution-review-tabs"
                  aria-label="运行详情"
                  role="tablist"
                >
                  {TABS.map(item => (
                    <button
                      type="button"
                      key={item.id}
                      id={`execution-tab-${item.id}`}
                      role="tab"
                      aria-selected={tab === item.id}
                      aria-controls={`execution-panel-${item.id}`}
                      className={tab === item.id ? 'is-active' : ''}
                      onClick={() => setTab(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </nav>

                <div
                  className="execution-review-tab"
                  id={`execution-panel-${tab}`}
                  role="tabpanel"
                  aria-labelledby={`execution-tab-${tab}`}
                >
                  {tab === 'overview' && (
                    <dl className="execution-detail-grid">
                      <div><dt>项目</dt><dd>{projectTitle}</dd></div>
                      <div><dt>节点</dt><dd>{selectedRun.workflowNodeId ?? '未关联节点'}</dd></div>
                      <div><dt>Agent</dt><dd>{agentName}</dd></div>
                      <div><dt>Executor</dt><dd>{selectedRun.executorId}</dd></div>
                      <div><dt>受管分支</dt><dd>{selectedRun.managedBranch}</dd></div>
                      <div><dt>基准提交</dt><dd>{selectedRun.baseCommit}</dd></div>
                      <div><dt>开始时间</dt><dd>{formatTime(selectedRun.startedAt)}</dd></div>
                      <div><dt>完成时间</dt><dd>{formatTime(selectedRun.completedAt)}</dd></div>
                      <div><dt>审查状态</dt><dd>{selectedRun.reviewStatus}</dd></div>
                      <div><dt>清理状态</dt><dd>{selectedRun.cleanupStatus}</dd></div>
                    </dl>
                  )}
                  {tab === 'files' && artifactCards(changedFiles)}
                  {tab === 'diff' && artifactCards(diffs)}
                  {tab === 'verification' && (
                    <>
                      {artifactCards(testReports)}
                      {verificationEvents.map(item => (
                        <pre className="execution-code-block" key={item.id}>
                          {eventText(item)}
                        </pre>
                      ))}
                    </>
                  )}
                  {tab === 'logs' && (
                    <>
                      {logEvents.length === 0 && (
                        <div className="execution-review-empty">暂无执行日志</div>
                      )}
                      {logEvents.map(item => (
                        <article className="execution-log-entry" key={item.id}>
                          <header>
                            <span>#{item.sequence}</span>
                            <strong>{item.type}</strong>
                            {item.truncated && <Tag tone="warn" size="xs">已截断</Tag>}
                          </header>
                          <pre className="execution-code-block">{eventText(item)}</pre>
                        </article>
                      ))}
                    </>
                  )}
                  {tab === 'approvals' && (
                    approvals.length === 0
                      ? <div className="execution-review-empty">暂无待处理授权</div>
                      : approvals.map(approval => (
                          <article className="execution-approval-row" key={approval.id}>
                            <div>
                              <strong>{approval.permission}</strong>
                              <span>过期时间：{formatTime(approval.expiresAt)}</span>
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              title="查看并处理授权"
                              icon={<History size={13} />}
                              onClick={() => setApprovalPrompt(current => ({
                                ...current,
                                activeApproval: approval,
                              }))}
                            >
                              处理授权
                            </Button>
                          </article>
                        ))
                  )}
                  {(tab === 'logs' || tab === 'verification') && hasMoreEvents && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      loading={loadingEvents}
                      onClick={() => selectedRunId && void loadEvents(
                        selectedRunId,
                            eventCursor,
                      )}
                    >
                      加载更多事件
                    </Button>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </Modal>
      <ExecutionApprovalDialog
        open={activeApproval !== null}
        projectTitle={projectTitle}
        run={selectedRun}
        approval={activeApproval}
        busy={approvalBusy}
        onClose={() => setApprovalPrompt(dismissApprovalPrompt)}
        onResolve={decision => void resolveApproval(decision)}
      />
      {dialog}
    </>
  );
}
