// recall.mjs —— 召回一步：给查询 → 拿注入文本 + 【真正命中的 id 列表】
// 关键：不要把 ids 从文本里反查，召回函数自己知道命中了谁。
// mode: 'kw'（默认，离线可用）| 'hybrid'（关键词 + 向量，RRF 融合；需要 Ollama 或自备 embed）
import fs from 'node:fs';
import { searchFacts } from './store.mjs';
import { embed, searchVector, rrf } from './vector.mjs';

export async function recall(db, query, opts = {}) {
  const limit = opts.limit ?? 3;
  const key = String(opts.sessionKey || '');
  const mode = opts.mode || process.env.WHALE_RECALL_MODE || 'kw';
  const logPath = opts.logPath ?? process.env.WHALE_RECALL_LOG ?? 'recall-log.jsonl';

  let hits = searchFacts(db, query, Math.max(limit, 8));
  let kind = 'kw';
  if (mode === 'hybrid') {
    kind = 'hybrid';
    try {
      const qv = await (opts.embedFn || embed)(query);
      const vh = searchVector(db, qv, Math.max(limit, 8));
      if (vh.length) {
        const fused = rrf([hits, vh]).slice(0, limit);
        const byId = new Map();
        for (const h of [...hits, ...vh]) if (!byId.has(h.id)) byId.set(h.id, h);
        hits = fused.map((x) => ({ ...(byId.get(x.id) || {}), id: x.id, rrf: x.score })).filter((h) => h.text);
      }
    } catch { /* 向量那路挂了就退成关键词，不抛错 */ }
    hits = hits.slice(0, limit);
  } else {
    hits = hits.slice(0, limit);
  }

  const ids = hits.map((h) => h.id);
  const text = hits.length ? '【记忆·供参考】\n' + hits.map((h) => '· ' + String(h.text).replace(/\s+/g, ' ').slice(0, 120)).join('\n') : '';
  try {
    fs.appendFileSync(logPath, JSON.stringify({ ts: Date.now(), kind, key, qlen: String(query || '').length, empty: text ? 0 : 1, lines: hits.length, ids }) + '\n');
  } catch {}
  return { text, ids, hits };
}
