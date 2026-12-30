// llm.mjs —— 给 reflect/retrospect 用的「问一次模型」小工具
// 优先用本机 Strata（OpenAI 兼容 /v1/chat/completions，8080 上有 35B 就用）；不在就退回 Ollama 的 /api/generate。
// 两样都没有就抛错，调用方自己决定要不要吞。

export const STRATA_URL = process.env.STRATA_URL || 'http://127.0.0.1:8080';
export const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
export const OLLAMA_MODEL = process.env.WHALE_LLM_MODEL || 'qwen3:14b';

export async function askLLM(prompt, opts = {}) {
  const strata = opts.strataUrl || STRATA_URL;
  const ollama = opts.ollamaUrl || OLLAMA_URL;
  const timeout = opts.timeoutMs || 180000;
  // 1) Strata
  try {
    const m = await fetch(strata + '/v1/models', { signal: AbortSignal.timeout(1500) });
    if (m.ok) {
      const r = await fetch(strata + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen', messages: [{ role: 'user', content: prompt }], max_tokens: opts.maxTokens || 500, temperature: 0.4, chat_template_kwargs: { enable_thinking: false } }),
        signal: AbortSignal.timeout(timeout),
      });
      const j = await r.json();
      const text = String(j?.choices?.[0]?.message?.content || '').trim();
      if (text) return { text, engine: 'strata' };
    }
  } catch {}
  // 2) Ollama
  const r = await fetch(ollama + '/api/generate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: opts.ollamaModel || OLLAMA_MODEL, prompt, stream: false, think: false, options: { temperature: 0.4, num_predict: opts.maxTokens || 400 } }),
    signal: AbortSignal.timeout(timeout),
  });
  const j = await r.json();
  const text = String(j.response || '').trim();
  if (!text) throw new Error('模型没返回');
  return { text, engine: 'ollama:' + (opts.ollamaModel || OLLAMA_MODEL) };
}

/** 从模型回复里抠 JSON 数组；抠不到给 []。 */
export function parseJsonArray(text) {
  try { const m = String(text || '').match(/\[[\s\S]*\]/); const a = JSON.parse(m ? m[0] : text); return Array.isArray(a) ? a : []; } catch { return []; }
}

export function bigrams(s) { const t = String(s || '').replace(/\s+/g, ''); const o = new Set(); for (let i = 0; i < t.length - 1; i++) o.add(t.slice(i, i + 2)); return o; }
export function similarity(a, b) { const A = bigrams(a), B = bigrams(b); let n = 0; for (const x of A) if (B.has(x)) n++; return (2 * n) / (A.size + B.size || 1); }
