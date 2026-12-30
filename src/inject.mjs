// inject.mjs —— 会话注入的节流：首轮整块常驻记忆，之后每条消息只注入「没见过」的命中
// 学自 dsh-meow-memory（inject.ts）：已注入的 id 记在 .dsh-meow/sessions/<id>.json，注入过不重复；
// 上下文压缩（reset）后释放已见，让它能重新被召回到。
import fs from 'node:fs';
import path from 'node:path';
import { recall } from './recall.mjs';

export function loadSeen(file) {
  try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(a) ? a.map(Number).filter(Boolean) : []; } catch { return []; }
}
export function saveSeen(file, ids) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify([...new Set(ids)]), 'utf8'); } catch {}
}

/**
 * 用法：
 *   const inj = createSessionInjector(db, { sessionKey: 'qq:123', seenFile: './.seen/qq-123.json' });
 *   const block = inj.longTerm();              // 首轮：整块常驻（pinned / core）
 *   const r = await inj.onMessage('H3 报错');   // 之后每条：只给没见过的命中
 *   inj.reset();                               // 上下文压缩后：释放已见
 */
export function createSessionInjector(db, opts = {}) {
  const key = String(opts.sessionKey || '');
  const seenFile = opts.seenFile || null;
  const logPath = opts.logPath;
  const mode = opts.mode || 'kw';
  const limit = opts.limit ?? 3;
  const seen = new Set(seenFile ? loadSeen(seenFile) : []);

  return {
    longTerm() {
      const rows = db.prepare("SELECT id, text FROM facts WHERE valid_to IS NULL AND (pinned = 1 OR tier = 'core') ORDER BY id").all();
      const fresh = rows.filter((r) => !seen.has(r.id));
      for (const r of fresh) seen.add(r.id);
      if (seenFile) saveSeen(seenFile, [...seen]);
      return fresh.length ? '【长期记忆·常驻】\n' + fresh.map((r) => '· ' + String(r.text).replace(/\s+/g, ' ').slice(0, 120)).join('\n') : '';
    },
    async onMessage(query) {
      const r = await recall(db, query, { limit, sessionKey: key, logPath, mode });
      const fresh = (r.hits || []).filter((h) => !seen.has(h.id));
      for (const h of fresh) seen.add(h.id);
      if (fresh.length && seenFile) saveSeen(seenFile, [...seen]);
      return {
        text: fresh.length ? '【记忆·可能相关（供参考）】\n' + fresh.map((h) => '· ' + String(h.text).replace(/\s+/g, ' ').slice(0, 120)).join('\n') : '',
        ids: fresh.map((h) => h.id),
      };
    },
    reset() { seen.clear(); if (seenFile) saveSeen(seenFile, []); },
    seenIds() { return [...seen]; },
  };
}
