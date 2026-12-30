// demo.mjs —— 跑一遍闭环：存 → 召回(带真 id) → 强信号反馈(改 confidence) → 衰减退场
// 运行：node demo/demo.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, addFact } from '../src/store.mjs';
import { recall } from '../src/recall.mjs';
import { recordStrongFeedback } from '../src/feedback.mjs';
import { decayFacts } from '../src/decay.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-memory-demo-'));
const recallLog = path.join(tmp, 'recall-log.jsonl');
const fbLog = path.join(tmp, 'recall-feedback.jsonl');
const db = openDb(path.join(tmp, 'mem.db'));

const a = addFact(db, { type: '事实', text: '太易对花生过敏，点心和奶茶都别带花生碎', importance: 4 });
const b = addFact(db, { type: '事实', text: 'H3 视频生成必须加 --disable-cuda-graphs，否则会 CUDA illegal memory access 然后黑屏', importance: 4 });
const c = addFact(db, { type: '偏好', text: '太易喝奶茶喜欢三分糖，不爱太甜', importance: 3 });
console.log('存入 3 条：', a, b, c);

// 1) 召回：返回文本 + 命中的真实 id
const r1 = await recall(db, 'H3 生成视频报显卡错怎么办', { sessionKey: 'demo', logPath: recallLog });
console.log('\n[召回] ids =', r1.ids, '\n' + r1.text);

// 2) 强信号反馈：认可 → confidence 巩固
const fb = recordStrongFeedback(db, '对呀', { key: 'demo', recallLog, feedbackLog: fbLog });
console.log('\n[反馈]', fb.kind, '→', JSON.stringify(fb.changes));
const row = db.prepare('SELECT id, use_ok, confidence, reinforcements FROM facts WHERE id=?').get(r1.ids[0]);
console.log('[反馈后]', row);

// 3) 衰减：把一条普通事实的 confidence 拨到 0.12、基线拨到 2 周前，看它退场
// 注：baseline 取 created_at / last_reinforced_at / last_decayed_at 的最大值，所以把 created_at 也拨回 2 周前
const old = Date.now() - 14 * 86400000;
db.prepare("UPDATE facts SET type='事实', created_at=?, confidence=0.12, reinforcements=0, last_decayed_at=?, last_reinforced_at=NULL WHERE id=?").run(old, old, c);
const ev = decayFacts(db, { apply: true });
console.log('\n[衰减]', JSON.stringify(ev));
const after = db.prepare('SELECT id, confidence, valid_to FROM facts WHERE id=?').get(c);
console.log('[退场后]', after, after.valid_to ? '（valid_to 已写，软删；原文还在）' : '');

db.close();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
