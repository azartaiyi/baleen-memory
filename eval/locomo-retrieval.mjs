// locomo-retrieval.mjs —— 用 LoCoMo 外部数据集做「盲」的检索评测（数据不随仓库分发）
// 用法：node eval/locomo-retrieval.mjs <locomo10.json 路径> [对话序号=0]
// 做法：把该对话每个回合当一条记忆 → 用 embed() 逐条编码 → 每道题编码后取余弦 top-k
//       → 看金标证据 dia_id 有没有进 top-k。数据与题是别人写的，不是从我们库里长的 → 盲。
// 依赖：Ollama + qwen3-embedding:8b（或设 WHALE_EMBED_MODEL）。需要 Node 带 --max-old-space-size 吗？不用，向量直接存数组。
import fs from 'node:fs';
import { embed } from '../src/vector.mjs';

const file = process.argv[2];
if (!file) { console.log('用法：node eval/locomo-retrieval.mjs <locomo10.json> [convIdx]'); process.exit(1); }
const convIdx = Number(process.argv[3] || 0);
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const s = data[convIdx]; const c = s.conversation;
const turns = [];
for (const v of Object.values(c)) if (Array.isArray(v)) for (const t of v) turns.push({ id: t.dia_id, text: t.speaker + ': ' + t.text });
console.log(`conv ${convIdx}: ${turns.length} turns, ${s.qa.length} qa`);

function norm(v) { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map((x) => x / n); }
const dot = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d; };

const D = [];
for (let i = 0; i < turns.length; i++) { if (i % 100 === 0) console.error('doc', i); D.push(norm(await embed(turns[i].text))); }

const rows = [];
for (const q of s.qa) {
  if (!q.evidence || !q.evidence.length) continue;
  const qv = norm(await embed(q.question));
  const sims = D.map((d) => dot(d, qv));
  const order = sims.map((v, i) => i).sort((a, b) => sims[b] - sims[a]);
  let rank = null;
  for (let pos = 0; pos < order.length; pos++) if (q.evidence.includes(turns[order[pos]].id)) { rank = pos + 1; break; }
  rows.push({ rank, cat: q.category });
}
const n = rows.length || 1;
for (const k of [1, 5, 10, 20, 50]) console.log(`R@${k}: ${(rows.filter((r) => r.rank && r.rank <= k).length / n * 100).toFixed(1)}%`);
console.log('MRR:', (rows.filter((r) => r.rank).reduce((a, r) => a + 1 / r.rank, 0) / n).toFixed(3), 'n =', rows.length);
const cats = {}; for (const r of rows) (cats[r.cat] ||= []).push(r);
for (const [cat, rr] of Object.entries(cats)) console.log(` cat ${cat}: n=${rr.length} R@10=${(rr.filter((r) => r.rank && r.rank <= 10).length / rr.length * 100).toFixed(1)}%`);
