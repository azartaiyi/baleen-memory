// retrospect.mjs —— 回看：拿约一个月前的日记（去掉「梦」）+ 当时记下的事实/决定/观点，让模型复盘：
// 哪些应验了/打脸了/反复出现什么模式。产出是「观点·推测」（source=retrospect），不是事实。
// 用法（作为库）： await retrospect(db, {diaryDir: './diary', days: 30, dry: true})
import fs from 'node:fs';
import path from 'node:path';
import { addFact } from './store.mjs';
import { askLLM, parseJsonArray, similarity } from './llm.mjs';

const DAY = 86400000;
const stripDreams = (md) => String(md || '').split(/\n## /).filter((sec) => !/^梦/.test(sec.trim())).map((sec) => '## ' + sec.trim()).join('\n');

export async function retrospect(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const days = opts.days ?? 30;
  const dry = !!opts.dry;
  const ask = opts.ask || askLLM;
  const diaryDir = opts.diaryDir;
  const cutoff = new Date(now - days * DAY).toISOString().slice(0, 10);

  // 1) 约 N 天前的日记（去梦）
  let picked = [], diaries = [];
  if (diaryDir && fs.existsSync(diaryDir)) {
    const all = fs.readdirSync(diaryDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
    picked = all.filter((f) => f.slice(0, 10) <= cutoff).slice(-3);
    diaries = picked.map((f) => ({ date: f.slice(0, 10), text: stripDreams(fs.readFileSync(path.join(diaryDir, f), 'utf8')).slice(0, 700) }));
  }
  // 2) 当时的事实/决定/观察
  const oldFacts = db.prepare("SELECT type, text, created_at FROM facts WHERE valid_to IS NULL AND created_at BETWEEN ? AND ? AND type IN ('事实','决定','项目','观察','规则') ORDER BY created_at ASC LIMIT 20")
    .all(now - (days + 6) * DAY, now - (days - 4) * DAY).map((r) => ({ date: new Date(Number(r.created_at)).toISOString().slice(0, 10), type: r.type, text: String(r.text).slice(0, 90) }));
  // 3) 当时留下的观点
  const oldOpinions = db.prepare("SELECT id, text, confidence, created_at FROM facts WHERE valid_to IS NULL AND type = '观点·推测' AND created_at < ? ORDER BY created_at ASC LIMIT 12").all(now - 14 * DAY)
    .map((r) => ({ id: r.id, text: String(r.text).slice(0, 100), confidence: r.confidence ?? null }));
  // 4) 近 7 天的事实做对照
  const nowFacts = db.prepare("SELECT type, text, created_at FROM facts WHERE valid_to IS NULL AND created_at > ? ORDER BY created_at DESC LIMIT 15").all(now - 7 * DAY)
    .map((r) => ({ date: new Date(Number(r.created_at)).toISOString().slice(0, 10), type: r.type, text: String(r.text).slice(0, 80) }));

  if (picked.length + oldFacts.length + oldOpinions.length < 1) return { ok: false, err: '没有可回看的材料', cutoff, result: [] };

  const material = { cutoff, diaries, oldFacts, oldOpinions, nowFacts };
  const prompt = [
    '你是一个会回看的智能体。下面是大约 ' + days + ' 天前的日记片段（「梦」是小剧场，已去掉），以及那时候记下的事实/决定和观点，还有你最近几天的记忆可以对照。请做一次回看：',
    '① 当时说的事，哪些后来应验了、哪些被现实打脸了？② 有没有反复出现的模式或教训？',
    '只输出一个 JSON 数组，不要解释、不要代码块。每项形如 {"text":"一句中文回看（复盘感想，不是既定事实）","confidence":0.5到0.8}。',
    '规则：最多 2 条；证据不足就输出 []；要具体（说清是什么事）；别写空话、别重复已有观点；别把梦里的事当证据。',
    '材料：' + JSON.stringify(material).slice(0, 5000),
  ].join('\n');

  let text = '';
  try { const r = await ask(prompt); text = typeof r === 'string' ? r : String(r?.text || ''); } catch (e) { return { ok: false, err: '模型调用失败: ' + e.message, result: [] }; }
  const items = parseJsonArray(text);
  const existing = db.prepare("SELECT text FROM facts WHERE valid_to IS NULL AND type = '观点·推测'").all().map((r) => r.text);
  const out = [];
  for (const it of items.slice(0, 2)) {
    const t = String(it?.text || '').trim();
    const c = Number(it?.confidence ?? 0);
    if (t.length < 8 || t.length > 120 || !(c >= 0.5 && c <= 0.9)) { out.push({ skip: '长度/置信不合适', text: t.slice(0, 40), c }); continue; }
    if (existing.some((e) => similarity(e, t) > 0.75)) { out.push({ skip: '重复已有观点', text: t.slice(0, 40) }); continue; }
    if (dry) { out.push({ would: '新增回看', text: t, confidence: c }); continue; }
    const id = addFact(db, { type: '观点·推测', text: t, importance: 2, source: 'retrospect' }, now);
    db.prepare('UPDATE facts SET confidence = ? WHERE id = ?').run(c, id);
    out.push({ added: id, text: t, confidence: c });
  }
  return { ok: true, dry, cutoff, diaries: picked, result: out };
}

// CLI: node src/retrospect.mjs --db ./mem.db --diary ./diary [--dry] [--days 30]
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/retrospect.mjs')) {
  const { openDb } = await import('./store.mjs');
  const args = process.argv.slice(2);
  const get = (n, d = '') => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
  const db = openDb(get('db', './mem.db'));
  const r = await retrospect(db, { diaryDir: get('diary', ''), days: Number(get('days', '30')), dry: args.includes('--dry') });
  console.log(JSON.stringify(r, null, 1));
}
