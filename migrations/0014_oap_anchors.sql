-- 0014_oap_anchors.sql
-- Chain-level Open Archive Protocol (oap.bitcoin-opreturn@0.5 & @0.6) anchor
-- index: records vout[0] layout, vin[0] previous outpoint, vout[1] baton sats
-- and address, block hash/height/tx_index, and decoded envelope metadata so
-- opreturn.xyz can trace UTXO baton lineages keyed strictly by (network, genesis_txid)
-- and roll back cleanly across chain reorganizations (oap.bitcoin-opreturn@0.6 §5).

CREATE TABLE IF NOT EXISTS oap_anchors (
  txid              TEXT PRIMARY KEY,
  block_height      INTEGER,
  block_hash        TEXT,
  tx_index          INTEGER,
  op_return_vout    INTEGER NOT NULL DEFAULT 0,
  vin0_prev_txid    TEXT,
  vin0_prev_vout    INTEGER,
  baton_vout1_sats  INTEGER NOT NULL DEFAULT 0,
  baton_address     TEXT,
  version           INTEGER NOT NULL,
  mode_code         INTEGER NOT NULL,
  domain_code       INTEGER NOT NULL,
  namespace_hex     TEXT NOT NULL,
  sequence          INTEGER NOT NULL,
  item_count        INTEGER NOT NULL,
  hash_alg          TEXT NOT NULL,
  flags             INTEGER NOT NULL,
  commitment_hex    TEXT NOT NULL,
  slug_hint         TEXT,
  btih_hex          TEXT,
  payload_hex       TEXT NOT NULL,
  is_mempool        INTEGER NOT NULL DEFAULT 0,
  ts                INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_oap_anchors_ns_seq
  ON oap_anchors(namespace_hex, sequence ASC, block_height ASC, tx_index ASC);

CREATE INDEX IF NOT EXISTS idx_oap_anchors_prev
  ON oap_anchors(vin0_prev_txid, vin0_prev_vout)
  WHERE vin0_prev_txid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_oap_anchors_height
  ON oap_anchors(block_height)
  WHERE block_height IS NOT NULL;
