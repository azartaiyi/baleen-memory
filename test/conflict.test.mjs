// conflict.test.mjs —— 冲突自动失效（假 judge，不连模型）
// node --test test/conflict.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, addFact, searchFacts } from '../src/store.mjs';
import { findCandidates, detectConflicts, rollbackConflict, isProtected } from '../src/conflict.mjs';

const now = Date.parse('2026-12-30T18:00:00+08:00');
const oldT = now - 10 * 86400000;

function make() {
  const db = openDb(':memory:');
  const oldId = addFact(db, { type: '偏好', text: '太易喜欢喝全糖奶茶', importance: 3 }, oldT);
  const newId = addFact(db, { type: '偏好', text: '太易喝奶茶只要三分糖，不爱太甜', importance: 3 }, now);
  return { db, oldId, newId };
}
const judge = (relation, confidence, keep = 'B') => async () => JSON.stringify({ relation, keep, confidence, reason: '测试' });

test('候选：新旧两条共享关键词能配上对', () => {
  const { db, oldId, newId } = make();
  const pairs = findCandidates(db, { now, since: now - 24 * 3600000 });
  assert.ok(pairs.some((p) => p.newId === newId && p.oldId === oldId), '应该配成候选对');
});

test('干跑：update/0.9 → would-supersede，不改库', async () => {
  const { db, oldId } = make();
  const r = await detectConflicts(db, { now, ask: judge('update', 0.9), apply: false });
  assert.equal(r.decisions[0].action, 'would-supersede');
  assert.equal(db.prepare('SELECT valid_to FROM facts WHERE id=?').get(oldId).valid_to, null);
});

test('apply：update/0.9 → 旧事实 valid_to + superseded_by=新 id；写 audit 和 supersedes 边；原文还在；可回滚', async () => {
  const { db, oldId, newId } = make();
  const r = await detectConflicts(db, { now, ask: judge('update', 0.9), apply: true });
  assert.equal(r.applied, 1);
  const o = db.prepare('SELECT text, valid_to, superseded_by FROM facts WHERE id=?').get(oldId);
  assert.equal(o.valid_to, now);
  assert.equal(o.superseded_by, newId);
  assert.equal(o.text, '太易喜欢喝全糖奶茶', '原文不删');
  const audit = db.prepare("SELECT * FROM fact_audit WHERE fact_id=? AND op='conflict-auto'").get(oldId);
  assert.ok(audit);
  const edge = db.prepare("SELECT * FROM edges WHERE src=? AND dst=? AND type='supersedes'").get(newId, oldId);
  assert.ok(edge);
  const hits = searchFacts(db, '太易 奶茶 全糖', 5, now);
  assert.ok(!hits.some((h) => h.id === oldId), '失效的旧事实不该再被搜到');
  const n = rollbackConflict(db, now);
  assert.equal(n, 1);
  assert.equal(db.prepare('SELECT valid_to FROM facts WHERE id=?').get(oldId).valid_to, null);
});

test('保护：pinned 的旧事实只报告不失效；低置信（0.6）只进待确认；duplicate 只报告', async () => {
  const { db, oldId } = make();
  db.prepare('UPDATE facts SET pinned=1 WHERE id=?').run(oldId);
  assert.equal(isProtected(db.prepare('SELECT * FROM facts WHERE id=?').get(oldId)), true);
  const r1 = await detectConflicts(db, { now, ask: judge('contradict', 0.95), apply: true });
  assert.equal(r1.decisions[0].action, 'report-protected');
  assert.equal(db.prepare('SELECT valid_to FROM facts WHERE id=?').get(oldId).valid_to, null);
  db.prepare('UPDATE facts SET pinned=0 WHERE id=?').run(oldId);
  const r2 = await detectConflicts(db, { now, ask: judge('update', 0.6), apply: true });
  assert.equal(r2.decisions[0].action, 'review');
  assert.equal(r2.applied, 0);
  const r3 = await detectConflicts(db, { now, ask: judge('duplicate', 0.9, 'both'), apply: true });
  assert.equal(r3.decisions[0].action, 'duplicate-report');
  assert.equal(r3.applied, 0);
  const r4 = await detectConflicts(db, { now, ask: judge('unrelated', 0.9), apply: true });
  assert.equal(r4.decisions[0].action, 'none');
});

test('keep=A（模型认为该留旧的）→ 只 review，不把旧的失效', async () => {
  const { db, oldId } = make();
  const r = await detectConflicts(db, { now, ask: judge('contradict', 0.95, 'A'), apply: true });
  assert.equal(r.decisions[0].action, 'review');
  assert.equal(r.applied, 0);
  assert.equal(db.prepare('SELECT valid_to FROM facts WHERE id=?').get(oldId).valid_to, null);
});
