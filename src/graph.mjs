// graph.mjs —— 图谱多跳：在种子事实的 2 跳子图上跑 Personalized PageRank（设计见 docs/DESIGN-conflict-and-multihop.md 第二节）
// 节点 = facts.id；边在 edges 表（semantic / co / temporal / supersedes）。
import { searchFacts } from './store.mjs';
import { decodeVec } from './vector.mjs';

const DAY = 86400000;

/** 建/更新语义边：把 since 之后的新事实，按向量余弦找 topK 个邻居（≥ threshold）。需要 fact_vec。 */
export function buildSemanticEdges(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const since = opts.since ?? now - 7 * DAY;
  const threshold = opts.threshold ?? 0.65;
  const topK = opts.topK ?? 5;
  const maxDegree = opts.maxDegree ?? 12;
  const rows = db.prepare('SELECT f.id, f.created_at, v.vec, v.dim FROM facts f JOIN fact_vec v ON v.fact_id=f.id WHERE f.valid_to IS NULL').all();
  const cos = (a, b) => { let d = 0, na = 0, nb = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / (Math.sqrt(na) * Math.sqrt(nb) || 1); };
  const vecs = rows.map((r) => ({ id: r.id, created: Number(r.created_at || 0), v: decodeVec(r.vec, r.dim) }));
  const degree = new Map(); for (const e of db.prepare('SELECT src, dst FROM edges').all()) { degree.set(e.src, (degree.get(e.src) || 0) + 1); degree.set(e.dst, (degree.get(e.dst) || 0) + 1); }
  let added = 0;
  for (const n of vecs) {
    if (n.created < since) continue;
    const cand = [];
    for (const o of vecs) { if (o.id === n.id) continue; const c = cos(n.v, o.v); if (c >= threshold) cand.push({ id: o.id, c }); }
    cand.sort((a, b) => b.c - a.c);
    for (const c of cand.slice(0, topK)) {
      if ((degree.get(c.id) || 0) >= maxDegree) continue;
      if (db.prepare('SELECT 1 FROM edges WHERE type = ? AND ((src = ? AND dst = ?) OR (src = ? AND dst = ?))').get('semantic', n.id, c.id, c.id, n.id)) continue;
      db.prepare("INSERT INTO edges(src, dst, type, weight, created_at) VALUES(?,?,?,?,?)").run(n.id, c.id, 'semantic', +c.c.toFixed(4), now);
      degree.set(c.id, (degree.get(c.id) || 0) + 1); added++;
    }
  }
  return added;
}

/** 从种子出发取子图（双向看边，最多 hops 跳、maxNodes 个节点）。 */
export function subgraph(db, seedIds, opts = {}) {
  const hops = opts.hops ?? 2;
  const maxNodes = opts.maxNodes ?? 200;
  const nodes = new Set(seedIds);
  let frontier = new Set(seedIds);
  const edges = [];
  const seenE = new Set();
  for (let h = 0; h < hops && frontier.size; h++) {
    const next = new Set();
    for (const id of frontier) {
      const rows = db.prepare('SELECT id, src, dst, type, weight FROM edges WHERE src = ? OR dst = ?').all(id, id);
      for (const e of rows) {
        if (seenE.has(e.id)) continue; seenE.add(e.id);
        edges.push(e);
        const other = e.src === id ? e.dst : e.src;
        if (!nodes.has(other) && nodes.size < maxNodes) { nodes.add(other); next.add(other); }
      }
    }
    frontier = next;
  }
  return { nodes, edges };
}

/** 纯 PPR：r = α·p + (1−α)·Mᵀ·r；权重按出度行归一化；双向视为无向。返回 Map(id→score)。 */
export function ppr(nodeIds, edges, seeds, opts = {}) {
  const alpha = opts.alpha ?? 0.15;
  const iters = opts.iters ?? 20;
  const hubPower = opts.hubPower ?? 0.3;   // 2026-12-30 校准：度大的节点往外传的时候打折，防 hub 把分数稀释/带偏
  const p = new Map(); let sum = 0; for (const [id, w] of seeds) sum += w;
  for (const [id, w] of seeds) p.set(id, w / (sum || 1));
  const adj = new Map(); for (const id of nodeIds) adj.set(id, new Map());
  for (const e of edges) {
    if (!adj.has(e.src) || !adj.has(e.dst)) continue;
    adj.get(e.src).set(e.dst, (adj.get(e.src).get(e.dst) || 0) + Math.max(1e-6, e.weight));
    adj.get(e.dst).set(e.src, (adj.get(e.dst).get(e.src) || 0) + Math.max(1e-6, e.weight));
  }
  let r = new Map([...nodeIds].map((id) => [id, p.get(id) || 0]));
  for (let it = 0; it < iters; it++) {
    const nr = new Map([...nodeIds].map((id) => [id, alpha * (p.get(id) || 0)]));
    for (const id of nodeIds) {
      const val = r.get(id) || 0; if (!val) continue;
      const nb = adj.get(id); if (!nb.size) continue;
      let out = 0; for (const w of nb.values()) out += w;
      const degSup = 1 / Math.pow(nb.size, hubPower);
      for (const [to, w] of nb) nr.set(to, nr.get(to) + (1 - alpha) * val * w / out * degSup);
    }
    r = nr;
  }
  return r;
}

/**
 * 多跳召回（在关键词基础召回上加 PPR 重排）。
 * 返回 { ids, hits:[{id,text,score,base,rr,vianote}] }；vianote 是给注入文本的「经…关联」提示。
 */
export function multiHopRecall(db, query, opts = {}) {
  const now = opts.now ?? Date.now();
  const alpha = opts.alpha ?? 0.15;
  const beta = opts.beta ?? 0.25;          // 2026-12-30 校准：0.5 → 0.25（PPR 只做轻微重排，别压过基础分）
  const minSeedRatio = opts.minSeedRatio ?? 0.6; // 只有基础分 ≥ 最高分×0.6 的才当种子，低分噪声不进图
  const hubPower = opts.hubPower ?? 0.3;
  const hops = opts.hops ?? 2;
  const maxNodes = opts.maxNodes ?? 200;
  const limit = opts.limit ?? 3;
  const base = searchFacts(db, query, opts.baseK ?? 8, now);
  if (!base.length) return { ids: [], hits: [] };
  const maxBase = Math.max(...base.map((h) => h.score)) || 1;
  // 2026-12-30 第二轮校准（真库 6 题）：
  //   只按分数比例选种子会两难：Q1 第二名起的低分全是噪声（要丢），Q5 的好命中分数也是最高分的一半（要留）。
  //   加上「图上有没有边」这个条件就分开了：噪声往往没边；好命中的那条连着关键邻居。
  //   规则：基础分 ≥ 最高分×0.6 → 种子；或 基础分 ≥ ×0.3 且 度数 ≥ 2（连了至少两条边）→ 种子。
  const strongRatio = opts.strongSeedRatio ?? 0.6;
  const weakRatio = opts.weakSeedRatio ?? 0.3;
  const minWeakDegree = opts.minWeakSeedDegree ?? 2;
  const seeds = new Map();
  for (const h of base) {
    const bs = h.score / maxBase;
    if (bs >= strongRatio - 1e-9) { seeds.set(h.id, Math.max(bs, 0.05)); continue; }
    if (bs >= weakRatio - 1e-9) {
      let deg = 0; try { deg = db.prepare('SELECT count(*) c FROM edges WHERE src = ? OR dst = ?').get(h.id, h.id).c; } catch {}
      if (deg >= minWeakDegree) seeds.set(h.id, Math.max(bs, 0.05));
    }
  }
  if (!seeds.size) seeds.set(base[0].id, 1);
  const { nodes, edges } = subgraph(db, [...seeds.keys()], { hops, maxNodes });
  const rr = ppr(nodes, edges, seeds, { alpha, iters: opts.iters ?? 20, hubPower });
  const maxRR = Math.max(...rr.values()) || 1;
  const baseMap = new Map(base.map((h) => [h.id, h]));
  const hits = [];
  for (const id of nodes) {
    const f = db.prepare('SELECT id, type, text, importance FROM facts WHERE id = ? AND valid_to IS NULL').get(id);
    if (!f) continue;
    const b = baseMap.get(id);
    const bs = b ? Math.max(b.score / maxBase, 0.05) : 0;
    const r = (rr.get(id) || 0) / maxRR;
    // 种子照基础分；非种子只在 PPR 把它抬起来时参与：分 = beta * rr
    const score = b ? bs * (1 + beta * r) : beta * r;
    hits.push({ id, text: f.text, type: f.type, score: +score.toFixed(4), base: !!b, rr: +r.toFixed(4) });
  }
  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, limit);
  // 给非种子命中找一条「经谁关联」：优先从种子或已选命中连过来的一条边
  const picked = new Map(top.map((h) => [h.id, h]));
  for (const h of top) {
    if (h.base) continue;
    const e = edges.find((x) => (x.src === h.id && picked.has(x.dst)) || (x.dst === h.id && picked.has(x.src)));
    if (e) h.vianote = '经 #' + (e.src === h.id ? e.dst : e.src) + '（' + e.type + '）关联';
  }
  return { ids: top.map((h) => h.id), hits: top };
}

// CLI: node src/graph.mjs ppr --db ./mem.db --q "…"  （试跑：打印基础检索与 PPR 重排后的对比）
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/graph.mjs')) {
  const { openDb } = await import('./store.mjs');
  const args = process.argv.slice(2);
  const get = (n, d = '') => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
  const db = openDb(get('db', './mem.db'));
  if (args[0] === 'edges') { console.log('semantic 边新增', buildSemanticEdges(db, { since: Date.now() - Number(get('days', '7')) * DAY }), '条'); }
  else { const q = get('q', ''); console.log('基础：', searchFacts(db, q, 5).map((h) => '#' + h.id + ' ' + String(h.text).slice(0, 30))); const r = multiHopRecall(db, q, { limit: 5 }); console.log('PPR：', r.hits.map((h) => '#' + h.id + '(' + h.score + (h.vianote ? ',' + h.vianote : '') + ') ' + String(h.text).slice(0, 30))); }
}
