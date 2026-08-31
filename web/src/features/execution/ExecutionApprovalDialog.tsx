import { ShieldCheck, ShieldX } from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  ApprovalRequest,
  ApprovalRequestRealtime,
  EnforcementLevel,
  ExecutionRunRealtime,
} from '../../api/client';
import { Button } from '../../components/ui/Button';
import { Modal } from '../../components/ui/Modal';
import {
  approvalActionState,
  boundedPayloadText,
} from './executionReviewModel';
import { getPermissionMeta } from './executionModel';

type ReviewApproval = ApprovalRequest | ApprovalRequestRealtime;

interface ExecutionApprovalDialogProps {
  open: boolean;
  projectTitle: string;
  run: ExecutionRunRealtime | null;
  approval: ReviewApproval | null;
  busy: boolean;
  onClose: () => void;
  onResolve: (decision: 'allow' | 'deny') => void;
}

const ENFORCEMENT_COPY: Record<EnforcementLevel, {
  label: string;
  detail: string;
}> = {
  enforced: {
    label: '已安全隔离',
    detail: 'Agent Company 会在操作边界强制执行限制。',
  },
  delegated: {
    label: '委托执行器限制',
    detail: '限制由受信任的执行器负责执行。',
  },
  audited: {
    label: '仅事后审计',
    detail: '系统会记录操作，但不能替代系统级隔离。',
  },
};

function approvalEnforcement(approval: ReviewApproval): EnforcementLevel {
  return approval.enforcement;
}

export function ExecutionApprovalDialog({
  open,
  projectTitle,
  run,
  approval,
  busy,
  onClose,
  onResolve,
}: ExecutionApprovalDialogProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open || !approval) return;
    setNow(Date.now());
    const remaining = approval.expiresAt - Date.now();
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, remaining) + 1,
    );
    return () => window.clearTimeout(timer);
  }, [approval, open]);

  if (!approval) return null;
  const actionState = approvalActionState(approval, now);
  const permission = getPermissionMeta(approval.permission);
  const enforcement = ENFORCEMENT_COPY[approvalEnforcement(approval)]
    ?? ENFORCEMENT_COPY.audited;
  const scope = `${approval.scope.type} · ${approval.scope.id}`;
  const workflowNodeId = approval.workflowNodeId ?? run?.workflowNodeId;
  const agentId = approval.agentId ?? run?.agentId;
  const executorId = approval.executorId ?? run?.executorId;

  return (
    <Modal
      open={open}
      onClose={busy ? () => undefined : onClose}
      size="sm"
      height="auto"
      title="执行授权"
      breadcrumb={(
        <>
          <span>项目</span>
          <span>/</span>
          <span>{projectTitle}</span>
          <span>/</span>
          <span>一次性授权</span>
        </>
      )}
      footer={(
        <div className="execution-approval-actions">
          <Button
            type="button"
            variant="danger"
            icon={<ShieldX size={14} />}
            title="拒绝本次操作"
            loading={busy}
              disabled={busy || !actionState.canResolve}
            onClick={() => onResolve('deny')}
          >
            拒绝
          </Button>
          <Button
            type="button"
            variant="primary"
            icon={<ShieldCheck size={14} />}
            title="仅允许本次操作"
            loading={busy}
              disabled={busy || !actionState.canResolve}
            onClick={() => onResolve('allow')}
          >
            允许一次
          </Button>
        </div>
      )}
    >
      <div className="execution-approval-dialog">
        <div className="execution-approval-warning">
            <strong>
              {actionState.message ?? '本次操作需要你的确认'}
            </strong>
            <span>
              {actionState.canResolve
                ? '决定只对当前请求生效，不会修改后续权限策略。'
                : '此请求已失效，不能再执行允许或拒绝操作。'}
            </span>
        </div>
        <dl className="execution-detail-grid">
          <div><dt>项目</dt><dd>{projectTitle}</dd></div>
          <div><dt>节点</dt><dd>{workflowNodeId ?? '未关联节点'}</dd></div>
          <div><dt>Agent</dt><dd>{agentId ?? '未知 Agent'}</dd></div>
          <div><dt>Executor</dt><dd>{executorId ?? '未知 Executor'}</dd></div>
          <div><dt>权限</dt><dd>{permission.label}</dd></div>
          <div><dt>作用范围</dt><dd>{scope}</dd></div>
          <div>
            <dt>执行强度</dt>
            <dd>
              <strong>{enforcement.label}</strong>
              <span>{enforcement.detail}</span>
            </dd>
          </div>
          <div>
            <dt>过期时间</dt>
            <dd>{new Date(approval.expiresAt).toLocaleString('zh-CN')}</dd>
          </div>
        </dl>
        <section>
          <h4>结构化操作摘要</h4>
          <pre className="execution-code-block">
            {boundedPayloadText(approval.operation)}
          </pre>
        </section>
      </div>
    </Modal>
  );
}
