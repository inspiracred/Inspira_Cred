CREATE TABLE IF NOT EXISTS b2c_funnel_history (
  deal_id TEXT PRIMARY KEY,
  source_updated_at INTEGER NOT NULL,
  facts TEXT NOT NULL
);
