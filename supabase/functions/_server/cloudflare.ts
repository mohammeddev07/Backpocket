// Server-only Workers AI REST client. Errors carry a code and fixed text:
// never the response body, the token or anything from a link.

import { SHARED_AI } from '../_shared/config.ts';

export type UpstreamCode = 'quota' | 'busy' | 'timeout' | 'unavailable' | 'bad_output' | 'bad_input' | 'not_configured';

const MESSAGES: Record<UpstreamCode, string> = {
  quota: 'Workers AI daily allowance is used up.',
  busy: 'Workers AI is busy.',
  timeout: 'Workers AI took too long.',
  unavailable: 'Workers AI is unavailable.',
  bad_output: 'Workers AI returned an unusable reply.',
  bad_input: 'Workers AI could not take this text.',
  not_configured: 'Workers AI is not set up.',
};

export class UpstreamError extends Error {
  code: UpstreamCode;
  /** For 'quota': when the allowance is back. Set by metered. */
  resetAt?: string;
  // No parameter property: scripts/ai-eval.ts loads this with plain Node.
  constructor(code: UpstreamCode) {
    super(MESSAGES[code]);
    this.name = 'UpstreamError';
    this.code = code;
  }
}

export interface Upstream {
  chat(o: { system: string; prompt: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; neurons: number }>;
  embed(texts: string[], timeoutMs: number): Promise<{ vectors: number[][]; neurons: number }>;
}

/** Length for estimateNeurons: CJK, Arabic and the like run nearer a token each, so they count as 3. */
export function estimateChars(text: string): number {
  let n = 0;
  for (const c of text) n += c > '\x7f' ? 3 : 1;
  return n;
}

/** About 3 characters a token: on the high side for English, so budgets err safe. */
export function estimateNeurons(model: string, inputChars: number, maxOutputTokens: number): number {
  const rates = Object.values(SHARED_AI.neuronsPerMillion);
  const rate = SHARED_AI.neuronsPerMillion[model]
    ?? { in: Math.max(...rates.map((r) => r.in)), out: Math.max(...rates.map((r) => r.out)) };
  return (Math.ceil(inputChars / 3) * rate.in + maxOutputTokens * rate.out) / 1e6;
}

/** Neurons from the reply's token counts, when it has them. */
function used(model: string, usage: unknown): number | null {
  const u = (usage || {}) as { prompt_tokens?: unknown; completion_tokens?: unknown };
  const rate = SHARED_AI.neuronsPerMillion[model];
  if (!rate || typeof u.prompt_tokens !== 'number') return null;
  const out = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
  return (u.prompt_tokens * rate.in + out * rate.out) / 1e6;
}

/** No such model (retired or misspelled), an incomplete request, a model we may not use: ours to repair. */
const OUR_MISTAKE = [5007, 3003, 5028];

function failureCode(status: number, body: unknown): UpstreamCode {
  const errors = (body as { errors?: Array<{ code?: number }> } | null)?.errors;
  const codes = Array.isArray(errors) ? errors.map((e) => e?.code) : [];
  if (codes.includes(3036)) return 'quota';
  if (codes.includes(3040) || status === 429) return 'busy';
  if (status === 408) return 'timeout';
  if (codes.some((c) => c !== undefined && OUR_MISTAKE.includes(c))) return 'not_configured';
  // The text itself, not an outage.
  if (status === 400 || status === 413 || status === 422) return 'bad_input';
  // 404 is a wrong account id or model name.
  if ([401, 403, 404, 405, 410].includes(status)) return 'not_configured';
  return 'unavailable';
}

export function cloudflare(o: { accountId: string; token: string; fetchImpl?: typeof fetch; chatModel?: string }): Upstream {
  const chatModel = o.chatModel || SHARED_AI.chatModel;

  async function run(model: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!o.accountId || !o.token) throw new UpstreamError('not_configured');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await (o.fetchImpl || fetch)(`https://api.cloudflare.com/client/v4/accounts/${o.accountId}/ai/run/${model}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + o.token },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch {
      throw new UpstreamError(ctrl.signal.aborted ? 'timeout' : 'unavailable');
    } finally {
      clearTimeout(timer);
    }
    let data: { result?: unknown; success?: boolean } | null = null;
    try { data = JSON.parse(text); } catch { /* judged by status below */ }
    if (!res.ok || data?.success === false) throw new UpstreamError(failureCode(res.status, data));
    if (!data?.result || typeof data.result !== 'object') throw new UpstreamError('bad_output');
    return data.result as Record<string, unknown>;
  }

  return {
    async chat({ system, prompt, maxTokens, timeoutMs }) {
      const result = await run(chatModel, {
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0,
        // GLM thinks by default, which costs output tokens.
        ...(chatModel.includes('/glm-') ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      }, timeoutMs) as { choices?: Array<{ message?: { content?: unknown } }>; response?: unknown; usage?: unknown };
      const reply = result.choices?.[0]?.message?.content ?? result.response;
      // Some models hand back JSON already parsed.
      const text = reply && typeof reply === 'object' ? JSON.stringify(reply) : reply;
      if (typeof text !== 'string' || !text) throw new UpstreamError('bad_output');
      return { text, neurons: used(chatModel, result.usage) ?? estimateNeurons(chatModel, estimateChars(system + prompt), maxTokens) };
    },

    async embed(texts, timeoutMs) {
      if (!texts.length) return { vectors: [], neurons: 0 };
      const model = SHARED_AI.embedModel;
      const result = await run(model, { input: texts, dimensions: SHARED_AI.embedDims }, timeoutMs) as {
        data?: Array<{ embedding?: unknown }>; usage?: unknown;
      };
      const vectors = Array.isArray(result.data) ? result.data.map((d) => d?.embedding) : [];
      const whole = (v: unknown): v is number[] => Array.isArray(v) && v.length === SHARED_AI.embedDims && v.every((x) => Number.isFinite(x));
      if (vectors.length !== texts.length || !vectors.every(whole)) throw new UpstreamError('bad_output');
      return { vectors, neurons: used(model, result.usage) ?? estimateNeurons(model, estimateChars(texts.join('')), 0) };
    },
  };
}
