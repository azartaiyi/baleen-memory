// combine.test.mjs —— 学自 dsh-meow-memory 的两条：近期权重（高重要/强匹配豁免）+ 已见 id 去重
// node --test test/combine.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, addFact, searchFacts } from '../src/store.mjs';
import { createSessionInjector } from '../src/inject.mjs';

const now = Date.parse('2026-12-30T18:00:00+08:00');
const old = now - 120 * 86400000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baleen-combine-'));

function dbWithFacts() {
  const db = openDb(':memory:');
  // 最高分那条（豁免）；两条同样低分、一新一旧 → 看近期权重
  const top = addFact(db, { type: '事实', text: 'H3 报错 显卡 黑屏 先加 --disable-cuda-graphs', importance: 1 }, now);
  const oldId = addFact(db, { type: '事实', text: 'H3 报错 老记录', importance: 1 }, old);
  const newId = addFact(db, { type: '事实', text: 'H3 报错 新记录', importance: 1 }, now);
  return { db, top, oldId, newId };
}

test('近期权重：同分里刚建的排前；旧的被乘了 0.5~1 的 recency；importance>=3 的豁免', () => {
  const db = openDb(':memory:');
  const top = addFact(db, { type: '事实', text: 'H3 报错 显卡 黑屏 先加 --disable-cuda-graphs', importance: 1 }, now);
  const oldId = addFact(db, { type: '事实', text: 'H3 报错 老记录', importance: 1 }, old);
  const newId = addFact(db, { type: '事实', text: 'H3 报错 新记录', importance: 1 }, now);
  const hits = searchFacts(db, 'H3 报错 显卡 黑屏', 10, now);
  const byId = new Map(hits.map((h) => [h.id, h]));
  assert.equal(hits[0].id, top, '最高原始分的排第一');
  assert.ok(byId.get(newId).score > byId.get(oldId).score, '新的应排在旧的前面');
  assert.equal(byId.get(top).exempt, true, '超级匹配（≥85% 最高原始分）豁免');
  assert.equal(byId.get(oldId).exempt, false);
  assert.ok(byId.get(oldId).score < byId.get(oldId).rawScore, '旧的低重要度事实应被近期权重打折');
  // importance>=3 豁免
  const db2 = openDb(':memory:');
  const a = addFact(db2, { type: '事实', text: 'H3 报错 显卡 黑屏 先加 --disable-cuda-graphs', importance: 1 }, now);
  const b = addFact(db2, { type: '事实', text: 'H3 报错 老记录', importance: 3 }, old);
  const h2 = searchFacts(db2, 'H3 报错 显卡 黑屏', 10, now).find((h) => h.id === b);
  assert.equal(h2.exempt, true);
  assert.equal(h2.score, h2.rawScore);
});

test('已见 id 去重：首轮整块常驻只给一次；之后同一条命中不重复注入；reset 后释放', async () => {
  const db = openDb(':memory:');
  addFact(db, { type: '规则', text: '发布类操作先问主人', tier: 'core', pinned: 1 }, now - 10 * 86400000);
  const h3 = addFact(db, { type: '事实', text: 'H3 视频生成必须加 --disable-cuda-graphs，否则 CUDA illegal memory access', importance: 4 }, now);
  const seenFile = path.join(tmp, 's1.json');
  const logPath = path.join(tmp, 'recall.jsonl');
  const inj = createSessionInjector(db, { sessionKey: 's1', seenFile, logPath });

  const block = inj.longTerm();
  assert.match(block, /发布类操作先问主人/);
  assert.equal(inj.longTerm(), '', '常驻块已经注入过，不再重复');

  const r1 = await inj.onMessage('H3 生成 显卡 报错 怎么办');
  assert.deepEqual(r1.ids, [h3]);
  assert.match(r1.text, /disable-cuda-graphs/);
  const r2 = await inj.onMessage('H3 生成 显卡 报错 怎么办');
  assert.deepEqual(r2.ids, [], '同一条记忆在同一个会话里不重复注入');
  assert.equal(r2.text, '');

  // 另一个会话有自己的已见表
  const inj2 = createSessionInjector(db, { sessionKey: 's2', seenFile: path.join(tmp, 's2.json'), logPath });
  assert.deepEqual((await inj2.onMessage('H3 生成 显卡 报错 怎么办')).ids, [h3]);

  inj.reset(); // 上下文压缩后释放
  assert.deepEqual((await inj.onMessage('H3 生成 显卡 报错 怎么办')).ids, [h3]);
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
