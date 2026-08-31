import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ArrowLeft,
  Copy,
  FilePlus2,
  Info,
  Loader2,
  Maximize2,
  Redo2,
  Save,
  Trash2,
  Undo2,
  WandSparkles,
} from 'lucide-react';
import { api } from '../../api/client';
import {
  WorkflowCanvas,
} from '../../features/workflows/WorkflowCanvas';
import {
  WorkflowEditorModal,
} from '../../features/workflows/WorkflowEditorModal';
import {
  autoLayoutWorkflow,
} from '../../features/workflows/workflowModel';
import {
  createWorkflowSettingsController,
  type WorkflowOperationResult,
  type WorkflowSettingsController,
} from '../../features/workflows/workflowSettingsController';
import { Button } from '../ui/Button';
import { Input, Textarea } from '../ui/Input';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { useConfirm } from '../ui/useConfirm';

function createController(): WorkflowSettingsController {
  return createWorkflowSettingsController({
    now: Date.now,
    load: async () => {
      const [workflowData, agentData] = await Promise.all([
        api.workflows(),
        api.agents(),
      ]);
      return {
        workflows: workflowData.workflows,
        agents: agentData.active.map(agent => ({
            id: agent.id,
            name: agent.name ?? agent.id,
            role: agent.role,
          })),
      };
    },
    layout: autoLayoutWorkflow,
    save: async input => (await api.upsertWorkflow(input)).workflow,
    delete: async id => {
      await api.deleteWorkflow(id);
    },
  });
}

export function WorkflowSettings() {
  const toast = useToast();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [view, setView] = useState<'list' | 'editor'>('list');
  const [editorOpen, setEditorOpen] = useState(false);
  const [infoEditorOpen, setInfoEditorOpen] = useState(false);
  const controllerRef = useRef<WorkflowSettingsController | null>(null);
  if (!controllerRef.current) controllerRef.current = createController();
  const controller = controllerRef.current;
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const {
    workflows,
    agents,
    draft,
    validationErrors,
    loading,
    saving,
    layouting,
    canUndo,
    canRedo,
  } = state;

  const persistedDraft = useMemo(
    () => workflows.find(workflow => workflow.id === draft.id),
    [draft.id, workflows],
  );

  const showResult = (
    result: WorkflowOperationResult,
    successTone: 'ok' | 'warn' = 'ok',
  ): void => {
    toast.push({
      title: result.title,
      description: result.description,
      tone: result.ok ? successTone : 'danger',
    });
  };

  useEffect(() => {
    void controller.load().then((result) => {
      if (!result.ok) showResult(result);
    });
  }, [controller]);

  const editWorkflow = (id: string): void => {
    const result = controller.selectWorkflow(id);
    if (!result.ok) {
      showResult(result);
      return;
    }
    setView('editor');
  };

  const createWorkflow = (): void => {
    controller.createWorkflow();
    setView('editor');
  };

  const copyWorkflow = (id: string): void => {
    const result = controller.selectWorkflow(id);
    if (!result.ok) {
      showResult(result);
      return;
    }
    controller.copyWorkflow();
    setView('editor');
  };

  const layoutGraph = async (): Promise<void> => {
    showResult(await controller.autoLayout());
  };

  const saveWorkflow = async (): Promise<void> => {
    showResult(await controller.save());
  };

  const deleteWorkflow = async (id: string): Promise<void> => {
    const workflow = workflows.find(candidate => candidate.id === id);
    if (!workflow) {
      showResult({ ok: false, title: '流程不存在', description: id }, 'warn');
      return;
    }
    const accepted = await confirm({
      title: '删除公司流程',
      message: `确定删除“${workflow.name}”吗？`,
      confirmText: '删除',
      danger: true,
    });
    if (!accepted) return;
    const selection = controller.selectWorkflow(id);
    if (!selection.ok) {
      showResult(selection);
      return;
    }
    const result = await controller.deleteCurrent();
    showResult(result);
    if (result.ok) setView('list');
  };

  if (loading) {
    return (
      <div className="workflow-settings" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <Loader2 size={18} className="animate-spin" />
        <span style={{ marginTop: 8, color: 'var(--subtle)', fontSize: 12 }}>加载流程中</span>
      </div>
    );
  }

  if (view === 'list') {
    return (
      <div className="workflow-settings">
        <div className="workflow-list-header">
          <div>
            <div className="workflow-list-header__eyebrow">公司设置</div>
            <h2>公司流程</h2>
            <p>选择一个流程进行编排，内置流程编辑后会自动创建副本。</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="primary"
            icon={<FilePlus2 size={14} />}
            onClick={createWorkflow}
          >
            新建流程
          </Button>
        </div>

        <div className="workflow-settings__list" aria-label="公司流程列表">
          {workflows.length === 0 ? (
            <div className="workflow-settings__empty">
              <strong>暂无流程</strong>
              <span>新建流程后即可开始配置任务编排。</span>
            </div>
          ) : workflows.map(workflow => (
            <article
              className="workflow-list-row"
              key={workflow.id}
            >
              <button
                type="button"
                className="workflow-list-row__open"
                onClick={() => editWorkflow(workflow.id)}
              >
                <div className="workflow-list-row__main">
                  <div className="workflow-list-row__heading">
                    <strong>{workflow.name}</strong>
                    {workflow.builtIn && <span>内置</span>}
                  </div>
                  <p>{workflow.description?.trim() || '暂无说明'}</p>
                </div>
                <div className="workflow-list-row__meta">
                  <span>{workflow.graph.nodes.length} 个节点</span>
                  <code>{workflow.id}</code>
                </div>
              </button>
              <div className="workflow-list-row__actions">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="workflow-list-row__action workflow-list-row__action--copy"
                  aria-label={`复制${workflow.name}`}
                  title="复制流程"
                  icon={<Copy size={14} />}
                  onClick={() => copyWorkflow(workflow.id)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="workflow-list-row__action workflow-list-row__action--delete"
                  aria-label={`删除${workflow.name}`}
                  title="删除流程"
                  icon={<Trash2 size={14} />}
                  onClick={() => void deleteWorkflow(workflow.id)}
                />
              </div>
            </article>
          ))}
        </div>
        {confirmDialog}
      </div>
    );
  }

  return (
    <div className="workflow-settings">
      <div className="workflow-commandbar">
        <div className="workflow-commandbar__identity">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="返回流程列表"
            title="返回流程列表"
            icon={<ArrowLeft size={14} />}
            onClick={() => setView('list')}
          />
          <div className="workflow-commandbar__summary">
            <strong>{draft.name || '新流程'}</strong>
          </div>
        </div>
        <div className="workflow-commandbar__actions">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            icon={<Info size={14} />}
            onClick={() => setInfoEditorOpen(true)}
          >
            流程信息
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="撤回"
            title="撤回"
            icon={<Undo2 size={14} />}
            disabled={!canUndo}
            onClick={controller.undo}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="重做"
            title="重做"
            icon={<Redo2 size={14} />}
            disabled={!canRedo}
            onClick={controller.redo}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="放大编排"
            title="放大编排"
            icon={<Maximize2 size={14} />}
            onClick={() => setEditorOpen(true)}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            icon={<WandSparkles size={13} />}
            loading={layouting}
            onClick={() => void layoutGraph()}
          >
            自动布局
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            icon={<Save size={13} />}
            loading={saving}
            disabled={layouting}
            onClick={() => void saveWorkflow()}
          >
            保存
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger"
            icon={<Trash2 size={13} />}
            disabled={!persistedDraft}
            onClick={() => void deleteWorkflow(draft.id)}
          >
            删除
          </Button>
        </div>
      </div>

      <WorkflowCanvas
        graph={draft.graph}
        agents={agents}
        errors={validationErrors}
        onChange={controller.updateGraph}
        onError={message => toast.push({
          title: '无法连接',
          description: message,
          tone: 'danger',
        })}
      />
      <WorkflowEditorModal
        open={editorOpen}
        name={draft.name}
        graph={draft.graph}
        agents={agents}
        errors={validationErrors}
        canUndo={canUndo}
        canRedo={canRedo}
        saving={saving}
        layouting={layouting}
        onClose={() => setEditorOpen(false)}
        onGraphChange={controller.updateGraph}
        onError={message => toast.push({
          title: '无法连接',
          description: message,
          tone: 'danger',
        })}
        onUndo={controller.undo}
        onRedo={controller.redo}
        onAutoLayout={() => void layoutGraph()}
        onSave={() => void saveWorkflow()}
      />
      <Modal
        open={infoEditorOpen}
        onClose={() => setInfoEditorOpen(false)}
        title="流程信息"
        size="md"
        height="auto"
        footer={(
          <div className="workflow-info-editor__footer">
            <span>修改会立即同步到当前草稿，保存后生效。</span>
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => setInfoEditorOpen(false)}
            >
              完成
            </Button>
          </div>
        )}
      >
        <div className="workflow-info-editor">
          <div className="workflow-info-editor__intro">
            <strong>{draft.name || '新流程'}</strong>
            <span>
              {draft.builtInSource
                ? '内置流程编辑后会自动创建副本'
                : '编辑当前流程的展示名称和说明'}
            </span>
          </div>
          <div className="workflow-info-editor__grid">
            <label className="workflow-info-editor__field">
              <span>流程名称</span>
              <Input
                aria-label="流程名称"
                value={draft.name}
                placeholder="请输入"
                onChange={event => controller.editDraft({
                  name: event.target.value,
                })}
              />
            </label>
            <label className="workflow-info-editor__field">
              <span>流程说明</span>
              <Textarea
                aria-label="流程说明"
                value={draft.description}
                placeholder="请输入"
                rows={4}
                onChange={event => controller.editDraft({
                  description: event.target.value,
                })}
              />
            </label>
          </div>
        </div>
      </Modal>
      {confirmDialog}
    </div>
  );
}
