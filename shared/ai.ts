// AI 玩家的模型和推理强度：开局时在大厅选择，记在对局记录里，整局（包括赛后交流）都不能更换

// 每个系列只列最新的一版，出了新版本在这里更新。旧对局记着开局时的模型，照常显示、继续和赛后交流
export const AI_MODELS = [
  { id: 'claude-opus-5-6', name: 'Opus 5.6' },
  { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
  { id: 'claude-fable-5-2', name: 'Fable 5.2' },
] as const;

export type AIModel = (typeof AI_MODELS)[number]['id'];

export const AI_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type AIEffort = (typeof AI_EFFORTS)[number];

export const EFFORT_NAME: Record<AIEffort, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};

export interface AIConfig {
  model: AIModel;
  effort: AIEffort;
}

export const DEFAULT_AI_CONFIG: AIConfig = { model: 'claude-opus-5-6', effort: 'medium' };

export function isAIConfig(c: unknown): c is AIConfig {
  if (!c || typeof c !== 'object') return false;
  const { model, effort } = c as Record<string, unknown>;
  return AI_MODELS.some((m) => m.id === model) && (AI_EFFORTS as readonly unknown[]).includes(effort);
}

// 以前保存的配置（大厅表单、再来一局）里的模型可能已经换代：换成同系列现在的版本，推理强度不变；认不出来就用默认配置
export function currentAIConfig(c: AIConfig | undefined): AIConfig {
  const family = (id: string | undefined) => id?.split('-')[1]; // claude-opus-5-5 → opus
  const config = { model: AI_MODELS.find((m) => family(m.id) === family(c?.model))?.id, effort: c?.effort };
  return isAIConfig(config) ? config : DEFAULT_AI_CONFIG;
}

// 旧对局的模型可能已经不在列表里，从 ID 推出名字：claude-opus-5-5 → Opus 5.5
export function modelName(model: string): string {
  const [, family = '', ...version] = model.split('-');
  return AI_MODELS.find((m) => m.id === model)?.name ?? `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version.join('.')}`;
}

export function describeAIConfig(c: AIConfig): string {
  return `${modelName(c.model)} · 推理强度${EFFORT_NAME[c.effort]}`;
}
