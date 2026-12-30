// conflict.mjs —— 冲突自动失效（设计见 docs/DESIGN-conflict-and-multihop.md 第一节）
// 流程：新事实找候选 → 粗筛 → 小模型判 {contradict|update|duplicate|unrelated} → 置信 ≥0.75 才把旧的软失效。
// 拿不准的（0.5~0.75）只报告不动；底色/钉住/重要度≥4/规则边界/被观点顶 → 只报告。
// 一切可由 fact_audit 的 batch 回滚。默认 dry-run（不写库）。
import fs from 'node:fs';
import { keywords } from './store.mjs';
import { askLLM, parseJsonArray } from './llm.mjs';
import { decodeVec } from './vector.mjs';

const DAY = 86400000;
const RISKY = /(身份|人设|边界|核心|锚|规则|名字|主人)/;
const CUE = /(不|没|别|不再|不是|取消|停用|戒了|改成|换成|以前|原来|现在|后来|改了)/;

export function isProtected(f) {
  if (Number(f.pinned) === 1) return true;
  if (String(f.tier || '') === 'core') return true;
  if (Number(f.importance ?? 3) >= 4) return true;
  if (['规则', '边界', '观点·推测'].includes(String(f.type || ''))) return true;
  if (f.expire_at) return true;
  return RISKY.test(String(f.type || '') + String(f.text || ''));
}

function vecOf(buf) {
  try { const b = buf instanceof Uint8Array ? buf : Buffer.from(buf); return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)); } catch { return null; }
}
function cosine(a, b) { let d = 0, na = 0, nb = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / (Math.sqrt(na) * Math.sqrt(nb) || 1); }

/** 候选：新事实 × 旧事实，按「共享关键词数」或「向量余弦」取 topK。 */
export function findCandidates(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const since = opts.since ?? now - DAY;
  const topK = opts.topK ?? 8;
  const rows = db.prepare('SELECT id, type, text, importance, tier, pinned, expire_at, created_at, valid_to FROM facts WHERE valid_to IS NULL').all();
  const news = rows.filter((r) => Number(r.created_at || 0) >= since);
  let vecs = new Map();
  try { for (const r of db.prepare('SELECT fact_id, vec, dim FROM fact_vec').all()) { const v = decodeVec(r.vec, r.dim); if (v) vecs.set(r.fact_id, v); } } catch {}

  const pairs = [];
  for (const n of news) {
    const nk = new Set(keywords(n.text));
    const candidates = [];
    for (const o of rows) {
      if (o.id === n.id) continue;
      if (Number(o.created_at || 0) >= Number(n.created_at || 0)) continue; // 只跟更早的比
      let overlap = 0; const ok = keywords(o.text); for (const k of ok) if (nk.has(k)) overlap++;
      let cos = null; const nv = vecs.get(n.id), ov = vecs.get(o.id); if (nv && ov) cos = cosine(nv, ov);
      if (cos !== null && !Number.isFinite(cos)) cos = null;
      // 2026-12-30 真库干跑校准：向量余弦在真实短事实上普遍 >0.9（无关的也高），不能单独当门槛；
      // 改成「关键词重叠 ≥2」才算候选，余弦只做排序参考（并修掉 NaN）。
      const related = overlap >= 2;
      if (!related) continue;
      candidates.push({ newId: n.id, oldId: o.id, overlap, cos: cos === null ? null : +cos.toFixed(3), cue: CUE.test(String(n.text)) || CUE.test(String(o.text)), newText: n.text, oldText: o.text });
    }
    candidates.sort((a, b) => (b.overlap - a.overlap) || ((b.cos ?? -1) - (a.cos ?? -1)));   // cue 词太常见（'不'几乎每句都有），只做信息不做排序
    pairs.push(...candidates.slice(0, topK));
  }
  return pairs;
}

export function buildJudgePrompt(oldF, newF) {
  return [
    '你是记忆库的矛盾判定器。下面两条事实，A 是旧的，B 是新的。判断 B 是否让 A 不再准确：',
    '- contradict: 不能同时成立（改口了、说反了、过时了）',
    '- update: B 明确**取代** A——同一件事改了口径/数值/偏好，A 已不再正确',
    '- duplicate: 意思基本重复，且不冲突',
    '- unrelated: 其它一切情况——包括 B 只是 A 的补充/更具体，两者可以同时成立；或者只是同一主题、无关；或者你拿不准',
    '重要：只有 B 让 A 变得不再正确时，才选 contradict 或 update。B 只是补充信息、与 A 可同时成立 → 一律 unrelated。拿不准就 unrelated + 低置信。',
    '只输出一个 JSON 对象，不要解释、不要代码块：{"relation":"contradict|update|duplicate|unrelated","keep":"A|B|both","confidence":0.0到1.0,"reason":"一句话"}',
    'A（旧，' + new Date(Number(oldF.created_at)).toISOString().slice(0, 10) + '）：「' + String(oldF.text).slice(0, 200) + '」',
    'B（新，' + new Date(Number(newF.created_at)).toISOString().slice(0, 10) + '）：「' + String(newF.text).slice(0, 200) + '」',
  ].join('\n');
}

function parseJudge(text) {
  try { const m = String(text || '').match(/\{[\s\S]*\}/); if (!m) return null; return JSON.parse(m[0]); } catch { return null; }
}

/**
 * 检测 + （apply 时）执行。默认只读。
 * @returns {{decisions: Array, applied: number}}
 */
export async function detectConflicts(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const ask = opts.ask || askLLM;
  const apply = !!opts.apply;
  const minConf = opts.minConf ?? 0.75;
  const reviewMin = opts.reviewMin ?? 0.5;
  const logFile = opts.logFile || null;
  const pairs = opts.pairs || findCandidates(db, { now, since: opts.since, topK: opts.topK });
  const decisions = [];
  let applied = 0;
  for (const p of pairs) {
    const oldF = db.prepare('SELECT id, type, text, importance, tier, pinned, expire_at, created_at, valid_to FROM facts WHERE id = ?').get(p.oldId);
    const newF = db.prepare('SELECT id, type, text, importance, tier, pinned, expire_at, created_at, valid_to FROM facts WHERE id = ?').get(p.newId);
    if (!oldF || !newF || oldF.valid_to || newF.valid_to) continue;
    let verdict = null;
    try { const r = await ask(buildJudgePrompt(oldF, newF)); verdict = parseJudge(typeof r === 'string' ? r : r?.text); } catch (e) { decisions.push({ pair: p, error: 'judge failed: ' + e.message }); continue; }
    if (!verdict) { decisions.push({ pair: p, error: 'judge 返回解析不了' }); continue; }
    const relation = String(verdict.relation || 'unrelated');
    const confidence = Number(verdict.confidence ?? 0);
    const d = { newId: p.newId, oldId: p.oldId, relation, confidence, keep: verdict.keep || null, reason: String(verdict.reason || '').slice(0, 120), action: 'none' };
    const contradictory = relation === 'contradict' || relation === 'update';
    if (contradictory && confidence >= reviewMin) {
      if (isProtected(oldF)) { d.action = 'report-protected'; }
      else if (String(verdict.keep || '') !== 'B') { d.action = 'review'; d.reason = (d.reason ? d.reason + '；' : '') + 'keep≠B，不自动动'; } // 只有模型明确说「留新的」才敢把旧的失效
      else if (confidence < minConf) { d.action = 'review'; }
      else { d.action = apply ? 'superseded' : 'would-supersede'; }
    } else if (relation === 'duplicate' && confidence >= minConf) {
      d.action = 'duplicate-report'; // 第一版不自动合并，只报
    }
    if (d.action === 'superseded') {
      db.prepare('UPDATE facts SET valid_to=?, superseded_by=?, updated_at=? WHERE id=?').run(now, p.newId, now, p.oldId);
      db.prepare('INSERT INTO fact_audit(fact_id, op, old_json, new_json, reason, source, created_at) VALUES(?,?,?,?,?,?,?)').run(p.oldId, 'conflict-auto', JSON.stringify({ valid_to: null }), JSON.stringify({ valid_to: now, superseded_by: p.newId }), '冲突自动失效: ' + d.reason, 'conflict', now);
      db.prepare('INSERT INTO edges(src, dst, type, weight, created_at) VALUES(?,?,?,?,?)').run(p.newId, p.oldId, 'supersedes', confidence, now);
      applied++;
    }
    decisions.push(d);
  }
  if (logFile) { try { fs.appendFileSync(logFile, decisions.map((d) => JSON.stringify({ ts: now, ...d })).join('\n') + '\n'); } catch {} }
  return { decisions, applied };
}

/** 按 fact_audit.source='conflict' 的时间批次回滚（简化：传 ts 精确值）。 */
export function rollbackConflict(db, ts) {
  const rows = db.prepare("SELECT fact_id FROM fact_audit WHERE op='conflict-auto' AND created_at = ?").all(ts);
  for (const r of rows) db.prepare('UPDATE facts SET valid_to=NULL, superseded_by=NULL, updated_at=? WHERE id=?').run(Date.now(), r.fact_id);
  return rows.length;
}

// CLI: node src/conflict.mjs --db ./mem.db [--apply] [--since-hours 24]
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/conflict.mjs')) {
  const { openDb } = await import('./store.mjs');
  const args = process.argv.slice(2);
  const get = (n, d = '') => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
  const db = openDb(get('db', './mem.db'));
  const now = Date.now();
  const r = await detectConflicts(db, { now, since: now - Number(get('since-hours', '24')) * 3600000, apply: args.includes('--apply'), logFile: get('log', '') || null });
  console.log(JSON.stringify(r, null, 1));
}
