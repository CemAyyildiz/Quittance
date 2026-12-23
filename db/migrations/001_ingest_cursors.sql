-- Migration: persist Horizon paging tokens per watched seller account for restart-safe payment ingestion.

CREATE TABLE IF NOT EXISTS ingest_cursors (
  account VARCHAR(56) PRIMARY KEY,
  paging_token VARCHAR(64) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ingest_cursors_updated_at ON ingest_cursors(updated_at);
