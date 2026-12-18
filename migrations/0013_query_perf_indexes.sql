-- 0013_query_perf_indexes.sql
-- Eliminate remaining full-table / wide-index scans in feeds, cron jobs, and admin tools.

-- Multi-protocol transactions (where a tx carries >= 2 OP_RETURN outputs of
-- different storable protocols, e.g. ico-20 + crc-20 $LEAF mints) are ~0.2% of
-- the table. Indexing only those secondary (protocol != messages.protocol) ops
-- lets /p/:protocol read messages(protocol, is_dup, ts DESC, id DESC) directly
-- without scanning tens of thousands of duplicate rows in ops.
CREATE TABLE IF NOT EXISTS secondary_ops (
  protocol TEXT NOT NULL,
  txid     TEXT NOT NULL,
  ts       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (protocol, txid)
);

CREATE INDEX IF NOT EXISTS idx_secondary_ops_feed
  ON secondary_ops(protocol, ts DESC);

INSERT OR IGNORE INTO secondary_ops (protocol, txid, ts)
SELECT DISTINCT o.protocol, m.txid, m.ts
  FROM ops o
  JOIN messages m ON m.txid = o.txid
 WHERE o.txid IN (SELECT txid FROM ops GROUP BY txid HAVING COUNT(*) > 1)
   AND o.protocol != m.protocol;

-- Liked non-dup representatives (~0.2% of messages). Makes sort='hot' on any
-- protocol or ticker an O(limit) two-step seek (likes > 0, then likes = 0 by ts)
-- instead of a 300k-row temp B-tree sort.
CREATE INDEX IF NOT EXISTS idx_messages_liked
  ON messages(likes DESC, ts DESC, id DESC)
  WHERE is_dup = 0 AND likes > 0;

CREATE INDEX IF NOT EXISTS idx_messages_proto_liked
  ON messages(protocol, likes DESC, ts DESC, id DESC)
  WHERE is_dup = 0 AND likes > 0;

-- Category feeds (/cat/:slug) previously walked idx_messages_hot / idx_messages_new
-- across ~900k non-dup protocol rows to find a few dozen categorised messages.
CREATE INDEX IF NOT EXISTS idx_messages_cat_hot
  ON messages(category, is_dup, likes DESC, ts DESC, id DESC)
  WHERE category IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_cat_new
  ON messages(category, is_dup, ts DESC, id DESC)
  WHERE category IS NOT NULL;

-- Keyset id scans over text rows (/api/admin/messages/text and reparse?scope=text).
CREATE INDEX IF NOT EXISTS idx_messages_text_id
  ON messages(id)
  WHERE protocol = 'text';

-- Cron IndexNow candidate check (runs every 3 min): reads 0 rows when caught up
-- instead of scanning all ~13k text representatives per run.
CREATE INDEX IF NOT EXISTS idx_messages_indexnow
  ON messages(id)
  WHERE indexnow_pushed_at IS NULL AND protocol = 'text' AND is_dup = 0;

-- Cron tx-detail backfill pass 1 (text rows first): avoids scanning all text
-- rows via idx_messages_proto_feed + temp B-tree sort on every cron run.
CREATE INDEX IF NOT EXISTS idx_messages_detail_text
  ON messages(id)
  WHERE detail_tries < 3 AND protocol = 'text' AND (sender IS NULL OR recipient IS NULL OR fee_sats IS NULL);

-- Cron tag sweep: group representatives already carry dup_count, so look up
-- high-repeat representatives directly instead of GROUP BY over all text rows.
CREATE INDEX IF NOT EXISTS idx_messages_tag_candidates
  ON messages(dup_count DESC, id DESC)
  WHERE protocol = 'text' AND is_dup = 0 AND dup_count >= 5;
