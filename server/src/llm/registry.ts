import type { LLMProvider, LLMProviderType } from './types.js';
import { createPiProvider } from './pi-bridge.js';
import { ProviderRepo, type StoredProvider } from '../store/providers.js';

export interface ProviderConfig {
  id: string;
  displayName?: string;
  type: LLMProviderType;
  apiKey?: string;
  endpoint?: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
  source?: 'db' | 'yaml' | 'env';
  enabled?: boolean;
}

export function validateProviderModelParameters(value: {
  maxTokens?: unknown;
  temperature?: unknown;
}): string | undefined {
  if (
    value.maxTokens !== undefined
    && (
      typeof value.maxTokens !== 'number'
      || !Number.isSafeInteger(value.maxTokens)
      || value.maxTokens < 1
      || value.maxTokens > 1_000_000
    )
  ) {
    return 'maxTokens 必须是 1 到 1000000 之间的整数';
  }
  if (
    value.temperature !== undefined
    && (
      typeof value.temperature !== 'number'
      || !Number.isFinite(value.temperature)
      || value.temperature < 0
      || value.temperature > 2
    )
  ) {
    return 'temperature 必须是 0 到 2 之间的有限数字';
  }
  return undefined;
}

export function validateProviderEndpoint(endpoint: unknown): string | undefined {
  if (endpoint === undefined || endpoint === '') return undefined;
  if (typeof endpoint !== 'string') return 'endpoint 必须是字符串';
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'endpoint 仅支持 http 或 https URL';
    }
  } catch {
    return 'endpoint 必须是合法的绝对 URL';
  }
  return undefined;
}

export function isLocalProvider(config: Pick<ProviderConfig, 'endpoint'>): boolean {
  if (!config.endpoint) return false;
  try {
    const url = new URL(config.endpoint);
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

const LOCAL_PROVIDER_API_KEY = 'agent-company-local';

/**
 * LLM Provider Registry — Phase 3 重构
 *
 * 三层优先级:
 * 1. db (Web 上配的)
 * 2. yaml (company.yaml)
 * 3. env (环境变量)
 *
 * 底层全部用 @earendil-works/pi-ai(支持 30+ provider)
 */
export class LLMRegistry {
  private providers = new Map<string, LLMProvider>();
  // 球球 review 2026-08-15:model 不在 LLMProvider 对象上(pi-ai 内部用,不挂外面),
  // 之前 list() 读 (p as any).model 永远拿不到所以 "unknown"。存到 metadata 里。
  private metadata = new Map<string, { source: string; enabled: boolean; model: string; type: LLMProviderType; displayName?: string }>();

  init(yamlConfigs: ProviderConfig[], dbProviders: StoredProvider[] = []): void {
    this.providers.clear();
    this.metadata.clear();

    for (const cfg of yamlConfigs) {
      this.addWithSource({ ...cfg, source: 'yaml' });
    }
    for (const p of dbProviders) {
      this.addWithSource({
        id: p.id,
        displayName: p.displayName,
        type: p.type,
        apiKey: p.apiKey,
        endpoint: p.endpoint,
        model: p.model,
        maxTokens: p.maxTokens,
        temperature: p.temperature,
        source: 'db',
        enabled: p.enabled,
      });
    }
  }

  private addWithSource(cfg: ProviderConfig): void {
    const parameterError = validateProviderModelParameters(cfg);
    if (parameterError) throw new Error(parameterError);
    const endpointError = validateProviderEndpoint(cfg.endpoint);
    if (endpointError) throw new Error(endpointError);
    if (cfg.enabled === false) {
      this.remove(cfg.id);
      console.log(`[registry] skip ${cfg.id} (disabled)`);
      return;
    }
    const configuredApiKey = this.resolveEnv(cfg.apiKey ?? '');
    const apiKey = configuredApiKey || (
      isLocalProvider(cfg) ? LOCAL_PROVIDER_API_KEY : ''
    );

    if (!apiKey) {
      throw new Error(
        `提供商“${cfg.id}”缺少 API 密钥。` +
        '远程服务必须填写 API 密钥；本地 Ollama / vLLM 可留空。',
      );
    }

    // 设置环境变量让 pi-ai 自己解析
    if (configuredApiKey) {
      // 给 pi-ai 一个稳定的 env 名字
      const envName = `PI_LLM_API_KEY_${cfg.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
      process.env[envName] = apiKey;
    }

    const provider = createPiProvider({
      id: cfg.id,
      type: cfg.type,
      apiKey,
      endpoint: cfg.endpoint,
      model: cfg.model,
      maxTokens: cfg.maxTokens,
      temperature: cfg.temperature,
    });

    this.providers.set(cfg.id, provider);
    this.metadata.set(cfg.id, {
      source: cfg.source ?? 'yaml',
      enabled: true,
      model: cfg.model,   // ← 存到 metadata,list() 用它
      type: cfg.type,
      displayName: cfg.displayName,
    });
  }

  add(cfg: ProviderConfig): LLMProvider | undefined {
    this.addWithSource({ ...cfg, source: 'db' });
    return this.providers.get(cfg.id);
  }

  remove(id: string): boolean {
    const removedProvider = this.providers.delete(id);
    const removedMetadata = this.metadata.delete(id);
    return removedProvider || removedMetadata;
  }

  get(id: string): LLMProvider | undefined {
    return this.providers.get(id);
  }

  list(): Array<{
    id: string;
    type: LLMProviderType;
    model: string;
    source: string;
    enabled: boolean;
    displayName?: string;
  }> {
    return Array.from(this.providers.entries()).map(([id, p]) => {
      // 球球 review 2026-08-15:model 不在 provider 对象上,要从 metadata 读
      const meta = this.metadata.get(id) ?? { source: 'unknown', enabled: true, model: 'unknown', type: p.type };
      return {
        id,
        type: meta.type,
        model: meta.model,
        source: meta.source,
        enabled: meta.enabled,
        displayName: meta.displayName,
      };
    });
  }

  size(): number {
    return this.providers.size;
  }

  private resolveEnv(value: string): string {
    if (!value) return '';
    const m = value.match(/^\$\{([A-Z_][A-Z0-9_]*)\}$/);
    if (m) {
      return process.env[m[1]!] ?? '';
    }
    return value;
  }
}
