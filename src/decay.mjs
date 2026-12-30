// decay.mjs —— 置信度衰减 + 软退场
// 算法借自 agentmemory（src/functions/lessons.ts 的 decayLesson / reinforceLesson）：
//   · confidence 初始 0.5；decayRate = 0.05 / 周，线性衰减；不足 1 周不动
//   · baseline = max(created_at, last_reinforced_at, last_decayed_at)
//   · confidence <= 0.1 且从未被巩固(reinforcements === 0) → 软删（valid_to）
//   · 被认可一次：confidence += 0.1*(1-confidence)，reinforcements+1（见 feedback.mjs）
// 我们加的保护：规则/偏好/关系/决定/边界、pinned、core、importance>=4、有 expire_at 的都不自动衰减。
// 用法：node src/decay.mjs --db ./mem.db [--apply]
import { openDb } from './store.mjs';

export const WEEK = 7 * 86400000;
export const DECAY_RATE = 0.05;
export const MIN_CONF = 0.05;
export const RETIRE_AT = 0.1;
const BASE_TYPES = new Set(['规则', '偏好', '关系', '决定', '边界']);
const RISKY = /(身份|人设|边界|核心|锚|规则|名字|主人)/;

export function isDecayEligible(f) {
  if (Number(f.pinned) === 1) return false;
  if (String(f.tier || '') === 'core') return false;
  if (Number(f.importance ?? 3) >= 4) return false;
  if (String(f.type || '') === 'boundary') return false;
  if (BASE_TYPES.has(String(f.type || ''))) return false;
  if (f.expire_at) return false;
  if (RISKY.test(String(f.type || '') + String(f.text || ''))) return false;
  return true;
}

export function decayFacts(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const apply = !!opts.apply;
  const rows = db.prepare('SELECT id, type, text, tier, importance, pinned, expire_at, created_at, confidence, reinforcements, last_reinforced_at, last_decayed_at FROM facts WHERE valid_to IS NULL').all();
  const events = [];
  for (const r of rows) {
    if (!isDecayEligible(r)) continue;
    const baseline = Math.max(Number(r.created_at || 0), Number(r.last_reinforced_at || 0), Number(r.last_decayed_at || 0));
    const weeks = (now - baseline) / WEEK;
    if (weeks < 1) continue;
    const conf = Number(r.confidence ?? 0.5);
    const newConf = Math.max(MIN_CONF, conf - DECAY_RATE * weeks);
    const retire = newConf <= RETIRE_AT && Number(r.reinforcements || 0) === 0;
    events.push({ id: r.id, weeks: +weeks.toFixed(2), before: conf, after: +newConf.toFixed(3), retire, text: String(r.text || '').slice(0, 40) });
    if (apply) {
      if (retire) {
        db.prepare('UPDATE facts SET confidence=?, last_decayed_at=?, valid_to=?, updated_at=? WHERE id=?').run(newConf, now, now, now, r.id);
        db.prepare('INSERT INTO fact_audit(fact_id, op, old_json, new_json, reason, source, created_at) VALUES(?,?,?,?,?,?,?)').run(r.id, 'decay-retire', JSON.stringify({ confidence: conf }), JSON.stringify({ confidence: newConf, valid_to: now }), 'confidence decay', 'decay', now);
      } else {
        db.prepare('UPDATE facts SET confidence=?, last_decayed_at=?, updated_at=? WHERE id=?').run(newConf, now, now, r.id);
        db.prepare('INSERT INTO fact_audit(fact_id, op, old_json, new_json, reason, source, created_at) VALUES(?,?,?,?,?,?,?)').run(r.id, 'decay-confidence', JSON.stringify({ confidence: conf }), JSON.stringify({ confidence: newConf }), 'confidence decay', 'decay', now);
      }
    }
  }
  return events;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/decay.mjs')) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--db');
  const dbPath = i >= 0 ? args[i + 1] : './mem.db';
  const apply = args.includes('--apply');
  const db = openDb(dbPath);
  const events = decayFacts(db, { apply });
  console.log(`衰减事件 ${events.length} 条，拟退场 ${events.filter((e) => e.retire).length} 条${apply ? '（已写入）' : '（dry-run）'}`);
  for (const e of events.slice(0, 20)) console.log(`  #${e.id} ${e.weeks}周 ${e.before} → ${e.after}${e.retire ? ' → 退场' : ''}  ${e.text}`);
}
