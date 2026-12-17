-- ============================================================================
-- AETHERBUILDER - Cloudflare D1 (SQLite) Database Schema
-- ============================================================================
-- Run locally:
--   npx wrangler d1 execute aetherbuilder-db --local --file=schema.sql
-- Run in production:
--   npx wrangler d1 execute aetherbuilder-db --remote --file=schema.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS aether_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_aether_store_updated_at ON aether_store(updated_at);
