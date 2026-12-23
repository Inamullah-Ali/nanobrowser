// The loop runs tools itself, so a model handle is only a Gemini model, its call settings and provider options.
import { createGoogle } from '@ai-sdk/google';
import type { LanguageModel } from 'ai';

export type ProviderKind =
  'anthropic' | 'openai' | 'gemini' | 'openai-compatible' | 'ollama' | 'lmstudio' | 'openrouter' | 'bedrock';

/** Everything needed to call one model. The key is passed in; src/llm never reads storage. */
export interface ModelSpec {
  kind: ProviderKind;
  modelName: string;
  apiKey?: string;
  baseUrl?: string;
  maxOutputTokens?: number;
  /** Maximum simultaneous requests for this model. */
  maxConcurrent?: number;
}

export type ProviderOptions = Record<string, Record<string, unknown>>;

export interface ChatModel {
  spec: ModelSpec;
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  /** Optional provider-specific usage not returned by the model SDK. */
  takeCost?: () => Promise<number | undefined>;
}

export interface CreateModelOptions {
  /** Custom fetch, used by tests to inspect requests. */
  fetch?: typeof fetch;
}

export function createModel(spec: ModelSpec, options: CreateModelOptions = {}): ChatModel {
  if (spec.kind !== 'gemini') throw new Error('Jarvis Web Agent supports Google Gemini only.')
  const google = createGoogle({
    apiKey: spec.apiKey,
    ...(spec.baseUrl ? { baseURL: spec.baseUrl } : {}),
    fetch: options.fetch,
  })
  return { spec, model: google(spec.modelName) }
}
