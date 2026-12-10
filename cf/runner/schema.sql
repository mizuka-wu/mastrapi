-- mastrapi-runner 状态表(D1)
CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  status TEXT NOT NULL,            -- running | done | failed
  logs TEXT,                       -- JSON 数组
  result TEXT,                     -- JSON(沙箱 return 值)
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  code_len INTEGER NOT NULL DEFAULT 0
);
