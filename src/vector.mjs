// vector.mjs —— 可选的向量召回（默认走本地 Ollama 的 /api/embeddings；换服务改 embed 即可）
// 不开向量也能用：v0.1 的 recall 默认 'kw'；要混合召回就 mode:'hybrid'。
import { DatabaseSync } from 'node:sqlite';

export const EMBED_MODEL = process.env.WHALE_EMBED_MODEL || 'qwen3-embedding:8b';
export const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';

export async function embed(text) {
  const r = await fetch(OLLAMA_URL + '/api/embeddings', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, prompt: String(text || '').slice(0, 1200) }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json();
  const v = j.embedding;
  if (!Array.isArray(v) || !v.length) throw new Error('embedding 失败: ' + JSON.stringify(j).slice(0, 120));
  return v;
}

function toBuf(arr) { const f = Float32Array.from(arr); return Buffer.from(f.buffer); }
function h2f(h) { const s = (h & 0x8000) >> 15, e = (h & 0x7c00) >> 10, f = h & 0x03ff; if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024); if (e === 31) return f ? NaN : (s ? -Infinity : Infinity); return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024); }
/** 解码 fact_vec 的 blob：dim*2 字节是 float16（我们线上库为了省地方用半精度），否则按 float32。 */
export function decodeVec(buf, dim) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (dim && b.byteLength === dim * 2) { const u = new Uint16Array(b.buffer, b.byteOffset, dim); const o = new Float32Array(dim); for (let i = 0; i < dim; i++) o[i] = h2f(u[i]); return o; }
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4));
}
function cosine(a, b) { let d = 0, na = 0, nb = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / (Math.sqrt(na) * Math.sqrt(nb) || 1); }

/** 给所有现行事实补向量（已算过的不重算；换模型要重算） */
export async function vectorizeFacts(db, embedFn = embed) {
  let hasModel = false;
  try { hasModel = db.prepare('PRAGMA table_info(fact_vec)').all().some((c) => c.name === 'model'); } catch {}
  const sql = hasModel
    ? 'SELECT f.id, f.text FROM facts f LEFT JOIN fact_vec v ON v.fact_id = f.id AND v.model = ? WHERE f.valid_to IS NULL AND v.fact_id IS NULL'
    : 'SELECT f.id, f.text FROM facts f LEFT JOIN fact_vec v ON v.fact_id = f.id WHERE f.valid_to IS NULL AND v.fact_id IS NULL';
  const rows = hasModel ? db.prepare(sql).all(EMBED_MODEL) : db.prepare(sql).all();
  let n = 0;
  for (const r of rows) {
    let vec;
    try { vec = await embedFn(r.text); } catch { continue; }
    if (hasModel) db.prepare('INSERT OR REPLACE INTO fact_vec(fact_id, vec, dim, model) VALUES(?,?,?,?)').run(r.id, toBuf(vec), vec.length, EMBED_MODEL);
    else db.prepare('INSERT OR REPLACE INTO fact_vec(fact_id, vec, dim) VALUES(?,?,?)').run(r.id, toBuf(vec), vec.length);
    n++;
  }
  return n;
}

export function searchVector(db, qv, limit = 5) {
  let cols = [];
  try { cols = db.prepare('PRAGMA table_info(fact_vec)').all().map((c) => c.name); } catch {}
  if (!cols.includes('vec')) return [];
  const where = cols.includes('model') ? ' AND v.model = ?' : '';
  const rows = db.prepare('SELECT f.id, f.type, f.text, f.importance, f.tier, f.pinned, f.created_at, v.vec, v.dim FROM fact_vec v JOIN facts f ON f.id = v.fact_id WHERE f.valid_to IS NULL' + where).all(...(where ? [EMBED_MODEL] : []));
  const hits = [];
  for (const r of rows) { hits.push({ id: r.id, type: r.type, text: r.text, importance: r.importance, score: cosine(qv, decodeVec(r.vec, r.dim)) }); }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

/** 倒数排名融合：score(id) = Σ 1/(k + rank)。两路各取前 N。 */
export function rrf(lists, k = 60) {
  const m = new Map();
  for (const list of lists) list.forEach((h, i) => m.set(h.id, (m.get(h.id) || 0) + 1 / (k + i + 1)));
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([id, score]) => ({ id, score }));
}
