// revise.mjs —— 双时态：事实可以修订、可以失效，但不删原文。
// supersede(db, oldId, newId)  旧事实写 valid_to=now、superseded_by=newId
// reviseText(db, oldId, newText) 新写一条（source 标 revised），再把旧的那条 supersede 掉
export function supersede(db, oldId, newId, opts = {}) {
  const now = opts.now ?? Date.now();
  const old = db.prepare('SELECT id, valid_to FROM facts WHERE id = ?').get(oldId);
  if (!old) return { ok: false, err: '旧事实不存在' };
  if (old.valid_to) return { ok: false, err: '旧事实已经失效过了' };
  if (Number(oldId) === Number(newId)) return { ok: false, err: '不能自己替代自己' };
  db.prepare('UPDATE facts SET valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ?').run(now, newId, now, oldId);
  db.prepare('INSERT INTO fact_audit(fact_id, op, old_json, new_json, reason, source, created_at) VALUES(?,?,?,?,?,?,?)').run(oldId, 'superseded', JSON.stringify({ valid_to: null }), JSON.stringify({ valid_to: now, superseded_by: newId }), opts.reason || '被新事实替代', 'revise', now);
  return { ok: true, oldId: Number(oldId), newId: Number(newId), valid_to: now };
}

export function reviseText(db, oldId, newText, opts = {}) {
  const now = opts.now ?? Date.now();
  const old = db.prepare('SELECT id, type, importance, source, valid_to FROM facts WHERE id = ?').get(oldId);
  if (!old) return { ok: false, err: '旧事实不存在' };
  if (old.valid_to) return { ok: false, err: '旧事实已经失效过了' };
  const t = String(newText || '').trim();
  if (t.length < 2) return { ok: false, err: '新文本太短' };
  const r = db.prepare('INSERT INTO facts(type, text, importance, tier, pinned, weight, created_at, updated_at, valid_from, source, confidence) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(old.type, t, old.importance ?? 3, 'normal', 0, 1.0, now, now, now, 'revised', 0.6);
  const newId = Number(r.lastInsertRowid);
  const s = supersede(db, oldId, newId, { now, reason: opts.reason || '文字修订' });
  return s.ok ? { ok: true, newId, oldId: Number(oldId) } : s;
}

// CLI: node src/revise.mjs --db ./mem.db --old 3 --new "新的说法" [--reason "改口了"]
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/revise.mjs')) {
  const { openDb } = await import('./store.mjs');
  const args = process.argv.slice(2);
  const get = (n, d = '') => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
  const db = openDb(get('db', './mem.db'));
  console.log(JSON.stringify(reviseText(db, Number(get('old')), get('new'), { reason: get('reason', '') }), null, 1));
}
