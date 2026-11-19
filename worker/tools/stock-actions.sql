-- Index of corporate actions on Coinbase tokenized stocks (src/stockactions.mjs).
-- Apply once: npx wrangler d1 execute gblin-usage --remote --file tools/stock-actions.sql
-- The cursor lives in vault_index_state (tools/vault-events.sql) under the name 'stock_actions'.
CREATE TABLE IF NOT EXISTS stock_events (
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  tx TEXT NOT NULL,
  token TEXT NOT NULL,
  kind TEXT NOT NULL,
  topics TEXT NOT NULL,
  data TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (block, log_index)
);
CREATE INDEX IF NOT EXISTS stock_events_token_block ON stock_events (token, block, log_index);
CREATE TABLE IF NOT EXISTS stock_tokens (
  token TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  decimals INTEGER NOT NULL
);
