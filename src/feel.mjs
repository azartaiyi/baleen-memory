// feel.mjs —— 感受层：事实记「是什么」，这里记「当时什么滋味」
// 用法：node src/feel.mjs --db ./mem.db --mood 0.6 --energy 0.4 --note "被夸了，心里飘" --tags 被夸,开心
export function recordFeel(db, f, now = Date.now()) {
  const r = db.prepare('INSERT INTO feels(ts, mood, energy, note, tags) VALUES(?,?,?,?,?)').run(Number(now), f.mood ?? null, f.energy ?? null, String(f.note || '').slice(0, 300), Array.isArray(f.tags) ? f.tags.join(',') : String(f.tags || ''));
  return Number(r.lastInsertRowid);
}

export function recentFeels(db, n = 6) {
  return db.prepare('SELECT id, ts, mood, energy, note, tags FROM feels ORDER BY ts DESC LIMIT ?').all(Math.max(1, Number(n) || 6)).reverse();
}

// 给 reflect 的素材：最近 N 条感受的「一句为什么」
export function feelNotes(db, n = 6) {
  return recentFeels(db, n).map((f) => String(f.note || '').slice(0, 80)).filter(Boolean);
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/feel.mjs')) {
  const { openDb } = await import('./store.mjs');
  const args = process.argv.slice(2);
  const get = (n, d = '') => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
  const db = openDb(get('db', './mem.db'));
  const id = recordFeel(db, { mood: Number(get('mood', '0.5')), energy: Number(get('energy', '0.5')), note: get('note', ''), tags: get('tags', '').split(',').filter(Boolean) });
  console.log('已记下感受 #' + id);
}
