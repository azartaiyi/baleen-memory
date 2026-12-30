// feedback.mjs —— 强信号反馈：主人明确说「不对/记错了」或「对呀/没错」才动分
// 只认【同一会话、10 分钟内、最近一条带 ids 的召回】；同一次召回只记一次；长句/含糊一律不动。
// 认可 = 巩固（confidence += 0.1*(1-confidence)，reinforcements+1，借 agentmemory 的 reinforceLesson 公式）
// 否定 = 扣分（weight*0.9、use_score-0.2、importance-1、confidence-0.2）
import fs from 'node:fs';

const NEG = /(不对|不是这样|不是这个|说错了|记错了|记错|搞错|错了|早改了|改过了|说反了|才不是|没有这回事|哪有)/;
const POS = /^(对|对啊|对的|对呀|对头|对了|没错|是的|嗯对|就是这样|说得对|说得没错|确实|是这么回事|正确)[。！!.~～\s]*$/;

export function classifySignal(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 48) return null;
  if (NEG.test(t)) return t.length <= 20 ? 'negative' : null;
  return t.length <= 14 && POS.test(t) ? 'positive' : null;
}

export function recordStrongFeedback(db, text, opts = {}) {
  const t = String(text || '').trim();
  const kind = classifySignal(t);
  if (!kind) return null;
  const now = opts.now ?? Date.now();
  const recallLog = opts.recallLog ?? process.env.WHALE_RECALL_LOG ?? 'recall-log.jsonl';
  const fbLog = opts.feedbackLog ?? process.env.WHALE_FEEDBACK_LOG ?? 'recall-feedback.jsonl';
  const key = opts.key || '';

  // 1) 找回最近一条 10 分钟内、带 ids、同一 key 的召回
  let rec = null;
  try {
    const tail = fs.readFileSync(recallLog, 'utf8').trim().split('\n').slice(-80);
    for (let i = tail.length - 1; i >= 0; i--) {
      let r; try { r = JSON.parse(tail[i]); } catch { continue; }
      if (!(Array.isArray(r.ids) && r.ids.length) || now - r.ts > 10 * 60 * 1000) continue;
      if (key && (!r.key || r.key !== key)) continue;
      rec = r; break;
    }
  } catch {}
  if (!rec) return null;

  // 2) 同一次召回只反馈一次
  try {
    for (const ln of fs.readFileSync(fbLog, 'utf8').trim().split('\n').slice(-50)) {
      try { if (JSON.parse(ln).recall_ts === rec.ts) return null; } catch {}
    }
  } catch {}

  const ids = [...new Set(rec.ids)].slice(0, 4);
  const out = { ts: now, kind, text: t.slice(0, 60), key, recall_ts: rec.ts, ids, changes: [] };
  if (opts.dry) return out;

  for (const id of ids) {
    const f = db.prepare('SELECT id, weight, importance, pinned, tier, use_ok, use_bad, use_score, confidence, reinforcements FROM facts WHERE id = ?').get(id);
    if (!f) continue;
    // 底线：钉住 / core 的底色记忆不参与加减分
    if (Number(f.pinned) === 1 || String(f.tier || '') === 'core') continue;
    let w = Number(f.weight ?? 1), imp = Number(f.importance ?? 3), ok = Number(f.use_ok ?? 0), bad = Number(f.use_bad ?? 0), score = Number(f.use_score ?? 0), c = Number(f.confidence ?? 0.5);
    if (kind === 'positive') {
      w = Math.min(1.5, w + 0.05); ok += 1; score = Math.min(1, score + 0.1);
      c = Math.min(1, c + 0.1 * (1 - c));
      db.prepare('UPDATE facts SET weight=?, use_ok=?, use_score=?, confidence=?, reinforcements=COALESCE(reinforcements,0)+1, last_reinforced_at=? WHERE id=?').run(w, ok, score, +c.toFixed(4), now, id);
    } else {
      w = Math.max(0.2, w * 0.9); bad += 1; score = Math.max(-1, score - 0.2); imp = Math.max(2, imp - 1);
      c = Math.max(0.05, c - 0.2);
      db.prepare('UPDATE facts SET weight=?, importance=?, use_bad=?, use_score=?, confidence=? WHERE id=?').run(w, imp, bad, score, +c.toFixed(4), id);
    }
    db.prepare('INSERT INTO fact_audit(fact_id, op, old_json, new_json, reason, source, created_at) VALUES(?,?,?,?,?,?,?)').run(id, 'feedback-' + kind, JSON.stringify({ weight: f.weight, importance: f.importance, confidence: f.confidence }), JSON.stringify({ weight: w, importance: imp, confidence: +c.toFixed(4) }), 'strong signal: ' + t.slice(0, 40), 'feedback', now);
    out.changes.push({ id, use_ok: ok, use_bad: bad, use_score: score, confidence: +c.toFixed(4) });
  }
  try { fs.appendFileSync(fbLog, JSON.stringify(out) + '\n'); } catch {}
  return out;
}
