// multihop.test.mjs —— 图谱多跳：A—B—C 链上，问句只像 A，PPR 应把答案 C 抬进 top-3 并给出路径
// node --test test/multihop.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, addFact, searchFacts } from '../src/store.mjs';
import { ppr, subgraph, multiHopRecall, buildSemanticEdges } from '../src/graph.mjs';

const now = Date.parse('2026-12-30T18:00:00+08:00');

function chain() {
  const db = openDb(':memory:');
  const a = addFact(db, { type: '事实', text: '显卡设置那次把显存参数改小了', importance: 3 }, now - 3000);
  const b = addFact(db, { type: '事实', text: '后来发现是 RIFE 插帧把锐度吃掉了', importance: 3 }, now - 2000);
  const c = addFact(db, { type: '事实', text: '关掉插帧再用 unsharp 0.25 锐度就回来了', importance: 3 }, now - 1000);
  db.prepare("INSERT INTO edges(src,dst,type,weight,created_at) VALUES(?,?,?,?,?)").run(a, b, 'semantic', 0.8, now);
  db.prepare("INSERT INTO edges(src,dst,type,weight,created_at) VALUES(?,?,?,?,?)").run(b, c, 'semantic', 0.8, now);
  return { db, a, b, c };
}

test('基础检索只命中 A；PPR 重排后 top-3 里带出 C 且带「经…关联」', () => {
  const { db, a, b, c } = chain();
  const base = searchFacts(db, '显存参数怎么改的', 5, now).map((h) => h.id);
  assert.deepEqual(base, [a]);
  const r = multiHopRecall(db, '显存参数怎么改的', { now, limit: 3 });
  assert.equal(r.ids[0], a, '种子本身还在第一');
  assert.ok(r.ids.includes(c), '答案 C 应该被抬进 top-3');
  const hitC = r.hits.find((h) => h.id === c);
  assert.ok(hitC && hitC.vianote && /经 #\d+/.test(hitC.vianote), '非种子命中要带路径说明');
  assert.ok(r.ids.includes(b), '桥也应在');
});

test('PPR 基本性质：种子自己的得分最高；权重集中到连得多的那个邻居', () => {
  const db = openDb(':memory:');
  const nodes = new Set([1, 2, 3]);
  const edges = [{ src: 1, dst: 2, weight: 1 }, { src: 1, dst: 3, weight: 1 }, { src: 3, dst: 4, weight: 1 }];
  nodes.add(4);
  const r = ppr(nodes, edges, new Map([[1, 1]]), { alpha: 0.15, iters: 30 });
  assert.ok(r.get(1) > r.get(2));
  assert.ok(r.get(3) > r.get(2), '3 还连着 4，PageRank 更高');
  assert.ok(r.get(4) > 0, '两跳外的 4 也能收到一点');
});

test('subgraph 最多两跳、不越过 maxNodes', () => {
  const { db, a, c } = chain();
  const g = subgraph(db, [a], { hops: 2, maxNodes: 50 });
  assert.ok(g.nodes.has(c), '2 跳应到达 C');
  const g1 = subgraph(db, [a], { hops: 1, maxNodes: 50 });
  assert.ok(!g1.nodes.has(c), '1 跳不该到 C');
});

test('buildSemanticEdges 需要向量表；没有向量就不加边', () => {
  const db = openDb(':memory:');
  addFact(db, { type: '事实', text: '甲' }, now);
  assert.equal(buildSemanticEdges(db, { now }), 0);
});
