-- Two lookups were full scans of ~1M rows, repeated all month (invoice Nov 12–Dec 11).
--
-- repairConfirmedFlags runs every cron (*/3) with
--   WHERE is_mempool = 1 AND block_time IS NOT NULL
-- and the predicate has to match the partial index exactly or SQLite scans messages.
CREATE INDEX IF NOT EXISTS idx_messages_stale_mempool ON messages(id)
  WHERE is_mempool = 1 AND block_time IS NOT NULL;

-- findMultiGroups filters content_hash IN (...). idx_messages_group is
-- (address, content_hash), which cannot serve that lookup, so every ingested
-- block scanned the whole messages table.
CREATE INDEX IF NOT EXISTS idx_messages_content_hash ON messages(content_hash, address);

-- All-time protocol and tick counts. Pages read these rows. The cron rebuilds
-- them every few hours; a request must not COUNT(DISTINCT) over ops.
CREATE TABLE IF NOT EXISTS protocol_stats (
  protocol TEXT PRIMARY KEY,
  tx_count INTEGER NOT NULL,
  last_ts  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tick_stats (
  protocol TEXT NOT NULL,
  tick     TEXT NOT NULL,
  tx_count INTEGER NOT NULL,
  last_ts  INTEGER NOT NULL,
  PRIMARY KEY (protocol, tick)
);

INSERT INTO protocol_stats (protocol, tx_count, last_ts)
SELECT protocol, COUNT(DISTINCT txid), COALESCE(MAX(ts), 0)
  FROM ops
 GROUP BY protocol;

INSERT INTO tick_stats (protocol, tick, tx_count, last_ts)
SELECT protocol, tick, COUNT(DISTINCT txid), COALESCE(MAX(ts), 0)
  FROM ops
 WHERE tick IS NOT NULL AND tick != ''
 GROUP BY protocol, tick;

-- So the first cron after this migration does not immediately scan ops again.
INSERT OR REPLACE INTO agg_cache (key, value, at)
VALUES ('stats_rollup', '1', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
