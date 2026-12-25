import { describe, expect, it, vi } from 'vitest';
import { SHARED_AI } from '../_shared/config.ts';
import { cloudflare, estimateChars, estimateNeurons, UpstreamError } from './cloudflare.ts';

const TOKEN = 'test-token-not-real';
const ok = (result: unknown) => new Response(JSON.stringify({ result, success: true, errors: [] }), { status: 200 });
const fail = (status: number, code?: number) => new Response(
  JSON.stringify({ result: null, success: false, errors: code ? [{ code, message: 'secret body ' + TOKEN }] : [] }), { status });
const vector = (n: number = SHARED_AI.embedDims) => Array.from({ length: n }, () => 0.1);

function client(respond: () => Response | Promise<Response>, chatModel?: string) {
  const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respond());
  return { ai: cloudflare({ accountId: 'acc', token: TOKEN, fetchImpl, chatModel }), fetchImpl };
}
const ask = { system: 's'.repeat(300), prompt: 'p'.repeat(300), maxTokens: 200, timeoutMs: 1000 };
const sent = (f: ReturnType<typeof client>['fetchImpl']) => JSON.parse(f.mock.calls[0][1]!.body as string);

async function caught(p: Promise<unknown>): Promise<UpstreamError> {
  const e = await p.then(() => { throw new Error('expected a failure'); }, (x) => x);
  expect(e).toBeInstanceOf(UpstreamError);
  expect(String(e.message) + String(e.stack) + JSON.stringify(e)).not.toContain(TOKEN);
  expect(e.message).not.toContain('secret body');
  expect(e.cause).toBeUndefined();
  return e;
}

describe('estimateNeurons', () => {
  it('prices input at about 3 characters a token, plus the output allowance', () => {
    expect(estimateNeurons(SHARED_AI.chatModel, 3_000_000, 1_000_000)).toBeCloseTo(1542 + 10158);
    expect(estimateNeurons(SHARED_AI.embedModel, 3000, 0)).toBeCloseTo(0.154);
  });

  it('assumes the dearest rate for an unknown model', () => {
    expect(estimateNeurons('@cf/unknown', 3_000_000, 1_000_000)).toBeCloseTo(5500 + 36400);
  });
});

describe('estimateChars', () => {
  it('counts ASCII as characters and anything else as a whole token', () => {
    expect(estimateChars('abc def\n')).toBe(8);
    expect(estimateChars('料理のレシピ')).toBe(18);
    expect(estimateChars('وصفة')).toBe(12);
    expect(estimateChars('a🍜')).toBe(4);
  });

  it('raises the estimate for a reply without usage', async () => {
    const chat = await client(() => ok({ response: 'x' })).ai.chat({ ...ask, system: '', prompt: '料'.repeat(300) });
    expect(chat.neurons).toBeCloseTo(estimateNeurons(SHARED_AI.chatModel, 900, 200));
    const embed = await client(() => ok({ data: [{ embedding: vector() }] })).ai.embed(['料'.repeat(300)], 1000);
    expect(embed.neurons).toBeCloseTo(estimateNeurons(SHARED_AI.embedModel, 900, 0));
  });
});

describe('chat', () => {
  it('posts the messages to the model with the token', async () => {
    const { ai, fetchImpl } = client(() => ok({ response: 'hi' }));
    await ai.chat(ask);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc/ai/run/' + SHARED_AI.chatModel);
    expect(init!.method).toBe('POST');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer ' + TOKEN);
    expect(sent(fetchImpl)).toEqual({ messages: [{ role: 'system', content: ask.system }, { role: 'user', content: ask.prompt }], max_tokens: 200, temperature: 0 });
  });

  it('turns thinking off for GLM only', async () => {
    const glm = client(() => ok({ response: 'hi' }), '@cf/zai-org/glm-4.7-flash');
    await glm.ai.chat(ask);
    expect(sent(glm.fetchImpl).chat_template_kwargs).toEqual({ enable_thinking: false });
    const llama = client(() => ok({ response: 'hi' }), '@cf/meta/llama-3.1-8b-instruct-fp8-fast');
    await llama.ai.chat(ask);
    expect(sent(llama.fetchImpl)).not.toHaveProperty('chat_template_kwargs');
  });

  it.each([
    ['choices', { choices: [{ message: { content: 'hello' } }] }, 'hello'],
    ['response', { response: 'hello' }, 'hello'],
    ['an already parsed response', { response: { folder_id: 1 } }, '{"folder_id":1}'],
  ])('reads the %s shape', async (_, result, want) => {
    expect((await client(() => ok(result)).ai.chat(ask)).text).toBe(want);
  });

  it('uses usage when present and the estimate otherwise', async () => {
    const used = await client(() => ok({ response: 'x', usage: { prompt_tokens: 1000, completion_tokens: 100 } })).ai.chat(ask);
    expect(used.neurons).toBeCloseTo((1000 * 1542 + 100 * 10158) / 1e6);
    const guessed = await client(() => ok({ response: 'x' })).ai.chat(ask);
    expect(guessed.neurons).toBeCloseTo(estimateNeurons(SHARED_AI.chatModel, 600, 200));
  });

  it.each([
    [429, 3036, 'quota'], [429, 3040, 'busy'], [429, undefined, 'busy'], [500, undefined, 'unavailable'], [503, 3040, 'busy'],
    [408, 3007, 'timeout'], [401, 10000, 'not_configured'], [403, undefined, 'not_configured'], [404, 7003, 'not_configured'],
    [400, 5006, 'bad_input'], [400, 5004, 'bad_input'], [413, 3006, 'bad_input'], [413, undefined, 'bad_input'], [422, undefined, 'bad_input'],
    [400, 5007, 'not_configured'], [400, 3003, 'not_configured'], [400, 5028, 'not_configured'],
    [405, undefined, 'not_configured'], [410, undefined, 'not_configured'],
  ])('maps %s with code %s to %s', async (status, code, want) => {
    expect((await caught(client(() => fail(status, code)).ai.chat(ask))).code).toBe(want);
  });

  it('handles a failure page that is not JSON', async () => {
    expect((await caught(client(() => new Response('<html>' + TOKEN, { status: 502 })).ai.chat(ask))).code).toBe('unavailable');
  });

  it('is unavailable when the network fails', async () => {
    const { ai } = client(() => Promise.reject(new TypeError('fetch failed for Bearer ' + TOKEN)));
    expect((await caught(ai.chat(ask))).code).toBe('unavailable');
  });

  it('gives up after the timeout', async () => {
    const fetchImpl = (_u: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const ai = cloudflare({ accountId: 'acc', token: TOKEN, fetchImpl });
    expect((await caught(ai.chat({ ...ask, timeoutMs: 5 }))).code).toBe('timeout');
  });

  it.each([
    ['no text', () => ok({})],
    ['empty text', () => ok({ choices: [{ message: { content: '' } }] })],
    ['a body that is not JSON', () => new Response('nope', { status: 200 })],
  ])('is bad_output for %s', async (_, respond) => {
    expect((await caught(client(respond).ai.chat(ask))).code).toBe('bad_output');
  });

  it('does not call out without credentials', async () => {
    const fetchImpl = vi.fn();
    const ai = cloudflare({ accountId: '', token: '', fetchImpl });
    expect((await caught(ai.chat(ask))).code).toBe('not_configured');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('embed', () => {
  it('asks for the configured size and returns vectors in order', async () => {
    const a = vector(); const b = vector(); b[0] = 0.5;
    const { ai, fetchImpl } = client(() => ok({ data: [{ embedding: a }, { embedding: b }], usage: { prompt_tokens: 1_000_000 } }));
    expect(await ai.embed(['one', 'two'], 1000)).toEqual({ vectors: [a, b], neurons: 154 });
    expect(fetchImpl.mock.calls[0][0]).toContain('/ai/run/' + SHARED_AI.embedModel);
    expect(sent(fetchImpl)).toEqual({ input: ['one', 'two'], dimensions: 768 });
  });

  it('estimates the cost without usage', async () => {
    const r = await client(() => ok({ data: [{ embedding: vector() }] })).ai.embed(['x'.repeat(300)], 1000);
    expect(r.neurons).toBeCloseTo(estimateNeurons(SHARED_AI.embedModel, 300, 0));
  });

  it.each([
    ['a missing vector', [{ embedding: vector() }]],
    ['a short vector', [{ embedding: vector() }, { embedding: vector(256) }]],
    ['no embedding field', [{ embedding: vector() }, {}]],
    ['a non-number', [{ embedding: vector() }, { embedding: [...vector(767), null] }]],
  ])('is bad_output for %s', async (_, data) => {
    expect((await caught(client(() => ok({ data })).ai.embed(['a', 'b'], 1000))).code).toBe('bad_output');
  });

  it('does nothing for no texts', async () => {
    const { ai, fetchImpl } = client(() => ok({}));
    expect(await ai.embed([], 1000)).toEqual({ vectors: [], neurons: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('SHARED_AI', () => {
  it('holds the agreed limits', () => {
    expect(SHARED_AI.limits).toEqual({
      modelPerDay: 30, modelBurst: 5, modelRefillSeconds: 6, searchesPerDay: 200, embedsPerDay: 500,
      newAccountModelPerDay: 10, newAccountLiveShare: 0.25, liveNeurons: 6000, batchNeurons: 4000, batchLeftoverHourUtc: 20,
    });
    expect(SHARED_AI.vote).toEqual({ count: 8, minSame: 3, minShare: 0.7 });
  });
});
