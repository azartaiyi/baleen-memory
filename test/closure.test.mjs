// closure.test.mjs —— node --test test/closure.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, addFact } from '../src/store.mjs';
import { recall } from '../src/recall.mjs';
import { recordStrongFeedback, classifySignal } from '../src/feedback.mjs';
import { decayFacts } from '../src/decay.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baleen-test-'));
const recallLog = path.join(tmp, 'recall-log.jsonl');
const feedbackLog = path.join(tmp, 'recall-feedback.jsonl');
const newDb = () => {
  const db = openDb(':memory:');
  const a = addFact(db, { type: '事实', text: 'H3 视频生成必须加 --disable-cuda-graphs，否则会 CUDA illegal memory access 然后黑屏', importance: 4 });
  const b = addFact(db, { type: '偏好', text: '太易喝奶茶喜欢三分糖，不爱太甜', importance: 3 });
  return { db, a, b };
};
const freshLogs = () => { fs.writeFileSync(recallLog, ''); fs.writeFileSync(feedbackLog, ''); };

test('recall 返回真实命中的 id，并带 key 写进召回日志', async () => {
  freshLogs();
  const { db, a } = newDb();
  const r = await recall(db, 'H3 生成视频报显卡错怎么办', { sessionKey: 's1', logPath: recallLog });
  assert.deepEqual(r.ids, [a]);
  assert.match(r.text, /disable-cuda-graphs/);
  const last = JSON.parse(fs.readFileSync(recallLog, 'utf8').trim().split('\n').pop());
  assert.deepEqual(last.ids, [a]);
  assert.equal(last.key, 's1');
});

test('强信号：同 key 说「对呀」→ confidence 0.5→0.55、reinforcements=1；错 key / 长句 / 重复 都不动', async () => {
  freshLogs();
  const { db, a } = newDb();
  await recall(db, 'H3 生成视频报显卡错怎么办', { sessionKey: 's1', logPath: recallLog });
  assert.equal(classifySignal('嗯'), null);
  assert.equal(classifySignal('对了，我还有个事情想说一下，你看这样行不行'), null);
  assert.equal(recordStrongFeedback(db, '对呀', { key: 'other', recallLog, feedbackLog }), null);
  const r = recordStrongFeedback(db, '对呀', { key: 's1', recallLog, feedbackLog });
  assert.equal(r.kind, 'positive');
  const f = db.prepare('SELECT confidence, reinforcements, use_ok FROM facts WHERE id=?').get(a);
  assert.equal(f.confidence, 0.55);
  assert.equal(f.reinforcements, 1);
  assert.equal(f.use_ok, 1);
  // 同一次召回只记一次
  assert.equal(recordStrongFeedback(db, '对呀', { key: 's1', recallLog, feedbackLog }), null);
});

test('强信号否定：「不对，记错了」→ use_bad+1、weight×0.9、importance−1、confidence−0.2', async () => {
  freshLogs();
  const { db, a } = newDb();
  await recall(db, 'H3 生成视频报显卡错怎么办', { sessionKey: 's1', logPath: recallLog });
  const r = recordStrongFeedback(db, '不对，记错了', { key: 's1', recallLog, feedbackLog });
  assert.equal(r.kind, 'negative');
  const f = db.prepare('SELECT use_bad, weight, importance, confidence FROM facts WHERE id=?').get(a);
  assert.equal(f.use_bad, 1);
  assert.ok(Math.abs(f.weight - 0.9) < 1e-9);
  assert.equal(f.importance, 3);
  assert.ok(Math.abs(f.confidence - 0.3) < 1e-9);
});

test('衰减：置信度 0.12、基线两周前、从未巩固 → 0.05 并写 valid_to；偏好类不衰减', () => {
  freshLogs();
  const { db, a, b } = newDb();
  const old = Date.now() - 14 * 86400000;
  db.prepare("UPDATE facts SET type='事实', importance=2, created_at=?, confidence=0.12, reinforcements=0, last_decayed_at=?, last_reinforced_at=NULL WHERE id=?").run(old, old, a);
  db.prepare('UPDATE facts SET created_at=?, confidence=0.12, reinforcements=0, last_decayed_at=?, last_reinforced_at=NULL WHERE id=?').run(old, old, b);
  const ev = decayFacts(db, { apply: true });
  const ra = db.prepare('SELECT confidence, valid_to FROM facts WHERE id=?').get(a);
  assert.ok(Math.abs(ra.confidence - 0.05) < 1e-9);
  assert.ok(ra.valid_to > 0);
  const rb = db.prepare('SELECT confidence, valid_to FROM facts WHERE id=?').get(b);
  assert.equal(rb.valid_to, null, '偏好类底色不应被自动退场');
  assert.equal(rb.confidence, 0.12);
  assert.ok(ev.some((e) => e.id === a && e.retire));
});

test('钉住 / core 的事实不被反馈加减分', async () => {
  freshLogs();
  const { db, a } = newDb();
  db.prepare("UPDATE facts SET pinned=1 WHERE id=?").run(a);
  await recall(db, 'H3 生成视频报显卡错怎么办', { sessionKey: 's1', logPath: recallLog });
  const r = recordStrongFeedback(db, '不对', { key: 's1', recallLog, feedbackLog });
  const f = db.prepare('SELECT use_bad, confidence FROM facts WHERE id=?').get(a);
  assert.equal(f.use_bad, 0);
  assert.equal(f.confidence, 0.5);
  assert.equal(r.changes.length, 0);
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
