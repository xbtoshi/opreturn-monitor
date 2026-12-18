export interface Collection {
  id: number;
  name: string;
  description: string | null;
  slug: string | null;
  created_at: string;
}

export interface CollectionWithStats extends Collection {
  address_count: number;
  message_count: number;
  /** From address formats (db.deriveChain): 'mixed' = Ethereum and Bitcoin addresses (the Binance hack board). */
  chain?: 'btc' | 'eth' | 'mixed';
}

export interface Address {
  id: number;
  address: string;
  label: string | null;
  collection_id: number;
  created_at: string;
}

/** One decoded OP_RETURN output of a stored transaction. */
export interface MessageOp {
  vout: number;
  protocol: string;
  op: string | null;
  tick: string | null;
  amount: string | null;
  payload_hex: string | null;
}

export interface Message {
  id: number;
  txid: string;
  /**
   * The address this row is filed under: the monitored address for rows the
   * address poller found, else the tx's recipient. Never rewritten.
   */
  address: string;
  content: string | null;
  category: string | null;
  likes: number;
  is_mempool: number;
  created_at: string;
  /** Unix seconds the tx confirmed on-chain; NULL if unconfirmed. */
  block_time: number | null;
  raw_hex: string | null;
  fee_sats: number | null;
  fee_rate: number | null;
  collection_id: number | null;
  /** How many txs on this address carry this exact content. */
  dup_count?: number;
  /** Address behind the tx's first input, i.e. who wrote it. NULL until backfilled. */
  sender?: string | null;
  /** Primary protocol slug (text, ico-20, thorchain, ...). NULL until parsed. */
  protocol?: string | null;
  /** Address of the first non-OP_RETURN output. */
  recipient?: string | null;
  /** Monitored address this row is attributed to, if any. */
  monitored_address?: string | null;
  block_height?: number | null;
  /** 1 when an older twin of this row (same content, same address) is the representative. */
  is_dup?: number;
  /** Decoded OP_RETURN outputs (detail queries only). */
  ops?: MessageOp[];
  /** Chain-level UTXO baton continuity summary for OAP anchors (detail queries only). */
  oap_baton?: OapBatonSummary | null;
}

export interface OapBatonNeighbor {
  txid: string;
  sequence: number;
  mode: string;
  block_height: number | null;
  is_mempool: boolean;
  baton_verified: boolean;
}

export interface OapBatonSummary {
  op_return_vout: number;
  layout_valid: boolean;
  vin0_prev_txid: string | null;
  vin0_prev_vout: number | null;
  baton_vout1_sats: number;
  baton_address: string | null;
  baton_spendable: boolean;
  continuity_status:
    | 'genesis_anchor'
    | 'baton_verified'
    | 'baton_reset_claim'
    | 'parent_unindexed'
    | 'unverified_spoof';
  prev_anchor: OapBatonNeighbor | null;
  next_anchors: OapBatonNeighbor[];
}

/** One bubble in the chat view: a feed message plus who wrote it. */
export interface ChatMessage extends Message {
  sender: string | null;
  dup_count: number;
}

export interface ChatParticipant {
  address: string;
  label: string | null;
}

export interface ProtocolStat {
  protocol: string;
  count: number;
  /** Unix time of the newest op, for sitemap lastmod. */
  last_ts?: number | null;
}

export interface TickStat {
  protocol: string;
  tick: string;
  count: number;
  last_ts?: number | null;
}

export interface Env {
  DB: D1Database;
  SITE_URL?: string;
  OPENAI_API_BASE?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  MEMPOOL_BASE_URL?: string;
  /** Comma-separated Esplora-style hosts tried when the primary fails. */
  MEMPOOL_FALLBACKS?: string;
  CRON_SECRET?: string;
  ADMIN_KEY?: string;
  AI_MAX_PER_RUN?: string;
  AI_DELAY_MS?: string;
  AI_BATCH_SIZE?: string;
  /** "1" enables forward block ingestion (full-chain OP_RETURN feed). */
  INGEST_FORWARD?: string;
  /** "1" enables backwards historical backfill once the tip is caught up. */
  INGEST_BACKFILL?: string;
  INGEST_MAX_BLOCKS_PER_RUN?: string;
  INGEST_TIME_BUDGET_MS?: string;
  BACKFILL_DAYS?: string;
  /** IndexNow hub (indexnow.kyc.rip) submit token; unset = no pushes. */
  INDEXNOW_HUB_TOKEN?: string;
  INDEXNOW_HUB_URL?: string;
  /** The host the hub enrolled us under (defaults to SITE_URL's host). */
  INDEXNOW_HOST?: string;
  /** Blockscout instance for the Binance board's Ethereum wallets (default https://eth.blockscout.com). */
  ETH_BLOCKSCOUT_URL?: string;
  /** Optional free Blockscout API key; the keyless limit is shared across Cloudflare egress IPs. */
  ETH_BLOCKSCOUT_API_KEY?: string;
  /** Comma-separated path-forward relay hosts (https://<host>/proxy/<url>) tried before a direct fetch. */
  EGRESS_RELAYS?: string;
  /** "0" stops polling Ethereum addresses (kill switch); unset or anything else = enabled. */
  EVM_POLL?: string;
  /** ntfy topic for hack-wallet movement alerts (secret: the topic is the credential). Unset = watch off. */
  NTFY_TOPIC?: string;
  /** ntfy server (default https://ntfy.sh). */
  NTFY_BASE?: string;
  /** "0" stops the hack-wallet movement watch (kill switch). */
  WATCH_POLL?: string;
}

export interface RunSummary {
  scanned_txs: number;
  inserted: number;
  classified: number;
  failed_fetches: number;
  skipped: number;
  /** Legacy rows whose protocol/ops were derived from stored text this run. */
  reparsed: number;
  /** Rows whose sender/fee/recipient were filled from a tx-detail fetch this run. */
  details_filled: number;
  /** Blocks ingested by the full-chain scanner this run (forward + backfill). */
  blocks_ingested: number;
  took_ms: number;
  /** Wall-clock per pipeline phase, for tuning the cron budget. */
  phase_ms: Record<string, number>;
  /** IndexNow push result for this run (see src/indexnow.ts). */
  indexnow?: { skipped?: string; attempted: number; queued: number; error?: string };
  /** Binance board Ethereum poll (src/evm.ts): new rows and failed address fetches this run. */
  evm_inserted?: number;
  evm_failed?: number;
  /** Hack-wallet movement watch (src/watch.ts): alerts sent, and whether any signal is not being read. */
  watch_alerts?: number;
  watch_degraded?: boolean;
}
