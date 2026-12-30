// store.mjs —— 事实存储 + 关键词检索（v0.1 最小实现，不依赖任何外部服务）
// 想换成向量检索：见 README「召回」一节；接口保持 searchFacts(db, query, limit) 即可。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = fs.readFileSync(path.join(HERE, 'schema.sql'), 'utf8');

export function openDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

const STOP = new Set(['什么', '怎么', '这个', '那个', '我们', '你们', '他们', '一个', '一下', '可以', '是不是', '有没有', '不是', '还是']);

/** 中文：取二字组；英文/数字：整词小写。粗糙但离线可用。 */
export function keywords(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.add(w);
  const cjk = s.replace(/[^\u4e00-\u9fff]+/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    for (let i = 0; i < seg.length - 1; i++) {
      const bg = seg.slice(i, i + 2);
      if (!STOP.has(bg)) out.add(bg);
    }
  }
  return [...out];
}

export function addFact(db, f, now = Date.now()) {
  const r = db.prepare(`INSERT INTO facts (type, text, importance, tier, pinned, weight, created_at, updated_at, valid_from, source, expire_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(String(f.type || '事实'), String(f.text || '').trim(), Number(f.importance ?? 3), String(f.tier || 'normal'), f.pinned ? 1 : 0, Number(f.weight ?? 1.0), now, now, now, String(f.source || 'manual'), f.expire_at ?? null);
  return Number(r.lastInsertRowid);
}

// 2026-12-30 学自 dsh-meow-memory：相关度 × 近期权重（越久没被用过越轻），但
//   · importance >= 3 的豁免
//   · 超级匹配（原始分 ≥ 本轮最高原始分 85%）的豁免
// 「多久没用过」看 last_used，从未用过就退回 created_at（不是看 updated_at）。
export const RECENCY_HALF_DAYS = 30;

export function searchFacts(db, query, limit = 5, now = Date.now()) {
  const tokens = keywords(query);
  if (!tokens.length) return [];
  const rows = db.prepare('SELECT id, type, text, importance, tier, pinned, created_at, last_used, valid_to FROM facts WHERE valid_to IS NULL').all();
  const hits = [];
  for (const r of rows) {
    const t = String(r.text || '').toLowerCase();
    let raw = 0;
    for (const tok of tokens) if (t.includes(tok)) raw += tok.length > 2 ? 1.5 : 1; // 英文词比二字组重一点
    if (raw > 0) hits.push({ ...r, rawScore: raw });
  }
  if (!hits.length) return [];
  const maxRaw = Math.max(...hits.map((h) => h.rawScore));
  for (const h of hits) {
    const exempt = Number(h.importance ?? 3) >= 3 || h.rawScore >= 0.85 * maxRaw;
    const last = Number(h.last_used || 0) || Number(h.created_at || 0);
    const daysIdle = Math.max(0, (now - last) / 86400000);
    const recency = 0.5 + 0.5 * Math.exp(-daysIdle / RECENCY_HALF_DAYS); // 0.5（很旧）→1（刚用过/刚建的）
    h.exempt = exempt;
    h.score = exempt ? h.rawScore : h.rawScore * recency;
  }
  hits.sort((a, b) => b.score - a.score || (b.importance || 0) - (a.importance || 0) || a.id - b.id);
  return hits.slice(0, limit);
}
