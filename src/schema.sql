PRAGMA journal_mode = WAL;

-- 事实表：一条记忆 = 一句话 + 元数据。永不物理删除；失效用 valid_to 软删。
CREATE TABLE IF NOT EXISTS facts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  type             TEXT DEFAULT '事实',      -- 事实 / 偏好 / 规则 / 决定 / 能力 / 项目 / 观察 / 观点·推测 …
  text             TEXT NOT NULL,
  importance       INTEGER DEFAULT 3,
  tier             TEXT DEFAULT 'normal',    -- core / important / normal
  pinned           INTEGER DEFAULT 0,        -- 1 = 钉住，永不自动退场
  weight           REAL DEFAULT 1.0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER,
  last_used        INTEGER,
  valid_from       INTEGER,                  -- 双时态：何时起有效
  valid_to         INTEGER,                  -- 双时态：何时失效（NULL = 现行）
  superseded_by    INTEGER,                  -- 被哪条新事实替代
  source           TEXT,
  expire_at        INTEGER,                  -- 明确的到期时间（可选）
  -- 召回反馈（闭环）
  use_ok           INTEGER DEFAULT 0,
  use_bad          INTEGER DEFAULT 0,
  use_score        REAL DEFAULT 0,
  -- 置信度衰减（借 agentmemory 的 lessons 机制）
  confidence       REAL DEFAULT 0.5,
  reinforcements   INTEGER DEFAULT 0,
  last_reinforced_at INTEGER,
  last_decayed_at  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_facts_valid ON facts(valid_to);

-- 图谱的边（节点 = facts.id）。类型：semantic / co / temporal / supersedes
CREATE TABLE IF NOT EXISTS edges (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  src        INTEGER NOT NULL,
  dst        INTEGER NOT NULL,
  type       TEXT NOT NULL,
  weight     REAL DEFAULT 1.0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst);

-- 可选：向量（Float32 小端 blob）。不跑向量召回就不用这张表。
CREATE TABLE IF NOT EXISTS fact_vec (
  fact_id INTEGER PRIMARY KEY,
  vec     BLOB,
  dim     INTEGER,
  model   TEXT
);

-- 感受层：记忆只存「能改的事实」，这里存「会变的感受」——心情/精力/一句为什么
CREATE TABLE IF NOT EXISTS feels (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  ts     INTEGER NOT NULL,
  mood   REAL,
  energy REAL,
  note   TEXT,
  tags   TEXT
);

-- 审计：每一次反馈 / 衰减 / 退场都留痕
CREATE TABLE IF NOT EXISTS fact_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  fact_id    INTEGER,
  op         TEXT,
  old_json   TEXT,
  new_json   TEXT,
  reason     TEXT,
  source     TEXT,
  created_at INTEGER
);
