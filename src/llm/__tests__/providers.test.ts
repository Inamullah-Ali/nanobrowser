import { describe, expect, it } from 'vitest';
import { createModel } from '../providers';

describe('Jarvis Gemini model', () => {
  it('creates a Google Gemini model', () => {
    const model = createModel({
      kind: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      apiKey: 'jarvis-key',
    });

    expect(model.spec.kind).toBe('gemini');
    expect(model.spec.modelName).toBe('gemini-3.5-flash-lite');
  });

  it('refuses other providers', () => {
    expect(() => createModel({ kind: 'openai', modelName: 'gpt-test', apiKey: 'key' })).toThrow(
      'Jarvis Web Agent supports Google Gemini only.',
    );
    expect(() => createModel({ kind: 'anthropic', modelName: 'claude-test', apiKey: 'key' })).toThrow(
      'Jarvis Web Agent supports Google Gemini only.',
    );
  });
});
