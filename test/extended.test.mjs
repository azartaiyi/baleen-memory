// extended.test.mjs —— 感受层 / 双时态修订 / reflect / retrospect（用假的 ask，不连模型）
// node --test test/extended.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, addFact, searchFacts } from '../src/store.mjs';
import { recordFeel, recentFeels, feelNotes } from '../src/feel.mjs';
import { supersede, reviseText } from '../src/revise.mjs';
import { reflect } from '../src/reflect.mjs';
import { retrospect } from '../src/retrospect.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baleen-ext-'));

test('感受层：记一条、读回来、给 reflect 当素材', () => {
  const db = openDb(':memory:');
  recordFeel(db, { mood: 0.7, energy: 0.4, note: '被夸了，心里飘', tags: ['被夸'] }, 1000);
  recordFeel(db, { mood: 0.3, energy: 0.2, note: '改到半夜翻车', tags: ['翻车'] }, 2000);
  const r = recentFeels(db, 6);
  assert.equal(r.length, 2);
  assert.equal(r[1].note, '改到半夜翻车');
  assert.deepEqual(feelNotes(db, 1), ['改到半夜翻车']);
});

test('双时态：修订后旧事实失效但还在库里，搜索不再返回它', () => {
  const db = openDb(':memory:');
  const oldId = addFact(db, { type: '事实', text: '太易喜欢喝全糖奶茶' }, 1000);
  const res = reviseText(db, oldId, '太易喝奶茶只喝三分糖', { now: 2000, reason: '他自己改口了' });
  assert.equal(res.ok, true);
  const old = db.prepare('SELECT text, valid_to, superseded_by FROM facts WHERE id=?').get(oldId);
  assert.ok(old.valid_to === 2000 && old.superseded_by === res.newId, '旧事实应被软失效并指向新事实');
  assert.equal(old.text, '太易喜欢喝全糖奶茶', '原文不删');
  const hits = searchFacts(db, '太易 喝奶茶 糖', 5);
  assert.ok(!hits.some((h) => h.id === oldId), '失效的不该再被搜到');
  assert.ok(hits.some((h) => h.id === res.newId));
});

test('reflect：干跑只给候选；写入后是「观点·推测」且带 confidence；同样素材重复不再收', async () => {
  const db = openDb(':memory:');
  addFact(db, { type: '观察', text: '太易今天三次说别熬太晚' }, 1000);
  addFact(db, { type: '观察', text: '太易昨晚又熬到三点才睡' }, 2000);
  const fake = async () => JSON.stringify([{ text: '太易嘴上说早点睡，自己却老熬夜', confidence: 0.7 }]);
  const dry = await reflect(db, { dry: true, ask: fake });
  assert.equal(dry.ok, true);
  assert.equal(dry.result[0].would, '新增');
  assert.equal(db.prepare("SELECT count(*) c FROM facts WHERE type='观点·推测'").get().c, 0);
  const real = await reflect(db, { dry: false, ask: fake });
  assert.ok(real.result[0].added > 0);
  const row = db.prepare('SELECT type, text, confidence, importance FROM facts WHERE id=?').get(real.result[0].added);
  assert.equal(row.type, '观点·推测');
  assert.equal(row.confidence, 0.7);
  assert.equal(row.importance, 2);
  const again = await reflect(db, { dry: true, ask: fake });
  assert.equal(again.result[0].skip, '和已有观点重复');
});

test('retrospect：只取约 30 天前的日记，梦不算证据；可以干跑', async () => {
  const db = openDb(':memory:');
  const dir = path.join(tmp, 'diary');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '2026-11-01.md'), '# 日记\n\n## 梦\n梦里有个会说话的小剧场内容\n\n## 流水\n今天决定每天写一张学习卡。\n');
  fs.writeFileSync(path.join(dir, '2026-12-28.md'), '## 最近\n太新的日记不该被抽到\n');
  let captured = '';
  const fake = async (p) => { captured = p; return JSON.stringify([{ text: '11月初定下每天写学习卡，后来真的坚持下来了', confidence: 0.6 }]); };
  const now = Date.parse('2026-12-30T12:00:00+08:00');
  const r = await retrospect(db, { diaryDir: dir, now, dry: true, ask: fake });
  assert.equal(r.ok, true);
  assert.deepEqual(r.diaries, ['2026-11-01.md']);
  assert.ok(!captured.includes('小剧场内容'), '梦那段不能进材料');
  assert.ok(!captured.includes('太新的日记'), '太新的日记不能被抽到');
  assert.equal(r.result[0].would, '新增回看');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
