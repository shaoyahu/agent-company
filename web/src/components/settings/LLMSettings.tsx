import { useEffect, useState } from 'react';
import { Plus, Play, Pencil, Trash2, Circle, Info } from 'lucide-react';
import { api } from '../../api/client';
import { useWebSocket } from '../../hooks/useWebSocket';
import { Tag } from '../ui/Tag';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { SectionHeader } from '../ui/SectionHeader';
import { useToast } from '../ui/Toast';
import { useConfirm } from '../ui/useConfirm';

/**
 * 球球 review 2026-08-15:DBProvider 和 ActiveProvider 合并成一个
 *  - 之前两段 list(ACTIVE / WEB)是历史包袱,active = registry 合并后生效的
 *  - db = 球球 Web 上配的原始数据(带 apiKey)
 *  - 球球视角看,active 跟 db 是同一组,合并成一段
 *  - apiKey 不在 active 里(mask 掉),编辑时 apiKey input 留空 = 不传 = 保留原值
 */
interface DBProvider {
  id: string;
  displayName?: string;
  type: 'anthropic' | 'openai';
  apiKey?: string;   // 留空 = 不更新
  /**
   * 完整 API URL(含 path),例如:
   *   - "https://api.openai.com/v1/chat/completions"
   *   - "https://api.example.com/api/paas/v4/chat/completions"
   *   - "https://api.anthropic.com/v1/messages"
   */
  endpoint?: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
  enabled: boolean;
  /** registry merge 来源:'db' | 'yaml' | 'env' */
  source?: string;
}

interface ConnectionTemplate {
  id: string;
  label: string;
  description: string;
  type: 'openai' | 'anthropic';
  endpoint: string;
  apiKeyHint: string;
}

/** 中性 placeholder — 不预设任何具体厂商,告诉用户字段语义 */
const ENDPOINT_PLACEHOLDER = 'https://your-api.com/v1/chat/completions';

const CONNECTION_TEMPLATES: ConnectionTemplate[] = [
  {
    id: 'openai-compatible',
    label: 'OpenAI 兼容',
    description: '适用于官方接口、代理服务和大多数第三方兼容网关。',
    type: 'openai',
    endpoint: 'https://your-api.com/v1/chat/completions',
    apiKeyHint: '需要填写 API Key',
  },
  {
    id: 'anthropic-compatible',
    label: 'Anthropic 兼容',
    description: '适用于 messages 格式接口，端点通常以 /v1/messages 结尾。',
    type: 'anthropic',
    endpoint: 'https://your-api.com/v1/messages',
    apiKeyHint: '需要填写 API Key',
  },
  {
    id: 'local-openai-compatible',
    label: '本地 OpenAI 兼容',
    description: '适用于 LM Studio、Ollama、vLLM、llama.cpp server 等本地服务。',
    type: 'openai',
    endpoint: 'http://localhost:1234/v1/chat/completions',
    apiKeyHint: '本地端点可留空',
  },
];

// 连接模板只填协议和端点；模型必须由用户按实际服务手动填写。

export function LLMSettings() {
  // 球球 review 2026-08-15:active 和 dbProviders 合并成一份(都是 provider 列表)
  const [active, setActive] = useState<DBProvider[]>([]);
  const [editing, setEditing] = useState<DBProvider | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const { lastEvent } = useWebSocket();
  const toast = useToast();
  const { confirm, dialog: confirmDialog } = useConfirm();

  const refresh = async () => {
    const data = await api.providers();
    setActive(data.providers as DBProvider[]);
  };

  useEffect(() => { refresh(); }, []);

  useEffect(() => {
    if (
      lastEvent?.type === 'provider_added'
      || lastEvent?.type === 'provider_updated'
      || lastEvent?.type === 'provider_deleted'
    ) {
      refresh();
    }
  }, [lastEvent]);

  const handleSave = async (p: DBProvider) => {
    if (!p.displayName?.trim() || !p.type || !p.model) {
      toast.push({ title: '校验失败', description: '提供商名称 / type / model 都是必填', tone: 'warn' });
      return;
    }
    // 球球 review 2026-08-15:apiKey 留空 = 不传 body 字段(编辑现有 provider 不必每次重填 key)
    // 新建时 apiKey 必填由后端 400 校验
    const body: any = { ...p };
    if (!body.apiKey) delete body.apiKey;
    if (!editing) delete body.id;
    try {
      // 球球 review HIGH:走 http() helper,失败必 throw(之前 fetch 不 check res.ok,400 也关 modal)
      if (editing) {
        await api.updateProvider(p.id, body);
      } else {
        await api.upsertProvider(body);
      }
      toast.push({ title: 'Provider 已保存', tone: 'ok' });
      setShowAdd(false);
      setEditing(null);
      refresh();
    } catch (e: any) {
      toast.push({ title: '保存失败', description: e.message ?? String(e), tone: 'danger' });
    }
  };

  const handleDelete = async (id: string) => {
    if (!await confirm({ title: '删除 LLM Provider', message: `删除 provider "${id}"?\n此操作不可撤销。`, danger: true, confirmText: '删除' })) return;
    try {
      await api.deleteProvider(id);
      toast.push({ title: 'Provider 已删除', tone: 'ok' });
      refresh();
    } catch (e: any) {
      toast.push({ title: '删除失败', description: e.message ?? String(e), tone: 'danger' });
    }
  };

  const handleTest = async (id: string) => {
    setTesting(id);
    try {
      // 球球 review HIGH:走 http() helper 统一 throw on !res.ok
      const data = await api.testProvider(id);
      if (data.success) {
        toast.push({
          title: '✓ 测试成功',
          description: `${data.durationMs}ms · ${data.tokens?.inputTokens}+${data.tokens?.outputTokens} tokens`,
          tone: 'ok',
        });
      } else {
        toast.push({ title: '✕ 测试失败', description: data.errorMessage ?? '未知错误', tone: 'danger' });
      }
    } catch (e: any) {
      toast.push({ title: '请求失败', description: e.message, tone: 'danger' });
    } finally {
      setTesting(null);
    }
  };

  return (
    <div style={{ overflowY: 'auto', padding: '20px 24px', maxWidth: 1280, margin: '0 auto', width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <div
          style={{
            fontSize: 11,
            color: 'var(--subtle)',
            fontFamily: 'var(--font-mono)',
            fontWeight: 600,
            letterSpacing: '0.04em',
            textTransform: 'uppercase',
          }}
        >
          // llm providers
        </div>
        <Button variant="dark" size="sm" onClick={() => { setEditing(null); setShowAdd(true); }} icon={<Plus size={12} strokeWidth={2} />}>
          添加 Provider
        </Button>
      </div>

      {/* 优先级说明 */}
      <div
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--line)',
          borderRadius: 'var(--ui-radius)',
          padding: 12,
          marginBottom: 16,
          display: 'flex',
          alignItems: 'flex-start',
          gap: 10,
        }}
      >
        <div
          style={{
            width: 22, height: 22, borderRadius: 'var(--ui-radius)',
            background: 'var(--accent-soft)', color: 'var(--accent-2)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 12, fontFamily: 'var(--font-mono)', flexShrink: 0,
          }}
        >
          ⓘ
        </div>
        <div style={{ flex: 1, fontSize: 12, color: 'var(--text-2)', lineHeight: 1.6 }}>
          <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--accent-2)' }}>db(Web 配置)</span>
          <span style={{ color: 'var(--muted)' }}> &gt; </span>
          <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-2)' }}>env (.env)</span>
          <div style={{ fontSize: 10, color: 'var(--subtle)', marginTop: 2 }}>新增 Provider 会自动生成内部 ID,同一提供商可配置多个模型服务。</div>
        </div>
      </div>

      {/* Provider 列表(球球 review 2026-08-15:合并 ACTIVE + WEB 两段,只显示一份 list)
          - 数据来源:registry.list() 返回的 active(已经合并 yaml + db,带 source)
          - 卡片操作:测试 / 编辑 / 删除
          - 编辑现有 provider:apiKey input 留空 = 不传 body 字段,server 保留原 key */}
      <section style={{ marginBottom: 20 }}>
        <SectionHeader eyebrow="PROVIDERS" title="Provider 列表" count={active.length} />
        {active.length === 0 ? (
          <div style={{ marginTop: 12 }}>
            <EmptyState
              icon={<Circle size={20} strokeWidth={1.5} />}
              title="没有可用 provider"
              description="点右上角 + 添加 Provider 接入第一个 LLM"
            />
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 12 }}>
            {active.map(p => {
              const typeTone: 'openai' | 'anthropic' | 'neutral' =
                p.type === 'anthropic' ? 'anthropic' :
                p.type === 'openai' ? 'openai' : 'neutral';
              const providerTitle = p.displayName || p.id;
              return (
                <div
                  key={p.id}
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--line)',
                    borderLeft: p.enabled ? '3px solid var(--accent)' : '3px solid var(--line)',
                    borderRadius: 'var(--ui-radius)',
                    padding: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{providerTitle}</span>
                      <Tag tone={typeTone} size="xs" mono>{p.type}</Tag>
                      {!p.enabled && <Tag tone="danger" size="xs">已禁用</Tag>}
                      {p.source && <Tag tone="neutral" size="xs">from {p.source}</Tag>}
                    </div>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                        gap: '2px 12px',
                        fontSize: 11,
                        color: 'var(--muted)',
                        fontFamily: 'var(--font-mono)',
                      }}
                    >
                      <div>id · <span style={{ color: 'var(--text-2)' }}>{p.id}</span></div>
                      <div>model · <span style={{ color: 'var(--text-2)' }}>{p.model}</span></div>
                      {p.endpoint && (
                        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.endpoint}>
                          endpoint · <span style={{ color: 'var(--text-2)' }}>{p.endpoint}</span>
                        </div>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => { setEditing(p); setShowAdd(true); }}
                      icon={<Pencil size={11} strokeWidth={1.75} />}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={testing === p.id}
                      onClick={() => handleTest(p.id)}
                      icon={<Play size={11} strokeWidth={1.75} />}
                    >
                      测试
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => handleDelete(p.id)}
                      icon={<Trash2 size={11} strokeWidth={1.75} />}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Add/Edit Modal */}
      {showAdd && (
        <ProviderEditor
          existing={editing}
          onSave={handleSave}
          onCancel={() => { setShowAdd(false); setEditing(null); }}
        />
      )}
      {confirmDialog}
    </div>
  );
}

function maskKey(k: string): string {
  if (k.length <= 8) return '••••';
  return k.slice(0, 4) + '••••' + k.slice(-4);
}

function ProviderEditor({ existing, onSave, onCancel }: {
  existing: DBProvider | null;
  onSave: (p: DBProvider) => void;
  onCancel: () => void;
}) {
  const [p, setP] = useState<DBProvider>(() => existing
    ? { ...existing, displayName: existing.displayName || existing.id }
    : {
        id: '',
        displayName: '',
        type: 'openai',
        apiKey: '',
        endpoint: '',
        model: 'gpt-4o',
        enabled: true,
      });
  // 球球 review 2026-08-15:"哪来的自动配置模型"
  // 连接模板只写协议和端点,不写 model。model 必须按实际服务手填。
  // 改:model 字段**只能**显式设置(手填 input / 批量配)。
  const selectTemplate = (template: ConnectionTemplate) => {
    setP({
      ...p,
      type: template.type,
      endpoint: template.endpoint,
    });
  };

  /**
   * 切协议按钮:
   *   - openai ↔ anthropic:替换 endpoint URL 的"最后一段 path"
   *     (如果当前 URL 末尾是 /chat/completions 就改成 /v1/messages,反之亦然;
   *      如果都不是,说明用户填了完全自定义的 path,不动)
   * 球球要求"完全不要 mock" — 协议按钮只有 openai / anthropic 两个选项。
   */
  const switchProtocol = (next: 'openai' | 'anthropic') => {
    let newEndpoint = p.endpoint;
    if (p.endpoint) {
      const url = p.endpoint.replace(/\/$/, '');
      if (url.endsWith('/chat/completions') && next === 'anthropic') {
        newEndpoint = url.slice(0, -'/chat/completions'.length) + '/v1/messages';
      } else if (url.endsWith('/v1/messages') && next === 'openai') {
        newEndpoint = url.slice(0, -'/v1/messages'.length) + '/chat/completions';
      }
    }
    setP({
      ...p,
      type: next,
      endpoint: newEndpoint,
    });
  };

  const localOpenAIEndpoint = (() => {
    if (p.type !== 'openai' || !p.endpoint) return false;
    try {
      return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(p.endpoint).hostname);
    } catch {
      return false;
    }
  })();

  return (
    <Modal
      open
      onClose={onCancel}
      size="xl"
      breadcrumb={
        <>
          <span style={{ padding: '1px 6px', background: 'var(--text)', color: 'var(--canvas)', borderRadius: 2, fontWeight: 600, letterSpacing: '0.04em' }}>LLM</span>
          <span style={{ color: 'var(--faint)' }}>·</span>
          <span style={{ color: 'var(--text-2)', letterSpacing: '0.06em' }}>提供商配置</span>
          <span style={{ color: 'var(--faint)' }}>·</span>
          <span style={{ color: 'var(--muted)' }}>{existing ? `编辑:${existing.displayName || existing.id}` : '新建'}</span>
          <span style={{ color: 'var(--faint)' }}>·</span>
          <span style={{ color: 'var(--accent)' }}>{CONNECTION_TEMPLATES.length} 个模板</span>
        </>
      }
      footer={
        <>
          <div
            className="text-[11px]"
            style={{
              color: 'var(--muted)',
              fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            }}
          >
            {p.id ? (
              <>→ 就绪 · <span style={{ color: 'var(--accent)' }}>{p.displayName || p.id}</span> · {p.model || '模型未选'}</>
            ) : (
              <span style={{ color: 'var(--faint)' }}>新增保存后会自动生成内部 ID</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={onCancel}
              className="px-3.5 py-1.5 text-sm transition"
              style={{ color: 'var(--text-2)', background: 'var(--on-solid)', border: '1px solid var(--line)', borderRadius: 3 }}
              onMouseEnter={e => (e.currentTarget.style.background = 'var(--surface-2)')}
              onMouseLeave={e => (e.currentTarget.style.background = 'var(--on-solid)')}
            >
              取消
            </button>
            <button
              onClick={() => onSave(p)}
              disabled={!p.displayName?.trim() || !p.model}
              className="px-3.5 py-1.5 text-sm font-medium transition"
              style={{
                color: 'var(--on-solid)',
                background: (!p.displayName?.trim() || !p.model) ? 'var(--faint)' : 'var(--text)',
                borderRadius: 3,
                cursor: (!p.displayName?.trim() || !p.model) ? 'not-allowed' : 'pointer',
                fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                letterSpacing: '0.04em',
              }}
              onMouseEnter={e => { if (p.displayName?.trim() && p.model) e.currentTarget.style.background = 'var(--text-2)'; }}
              onMouseLeave={e => { if (p.displayName?.trim() && p.model) e.currentTarget.style.background = 'var(--text)'; }}
            >
              {existing ? '⌘ 保存' : '⌘ 添加'}
            </button>
          </div>
        </>
      }
    >
      <div className="flex" style={{ width: '100%', height: '100%', minHeight: 0, fontFamily: "'Inter', system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif" }}>
        {/* 左栏:导航 */}
        <div
          className="flex-shrink-0 flex flex-col border-r"
          style={{
            width: 288,
            minHeight: 0,
            height: '100%',
            overflow: 'hidden',
            background: 'var(--on-solid)',
            borderColor: 'var(--line)',
          }}
        >
            {/* API 协议 switcher */}
            <div className="px-3 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
              <div
                className="text-[10px] mb-2 flex items-center justify-between"
                style={{
                  color: 'var(--subtle)',
                  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                  letterSpacing: '0.06em',
                }}
              >
                <span>协议 · PROTOCOL</span>
                <span style={{ color: p.type === 'openai' ? 'var(--ok)' : p.type === 'anthropic' ? 'var(--cat-anthropic)' : 'var(--accent)' }}>
                  {p.type}
                </span>
              </div>
              <div className="grid grid-cols-2 border" style={{ borderColor: 'var(--line)', borderRadius: 3, overflow: 'hidden' }}>
                <ProtocolBtn
                  label="openai"
                  hint="聊天补全"
                  active={p.type === 'openai'}
                  onClick={() => switchProtocol('openai')}
                />
                <ProtocolBtn
                  label="anthropic"
                  hint="消息格式"
                  active={p.type === 'anthropic'}
                  onClick={() => switchProtocol('anthropic')}
                  isLast
                />
              </div>
              {p.type === 'anthropic' && p.endpoint && /\/v1\/?$/.test(p.endpoint) && (
                <div
                  className="mt-2 px-2 py-1.5 text-[10px]"
                  style={{
                    background: 'var(--danger-soft)',
                    color: 'var(--danger)',
                    borderLeft: '2px solid var(--danger)',
                    borderRadius: 2,
                    fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                  }}
                >
                  ⚠ 端点末尾是 <strong>/v1</strong>,Anthropic 协议通常不带这一段
                </div>
              )}
              {p.type === 'openai' && p.endpoint && /anthropic/i.test(p.endpoint) && (
                <div
                  className="mt-2 px-2 py-1.5 text-[10px]"
                  style={{
                    background: 'var(--danger-soft)',
                    color: 'var(--danger)',
                    borderLeft: '2px solid var(--danger)',
                    borderRadius: 2,
                    fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                  }}
                >
                  ⚠ 端点含 <strong>anthropic</strong> 但你选了 OpenAI 协议
                </div>
              )}
            </div>

            <div className="flex-1 flex flex-col min-h-0 px-3 py-3" style={{ overflow: 'hidden' }}>
              <div
                className="text-[10px] mb-2"
                style={{
                  color: 'var(--subtle)',
                  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                  letterSpacing: '0.06em',
                }}
              >
                连接模板 · {CONNECTION_TEMPLATES.length}
              </div>
              <div className="space-y-2">
                {CONNECTION_TEMPLATES.map(template => {
                  const selected = p.endpoint === template.endpoint && p.type === template.type;
                  return (
                    <button
                      key={template.id}
                      type="button"
                      onClick={() => selectTemplate(template)}
                      className="w-full text-left p-2.5 transition"
                      style={{
                        background: selected ? 'var(--accent-soft)' : 'var(--canvas)',
                        border: '1px solid ' + (selected ? 'var(--accent)' : 'var(--line)'),
                        borderLeft: '3px solid ' + (template.type === 'openai' ? 'var(--ok)' : 'var(--cat-anthropic)'),
                        borderRadius: 4,
                        color: 'var(--text)',
                      }}
                      onMouseEnter={e => { if (!selected) e.currentTarget.style.background = 'var(--surface-2)'; }}
                      onMouseLeave={e => { if (!selected) e.currentTarget.style.background = 'var(--canvas)'; }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="text-[12px] font-semibold"
                          style={{ fontFamily: "'JetBrains Mono', ui-monospace, monospace" }}
                        >
                          {template.label}
                        </span>
                        <span
                          className="text-[9px] px-1.5 py-0.5"
                          style={{
                            color: template.type === 'openai' ? 'var(--ok)' : 'var(--cat-anthropic)',
                            background: template.type === 'openai' ? 'var(--ok-soft)' : 'var(--cat-anthropic-soft)',
                            borderRadius: 2,
                            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                          }}
                        >
                          {template.type}
                        </span>
                      </div>
                      <div
                        className="mt-1 text-[10px] leading-4"
                        style={{ color: 'var(--muted)' }}
                      >
                        {template.description}
                      </div>
                      <div
                        className="mt-2 text-[10px]"
                        style={{
                          color: selected ? 'var(--accent)' : 'var(--subtle)',
                          fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                          wordBreak: 'break-all',
                        }}
                      >
                        {template.endpoint}
                      </div>
                      <div
                        className="mt-1 text-[10px]"
                        style={{ color: 'var(--faint)' }}
                      >
                        {template.apiKeyHint}
                      </div>
                    </button>
                  );
                })}
              </div>
              <div
                className="mt-3 p-2.5 text-[10px] leading-4"
                style={{
                  background: 'var(--surface-2)',
                  border: '1px solid var(--line)',
                  borderRadius: 4,
                  color: 'var(--muted)',
                }}
              >
                模板不会写入模型字段。先启动服务，再把 /v1/models 返回的 id 填到右侧模型输入框。
              </div>
              <div
                className="mt-3 p-2.5 text-[10px]"
                style={{
                  background: 'var(--on-solid)',
                  border: '1px solid var(--line)',
                  borderRadius: 4,
                  color: 'var(--subtle)',
                  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                  wordBreak: 'break-all',
                }}
              >
                GET {p.endpoint && p.endpoint.trim()
                  ? p.endpoint.replace(/\/chat\/completions\/?$/, '/models').replace(/\/messages\/?$/, '/models')
                  : 'https://your-api.com/v1/models'}
              </div>
            </div>
        </div>

        {/* 右栏:当前配置(表单) */}
        <div className="flex-1 min-w-0 overflow-y-auto p-6" style={{ background: 'var(--canvas)', minHeight: 0 }}>
            <div className="flex items-center justify-between mb-4">
              <div
                className="text-[10px]"
                style={{
                  color: 'var(--subtle)',
                  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                  letterSpacing: '0.06em',
                }}
              >
                // 当前配置
              </div>
              <div
                className="text-[10px] px-1.5 py-0.5"
                style={{
                  color: p.displayName?.trim() ? 'var(--accent)' : 'var(--faint)',
                  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                  background: p.displayName?.trim() ? 'var(--accent-soft)' : 'transparent',
                  border: '1px solid ' + (p.displayName?.trim() ? 'var(--accent)' : 'var(--line)'),
                  borderRadius: 2,
                }}
              >
                {p.displayName?.trim() || '未设置'}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 mb-3">
              <Field
                label="提供商名称"
                hint="用于展示,可输入中文；内部 ID 会自动生成"
              >
                <input
                  value={p.displayName ?? ''}
                  onChange={e => setP({ ...p, displayName: e.target.value })}
                  placeholder="本地模型 / 备用线路"
                  style={{
                    ...inputStyle(false),
                  }}
                  className="w-full px-2.5 py-1.5 text-sm border focus:outline-none transition"
                />
              </Field>
              <Field label="模型" mono hint={!p.model ? '未配置 · 留空就报"未配置 model"错' : undefined}>
                <input
                  value={p.model}
                  onChange={e => setP({ ...p, model: e.target.value })}
                  placeholder="手填,例如: gpt-4o / claude-sonnet-4-6 / MiniMax-M3"
                  className="w-full px-2.5 py-1.5 text-sm border focus:outline-none transition"
                  style={{
                    ...inputStyle(false),
                    borderColor: !p.model ? 'var(--danger)' : 'var(--line)',  // 红边 = 未配置
                  }}
                />
              </Field>
            </div>
            {p.id && (
              <div
                className="mb-3 text-[10px]"
                style={{
                  color: 'var(--subtle)',
                  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                }}
              >
                internal id · {p.id}
              </div>
            )}

            <div className="mb-3">
              <Field
                label="端点 (URL)"
                mono
                hint={(
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    完整 API URL,含 path。需要手动填写。
                    <EndpointHelpTooltip />
                  </span>
                )}
              >
                <input
                  value={p.endpoint ?? ''}
                  onChange={e => setP({ ...p, endpoint: e.target.value })}
                  placeholder={ENDPOINT_PLACEHOLDER}
                  className="w-full px-2.5 py-1.5 text-sm border focus:outline-none transition"
                  style={inputStyle(false)}
                />
              </Field>
            </div>

            <div className="mb-3">
              <Field
                label="API 密钥"
                mono
                hint={localOpenAIEndpoint ? '本地 OpenAI / Ollama 端点无需填写' : undefined}
              >
                <input
                  type="password"
                  value={p.apiKey}
                  onChange={e => setP({ ...p, apiKey: e.target.value })}
                  placeholder={localOpenAIEndpoint ? '本地端点无需密钥' : 'sk-...'}
                  className="w-full px-2.5 py-1.5 text-sm border focus:outline-none transition"
                  style={inputStyle(false)}
                />
              </Field>
            </div>

            <div className="grid grid-cols-2 gap-3 mb-3">
              <Field label="最大 Token" mono>
                <input
                  type="number"
                  value={p.maxTokens ?? ''}
                  onChange={e => setP({ ...p, maxTokens: e.target.value ? Number(e.target.value) : undefined })}
                  placeholder="8192"
                  className="w-full px-2.5 py-1.5 text-sm border focus:outline-none transition"
                  style={inputStyle(false)}
                />
              </Field>
              <Field label="温度" mono>
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="2"
                  value={p.temperature ?? ''}
                  onChange={e => setP({ ...p, temperature: e.target.value ? Number(e.target.value) : undefined })}
                  placeholder="0.7"
                  className="w-full px-2.5 py-1.5 text-sm border focus:outline-none transition"
                  style={inputStyle(false)}
                />
              </Field>
            </div>

            {/* 摘要框:配置 ready-to-go 状态 — 完整 URL 由用户填的 endpoint + path 拼接,无默认占位 */}
            <div
              className="mt-5 px-3 py-2.5 text-[11px]"
              style={{
                background: 'var(--on-solid)',
                border: '1px solid var(--line)',
                borderLeft: '3px solid ' + (p.type === 'openai' ? 'var(--ok)' : 'var(--cat-anthropic)'),
                borderRadius: 3,
                fontFamily: "'JetBrains Mono', ui-monospace, monospace",
              }}
            >
              <div style={{ color: 'var(--subtle)' }}>$ 请求预览</div>
              <div className="mt-1" style={{ color: 'var(--text-2)', wordBreak: 'break-all' }}>
                POST {p.endpoint && p.endpoint.trim()
                  ? <span style={{ color: 'var(--text)' }}>{p.endpoint.replace(/\/+$/, '')}</span>
                  : <span style={{ color: 'var(--danger)' }}>← 请填写端点</span>}
                <br />
                {localOpenAIEndpoint && !p.apiKey
                  ? <>本地端点 · 无需用户 API 密钥</>
                  : p.type === 'openai'
                  ? <>Authorization: Bearer {p.apiKey ? p.apiKey.slice(0, 7) + '...' : '<API_KEY>'}</>
                  : <>x-api-key: {p.apiKey ? p.apiKey.slice(0, 7) + '...' : '<API_KEY>'}</>
                }
                <br />
                model: "{p.model || '<未设置>'}"
              </div>
            </div>
          </div>
        </div>
    </Modal>
  );
}

/**
 * 协议按钮 — 三等分控件里的一个
 */
function ProtocolBtn({ label, hint, active, onClick, isLast }: {
  label: string;
  hint: string;
  active: boolean;
  onClick: () => void;
  isLast?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className="px-2 py-1.5 text-center transition"
      style={{
        background: active ? 'var(--text)' : 'var(--on-solid)',
        color: active ? 'var(--canvas)' : 'var(--text-2)',
        borderRight: isLast ? 'none' : '1px solid var(--line)',
        borderRadius: 0,
      }}
      onMouseEnter={e => { if (!active) e.currentTarget.style.background = 'var(--surface-2)'; }}
      onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'var(--on-solid)'; }}
    >
      <div
        className="text-[11px] font-semibold"
        style={{
          fontFamily: "'JetBrains Mono', ui-monospace, monospace",
          letterSpacing: '0.04em',
        }}
      >
        {label}
      </div>
      <div
        className="text-[9px] mt-0.5"
        style={{
          color: active ? 'var(--faint)' : 'var(--subtle)',
          fontFamily: "'JetBrains Mono', ui-monospace, monospace",
        }}
      >
        {hint}
      </div>
    </button>
  );
}

function EndpointHelpTooltip() {
  const [open, setOpen] = useState(false);
  const tooltipId = 'llm-endpoint-help-tooltip';
  return (
    <span
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-describedby={open ? tooltipId : undefined}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3,
          padding: 0,
          border: 0,
          background: 'transparent',
          color: 'var(--accent)',
          cursor: 'help',
          font: 'inherit',
        }}
      >
        <Info size={12} strokeWidth={1.8} />
        常见格式
      </button>
      {open && (
        <span
          id={tooltipId}
          role="tooltip"
          style={{
            position: 'absolute',
            left: 0,
            top: 'calc(100% + 6px)',
            zIndex: 30,
            width: 360,
            maxWidth: 'min(360px, 80vw)',
            padding: '8px 10px',
            border: '1px solid var(--line)',
            background: 'var(--surface)',
            boxShadow: '0 8px 24px rgba(15, 23, 42, 0.16)',
            color: 'var(--text)',
            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            fontSize: 11,
            lineHeight: 1.6,
            whiteSpace: 'normal',
          }}
        >
          <span style={{ display: 'block' }}>OpenAI 兼容: https://.../v1/chat/completions</span>
          <span style={{ display: 'block' }}>Anthropic 兼容: https://.../v1/messages</span>
        </span>
      )}
    </span>
  );
}

/**
 * 表单 field wrapper — label 用 Inter(中文不需 monospaced,mono 只给 input 框)
 * hint: 可选灰色提示,显示在 label 下面
 */
function Field({ label, mono, hint, children }: { label: string; mono?: boolean; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <label
        className="block text-[10px] mb-1.5"
        style={{
          color: 'var(--muted)',
          fontFamily: "'Inter', system-ui, sans-serif",
          fontWeight: 500,
        }}
      >
        {label}
      </label>
      {children}
      {hint && (
        <div
          className="mt-1 text-[10px]"
          style={{
            color: 'var(--faint)',
            fontFamily: "'Inter', system-ui, sans-serif",
          }}
        >
          {hint}
        </div>
      )}
    </div>
  );
}

/**
 * input 样式 — mono font + 细描边 + 焦点时 teal
 */
function inputStyle(disabled: boolean): React.CSSProperties {
  return {
    fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, monospace",
    fontSize: 12,
    background: disabled ? 'var(--surface-2)' : 'var(--on-solid)',
    border: '1px solid var(--line)',
    borderRadius: 3,
    color: 'var(--text)',
    outline: 'none',
  };
}
