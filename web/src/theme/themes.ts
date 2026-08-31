export type ThemeId = 'console' | 'workspace' | 'terminal';

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  description: string;
}

export const DEFAULT_THEME: ThemeId = 'console';

export const THEMES: readonly ThemeDefinition[] = [
  {
    id: 'console',
    name: '信号工厂',
    description: '黑绿工业界面，强调操作状态与执行效率',
  },
  {
    id: 'workspace',
    name: '账本工作台',
    description: '暖白纸面与浅色导航，适合阅读、规划和编辑',
  },
  {
    id: 'terminal',
    name: '夜间指挥塔',
    description: '深海军蓝监控界面，适合运行观察与夜间工作',
  },
] as const;

const THEME_IDS = new Set<ThemeId>(THEMES.map((theme) => theme.id));

export function resolveTheme(value: unknown): ThemeId {
  if (typeof value !== 'string') return DEFAULT_THEME;
  const normalized = value.trim() as ThemeId;
  return THEME_IDS.has(normalized) ? normalized : DEFAULT_THEME;
}
