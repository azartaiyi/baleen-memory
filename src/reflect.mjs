// reflect.mjs —— 反思：从「观察」类事实 + 旧观点里提炼/修正「观点·推测」（不是事实，是推测）
// 用法（作为库）： await reflect(db, {days: 14, dry: true})
// 说明：提示词与输出约定（JSON 数组 [{text, confidence, replaces?}]）沿用我们线上那份；LLM 用 askLLM 注入，方便测试/换模型。
import { addFact } from './store.mjs';
import { askLLM, parseJsonArray, similarity } from './llm.mjs';

export const OPINION_TYPE = '观点·推测';

export async function reflect(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const dry = !!opts.dry;
  const ask = opts.ask || askLLM;
  const obs = db.prepare("SELECT id, text, created_at FROM facts WHERE valid_to IS NULL AND type IN ('观察') ORDER BY created_at DESC LIMIT 25").all();
  const oldOpinions = db.prepare("SELECT id, text, confidence FROM facts WHERE valid_to IS NULL AND type = ? ORDER BY created_at DESC LIMIT 20").all(OPINION_TYPE);
  const material = { observations: obs.map((r) => String(r.text).slice(0, 120)), existingOpinions: oldOpinions.map((r) => ({ id: r.id, text: String(r.text).slice(0, 80) })) };
  if (obs.length + oldOpinions.length < 2) return { ok: false, err: '素材太少，先不反思', material: obs.length + oldOpinions.length, result: [] };

  const prompt = [
    '你是一个会反思的智能体。下面是你最近的观察和已有观点。请做一次反思：从这些材料里提炼或修正「观点/推测」（不是事实，是推测）。',
    '只输出一个 JSON 数组，不要解释、不要代码块。每项形如 {"text":"一句中文观点","confidence":0.5到0.9,"replaces":旧观点id或null}。',
    '规则：最多 3 条；证据不足就输出 []；不要重复已有观点；要具体，别写空话；如果觉得某条旧观点还该修正，就 replaces 它并写修正后的说法。',
    '材料：' + JSON.stringify(material).slice(0, 6000),
  ].join('\n');

  let text = '';
  try { const r = await ask(prompt); text = typeof r === 'string' ? r : String(r?.text || ''); } catch (e) { return { ok: false, err: '模型调用失败: ' + e.message, result: [] }; }
  const items = parseJsonArray(text);
  const out = [];
  for (const it of items.slice(0, 3)) {
    const t = String(it?.text || '').trim();
    const c = Number(it?.confidence ?? 0);
    const rep = it?.replaces != null ? Number(it.replaces) : null;
    if (t.length < 6 || t.length > 120 || !(c >= 0.55 && c <= 0.95)) { out.push({ skip: '低置信/长度不对', text: t.slice(0, 40), c }); continue; }
    if (oldOpinions.some((o) => similarity(o.text, t) > 0.8)) { out.push({ skip: '和已有观点重复', text: t.slice(0, 40) }); continue; }
    if (dry) { out.push({ would: rep ? '修正#' + rep : '新增', text: t, confidence: c }); continue; }
    const id = addFact(db, { type: OPINION_TYPE, text: t, importance: 2, source: 'reflect' }, now);
    db.prepare('UPDATE facts SET confidence = ? WHERE id = ?').run(c, id);
    if (rep && oldOpinions.some((o) => o.id === rep)) {
      db.prepare('UPDATE facts SET valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ?').run(now, id, now, rep);
      db.prepare('INSERT INTO fact_audit(fact_id, op, old_json, new_json, reason, source, created_at) VALUES(?,?,?,?,?,?,?)').run(rep, 'superseded-by-reflect', JSON.stringify({ valid_to: null }), JSON.stringify({ valid_to: now, superseded_by: id }), '新观点修正旧观点', 'reflect', now);
      out.push({ replaced: rep, id, text: t, confidence: c });
    } else out.push({ added: id, text: t, confidence: c });
  }
  return { ok: true, dry, result: out };
}

// CLI: node src/reflect.mjs --db ./mem.db [--dry]
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/reflect.mjs')) {
  const { openDb } = await import('./store.mjs');
  const args = process.argv.slice(2);
  const i = args.indexOf('--db');
  const db = openDb(i >= 0 ? args[i + 1] : './mem.db');
  const r = await reflect(db, { dry: args.includes('--dry') });
  console.log(JSON.stringify(r, null, 1));
}
