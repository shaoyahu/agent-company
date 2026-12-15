import { GitBranch, Link2, Unlink } from 'lucide-react';
import { useEffect, useReducer, useRef, useState } from 'react';
import {
  api,
  type ExecutionPermission,
  type PermissionDecision,
} from '../../api/client';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { Modal } from '../../components/ui/Modal';
import { useToast } from '../../components/ui/Toast';
import { useConfirm } from '../../components/ui/useConfirm';
import {
  createExecutionSettingsState,
  getRepositoryBindingAction,
  normalizeUnavailableConnectors,
  reduceExecutionSettingsState,
} from './executionModel';
import { PermissionPolicyEditor } from './PermissionPolicyEditor';

interface RepositoryExecutionSettingsProps {
  open: boolean;
  projectId: string;
  onClose: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function RepositoryExecutionSettings({
  open,
  projectId,
  onClose,
}: RepositoryExecutionSettingsProps) {
  const [state, dispatch] = useReducer(
    reduceExecutionSettingsState,
    undefined,
    createExecutionSettingsState,
  );
  const [pathDraft, setPathDraft] = useState({
    projectId: '',
    value: '',
  });
  const [bindingProjectId, setBindingProjectId] = useState<string | null>(null);
  const [unbindingProjectId, setUnbindingProjectId] = useState<string | null>(null);
  const generationRef = useRef(0);
  const permissionRequestRef = useRef(0);
  const latestPermissionRequests = useRef(new Map<string, number>());
  const toast = useToast();
  const { confirm, dialog } = useConfirm();

  useEffect(() => {
    const generation = ++generationRef.current;
    latestPermissionRequests.current.clear();
    setBindingProjectId(null);
    setUnbindingProjectId(null);
    setPathDraft({ projectId, value: '' });
    if (!open) return;

    dispatch({ type: 'loadStarted', projectId, generation });
    void api.repository(projectId).then((result) => {
      if (generationRef.current !== generation) return;
      dispatch({
        type: 'repositoryLoaded',
        projectId,
        generation,
        repository: result.repository,
      });
      setPathDraft({
        projectId,
        value: result.repository?.repositoryRoot ?? '',
      });
    }).catch((error) => {
      if (generationRef.current !== generation) return;
      const description = errorMessage(error);
      dispatch({
        type: 'repositoryFailed',
        projectId,
        generation,
        error: description,
      });
      toast.push({
        title: '加载仓库设置失败',
        description,
        tone: 'danger',
      });
    });
    void api.executionPermissions(projectId).then((value) => {
      if (generationRef.current !== generation) return;
      dispatch({
        type: 'permissionsLoaded',
        projectId,
        generation,
        value,
      });
    }).catch((error) => {
      if (generationRef.current !== generation) return;
      const description = errorMessage(error);
      dispatch({
        type: 'permissionsFailed',
        projectId,
        generation,
        error: description,
      });
      toast.push({
        title: '加载执行权限失败',
        description,
        tone: 'danger',
      });
    });
  }, [open, projectId, toast]);

  const currentState = state.projectId === projectId
    ? state
    : createExecutionSettingsState();
  const repository = currentState.repository.status === 'ready'
    ? currentState.repository.value
    : null;
  const path = pathDraft.projectId === projectId ? pathDraft.value : '';
  const repositoryAction = getRepositoryBindingAction(repository, path);
  const binding = bindingProjectId === projectId;
  const unbinding = unbindingProjectId === projectId;
  const permissionSettings = currentState.permissions.status === 'ready'
    ? currentState.permissions.value
    : null;
  const unavailableConnectors = normalizeUnavailableConnectors(
    permissionSettings?.unavailableConnectors,
  );

  const isCurrentRequest = (generation: number): boolean => (
    generationRef.current === generation
    && state.projectId === projectId
    && state.generation === generation
  );

  const bindRepository = async () => {
    if (repositoryAction.disabled) return;
    if (repositoryAction.requiresConfirmation) {
      const approved = await confirm({
        title: '更换代码仓库',
        message: '更换将更新当前项目的仓库绑定，不会删除仓库文件。确定继续吗？',
        confirmText: '确认更换',
      });
      if (!approved) return;
    }
    const generation = currentState.generation;
    setBindingProjectId(projectId);
    try {
      const result = await api.bindRepository(projectId, { path });
      if (!isCurrentRequest(generation)) return;
      dispatch({
        type: 'repositoryChanged',
        projectId,
        generation,
        repository: result.repository,
      });
      setPathDraft({
        projectId,
        value: result.repository.repositoryRoot,
      });
      toast.push({
        title: repositoryAction.kind === 'refresh'
          ? '仓库状态已刷新'
          : '仓库绑定成功',
        tone: 'ok',
      });
    } catch (error) {
      if (!isCurrentRequest(generation)) return;
      toast.push({
        title: '仓库绑定失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (isCurrentRequest(generation)) setBindingProjectId(null);
    }
  };

  const unbindRepository = async () => {
    if (!repository || repository.lockedByExecutions) return;
    const approved = await confirm({
      title: '解绑代码仓库',
      message: '解绑将移除当前项目与仓库的关联，不会删除仓库文件。确定继续吗？',
      confirmText: '确认解绑',
      danger: true,
    });
    if (!approved) return;
    const generation = currentState.generation;
    setUnbindingProjectId(projectId);
    try {
      await api.unbindRepository(projectId);
      if (!isCurrentRequest(generation)) return;
      dispatch({
        type: 'repositoryChanged',
        projectId,
        generation,
        repository: null,
      });
      setPathDraft({ projectId, value: '' });
      toast.push({ title: '仓库已解绑', tone: 'ok' });
    } catch (error) {
      if (!isCurrentRequest(generation)) return;
      toast.push({
        title: '仓库解绑失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (isCurrentRequest(generation)) setUnbindingProjectId(null);
    }
  };

  const updatePermission = async (
    permission: ExecutionPermission,
    nextDecision: PermissionDecision,
  ) => {
    if (currentState.permissions.status !== 'ready') return;
    const generation = currentState.generation;
    const requestId = ++permissionRequestRef.current;
    latestPermissionRequests.current.set(permission, requestId);
    dispatch({
      type: 'permissionSaveStarted',
      permission,
      requestId,
    });
    try {
      const result = await api.updateExecutionPermissions(projectId, {
        [permission]: nextDecision,
      });
      if (
        !isCurrentRequest(generation)
        || latestPermissionRequests.current.get(permission) !== requestId
      ) {
        return;
      }
      dispatch({
        type: 'permissionSaved',
        permission,
        requestId,
        response: result.permissions,
        submittedDecision: nextDecision,
      });
    } catch (error) {
      if (
        !isCurrentRequest(generation)
        || latestPermissionRequests.current.get(permission) !== requestId
      ) {
        return;
      }
      dispatch({
        type: 'permissionSaveFailed',
        permission,
        requestId,
      });
      toast.push({
        title: '权限保存失败',
        description: errorMessage(error),
        tone: 'danger',
      });
    } finally {
      if (latestPermissionRequests.current.get(permission) === requestId) {
        latestPermissionRequests.current.delete(permission);
      }
    }
  };

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        size="lg"
        title="代码仓库与执行权限"
        breadcrumb={(
          <>
            <span>project</span>
            <span>/</span>
            <span>{projectId}</span>
            <span>/</span>
            <span>执行设置</span>
          </>
        )}
        footer={(
          <>
            <span className="execution-modal-footer-copy">
              配置仅作用于当前项目
            </span>
            <Button type="button" variant="secondary" onClick={onClose}>
              关闭
            </Button>
          </>
        )}
      >
        <div className="execution-settings">
          <section className="execution-repository" aria-labelledby="repository-title">
            <div className="execution-section-heading">
              <div>
                <div className="execution-eyebrow">仓库</div>
                <h3 id="repository-title">代码仓库</h3>
              </div>
              <span>可信本机执行器</span>
            </div>

            <div className="execution-bind-row">
              <Input
                label="Git 仓库绝对路径"
                value={path}
                placeholder="/Users/name/project"
                mono
                disabled={currentState.repository.status === 'loading' || binding || unbinding}
                onChange={event => setPathDraft({
                  projectId,
                  value: event.target.value,
                })}
              />
              <Button
                type="button"
                variant="primary"
                icon={<Link2 size={14} />}
                loading={binding}
                disabled={
                  currentState.repository.status === 'loading'
                  || unbinding
                  || path.trim() === ''
                  || repositoryAction.disabled
                }
                onClick={bindRepository}
              >
                {repositoryAction.kind === 'refresh'
                  ? '刷新仓库'
                  : repository
                    ? '重新绑定'
                    : '绑定仓库'}
              </Button>
            </div>

            {currentState.repository.status === 'error' && (
              <div className="execution-load-error">
                仓库加载失败：{currentState.repository.error}
              </div>
            )}

            {currentState.repository.status === 'ready' && (repository ? (
              <div className="execution-repository-card">
                <dl>
                  <div>
                    <dt>规范路径</dt>
                    <dd>{repository.repositoryRoot}</dd>
                  </div>
                  <div>
                    <dt>当前分支</dt>
                    <dd>
                      <GitBranch size={13} />
                      {repository.branch ?? '游离 HEAD'}
                    </dd>
                  </div>
                  <div>
                    <dt>HEAD</dt>
                    <dd>{repository.head}</dd>
                  </div>
                  <div>
                    <dt>未提交修改</dt>
                    <dd className={repository.dirty ? 'is-dirty' : 'is-clean'}>
                      {repository.dirty ? '存在' : '无'}
                    </dd>
                  </div>
                </dl>
                <div className="execution-repository-warning">
                  未提交修改不会进入 Agent 工作区。Agent 从当前 HEAD 创建独立工作区。
                </div>
                {repository.lockedByExecutions && (
                  <div className="execution-repository-lock">
                    已有运行，绑定已锁定（{repository.executionCount} 次）。
                    可以刷新当前路径状态，但不能解绑或更换仓库。
                  </div>
                )}
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  icon={<Unlink size={13} />}
                  loading={unbinding}
                  disabled={binding || repository.lockedByExecutions}
                  onClick={unbindRepository}
                >
                  解绑仓库
                </Button>
              </div>
            ) : (
              <div className="execution-empty">
                尚未绑定仓库。绑定后 Agent 才能创建隔离工作区。
              </div>
            ))}
          </section>

          {currentState.permissions.status === 'error' && (
            <div className="execution-load-error">
              权限加载失败：{currentState.permissions.error}
            </div>
          )}
          {permissionSettings && !permissionSettings.enabled && (
            <div className="execution-load-error">
              请先绑定代码仓库。绑定前所有执行权限不可编辑，也不会生效。
            </div>
          )}
          {unavailableConnectors.length > 0 && (
            <div className="execution-load-error">
              <strong>以下工具不可用于权限配置：</strong>
              <ul>
                {unavailableConnectors.map((connector, index) => (
                  <li key={`${connector.id}:${index}`}>
                    {connector.name}（ID：{connector.id}）
                  </li>
                ))}
              </ul>
            </div>
          )}
          <PermissionPolicyEditor
            permissions={permissionSettings?.permissions ?? {}}
            availablePermissions={permissionSettings?.availablePermissions ?? []}
            capabilities={permissionSettings?.capabilities ?? {}}
            enabled={permissionSettings?.enabled === true}
            disabled={
              currentState.permissions.status !== 'ready'
              || permissionSettings?.enabled !== true
            }
            pendingPermissions={new Set(currentState.permissionRequestIds.keys())}
            onChange={updatePermission}
          />
        </div>
      </Modal>
      {dialog}
    </>
  );
}
