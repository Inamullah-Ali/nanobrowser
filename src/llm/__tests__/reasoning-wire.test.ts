// Gemini's reasoning settings on the wire and the parts retained from a reasoning stream.
import { describe, expect, it, vi } from 'vitest';
import type { LanguageModel } from 'ai';
import { createModel } from '../providers';
import type { ModelSpec } from '../providers';
import { resolveProfile, wireEffort } from '../profiles';
import { streamTurn } from '../stream';
import type { WireEffort } from '../catalogue';

/** Records each request body and answers with `answer`, a 400 that names nothing by default. */
function recorder(
  answer: (body: Record<string, unknown>) => Response = () => error400('captured'),
): { fetch: typeof globalThis.fetch; bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    bodies.push(body);
    return answer(body);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies };
}

function error400(message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: 'invalid_request_error' } }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  });
}

async function send(
  spec: ModelSpec,
  reasoning: WireEffort | undefined,
  fetch: typeof globalThis.fetch,
): ReturnType<typeof streamTurn> {
  return streamTurn({
    chat: createModel(spec, { fetch }),
    system: 'S',
    messages: [{ role: 'user', content: 'hi' }],
    reasoning,
    retry: { attempts: 1, baseMs: 0, maxMs: 0 },
  });
}

describe('the wire', () => {
  it('Gemini 3.8 Flash sends Low for None, rather than an unsupported minimal level', async () => {
    const effort = wireEffort(resolveProfile({ kind: 'gemini', modelName: 'gemini-3.8-flash' }), 'none');
    const { fetch, bodies } = recorder();
    await send({ kind: 'gemini', modelName: 'gemini-3.8-flash', apiKey: 'g' }, effort, fetch);
    expect(bodies[0].generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'low' } });
  });

  it('Gemini 3.1 Pro at None sends its lowest level', async () => {
    const effort = wireEffort(resolveProfile({ kind: 'gemini', modelName: 'gemini-3.1-pro-preview' }), 'none');
    const { fetch, bodies } = recorder();
    await send({ kind: 'gemini', modelName: 'gemini-3.1-pro-preview', apiKey: 'g' }, effort, fetch);
    expect(bodies[0].generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'low' } });
  });
});

describe('the reply', () => {
  it('does not retry an error after reasoning streamed: the reply had started', async () => {
    let calls = 0;
    const model = {
      specificationVersion: 'v4',
      provider: 'test',
      modelId: 'test',
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error('not used');
      },
      doStream: async () => {
        calls++;
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'reasoning-start', id: 'r' });
              controller.enqueue({ type: 'reasoning-delta', id: 'r', delta: 'thinking' });
              controller.enqueue({ type: 'error', error: new TypeError('network') });
              controller.close();
            },
          }),
        };
      },
    } as unknown as LanguageModel;
    const result = await streamTurn({
      chat: { spec: { kind: 'gemini', modelName: 'test' }, model },
      system: 'S',
      messages: [{ role: 'user', content: 'hi' }],
      sleep: async () => undefined,
    });
    expect(result.finish).toBe('error');
    expect(calls).toBe(1);
  });

  it('leaves reasoning parts out, and a tool call keeps its provider metadata', async () => {
    const parts = [
      { type: 'stream-start', warnings: [] },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'thinking hard' },
      { type: 'reasoning-end', id: 'r', providerMetadata: { google: { thoughtSignature: 'sig' } } },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Answer' },
      { type: 'text-end', id: 't' },
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'done',
        input: '{}',
        providerMetadata: { google: { thoughtSignature: 'ts' } },
      },
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      },
    ];
    const model = {
      specificationVersion: 'v4',
      provider: 'test',
      modelId: 'test',
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error('not used');
      },
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            for (const p of parts) controller.enqueue(p);
            controller.close();
          },
        }),
      }),
    } as unknown as LanguageModel;
    const result = await streamTurn({
      chat: { spec: { kind: 'gemini', modelName: 'test' }, model },
      system: 'S',
      messages: [{ role: 'user', content: 'hi' }],
      tools: { done: { description: 'd', parameters: { type: 'object', properties: {} } } },
    });
    expect(result.text).toBe('Answer');
    expect(JSON.stringify(result)).not.toContain('thinking hard');
    expect(result.toolCalls[0].providerOptions).toEqual({ google: { thoughtSignature: 'ts' } });
  });
});
