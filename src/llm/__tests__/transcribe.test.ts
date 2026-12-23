import { describe, expect, it, vi } from 'vitest';
import { languageOptions, transcribeAudio, voiceModelsFor } from '../transcribe';

const WAV = new Uint8Array([
  ...'RIFF'.split('').map(c => c.charCodeAt(0)),
  36,
  0,
  0,
  0,
  ...'WAVEfmt '.split('').map(c => c.charCodeAt(0)),
  ...new Array(28).fill(0),
]);

function fakeFetch(answer: unknown) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, requests };
}

describe('Gemini voice transcription', () => {
  it('offers Gemini voice models only', () => {
    expect(voiceModelsFor('gemini').map(model => model.id)).toEqual(['gemini-3.5-transcribe']);
    expect(voiceModelsFor('openai')).toEqual([]);
    expect(voiceModelsFor('anthropic')).toEqual([]);
  });

  it('passes supported language codes to Gemini', () => {
    expect(languageOptions('gemini')).toEqual({});
    expect(languageOptions('gemini', 'zh-CN')).toEqual({ google: { languageCodes: ['cmn-Hans-CN'] } });
    expect(languageOptions('gemini', 'en-GB')).toEqual({ google: { languageCodes: ['en-GB'] } });
    expect(languageOptions('gemini', 'zh-TW')).toEqual({});
    expect(languageOptions('openai', 'fr-FR')).toEqual({});
  });

  it('sends a recording to Gemini', async () => {
    const { fetch, requests } = fakeFetch({ steps: [{ content: [{ type: 'text', text: '訂兩個人的位子。' }] }] });
    const text = await transcribeAudio(
      { kind: 'gemini', modelName: 'gemini-3.5-transcribe', apiKey: 'gm-test' },
      WAV,
      { language: 'zh-CN', fetch },
    );

    expect(text).toBe('訂兩個人的位子。');
    expect(requests[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(new Headers(requests[0].init?.headers).get('x-goog-api-key')).toBe('gm-test');
    const body = JSON.parse(String(requests[0].init?.body));
    expect(body.generation_config.transcription_config.language_codes).toEqual(['cmn-Hans-CN']);
  });

  it('returns an empty transcript when Gemini hears nothing', async () => {
    const { fetch } = fakeFetch({ steps: [] });
    await expect(
      transcribeAudio({ kind: 'gemini', modelName: 'gemini-3.5-transcribe', apiKey: 'k' }, WAV, { fetch }),
    ).resolves.toBe('');
  });

  it('refuses other providers', async () => {
    await expect(transcribeAudio({ kind: 'openai', modelName: 'gpt-test', apiKey: 'k' }, WAV)).rejects.toThrow(
      'Jarvis Web Agent supports Google Gemini only.',
    );
  });
});
