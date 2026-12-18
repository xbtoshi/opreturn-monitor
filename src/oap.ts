/**
 * OAP v0.5 ("OAP\x05") & v0.6 ("OAP\x06") OP_RETURN protocol detector,
 * decoder & (network, genesisTxid) UTXO Baton Lineage tracker.
 *
 * Wire layout (56..80 bytes at vout[0], spendable Baton UTXO at vout[1]):
 *   [0..3]   "OAP\x05" (0x4f 0x41 0x50 0x05) or "OAP\x06" (0x4f 0x41 0x50 0x06)
 *   [4]      Packet Mode (0x01 Full, 0x02 Incremental, 0x03 Payload Batch, 0x04 Key Lifecycle)
 *   [5]      Catalog Domain (0x00 Generic, 0x01 AI Models, 0x02 Library, 0x03 Research, 0x04 Software, 0x05 Media)
 *   [6..13]  Namespace Tag (8-byte catalog grouping hint; never sole lineage authority)
 *   [14..17] Sequence (uint32 BE: 0, 1, 2... increments by 1 on every baton spend)
 *   [18..21] Item Count (uint32 BE; active objects on 0x01, delta/batch len on 0x02/0x03, keyset.seq on 0x04)
 *   [22]     Hash Selector (0x01 blake3, 0x02 sha256, 0x03 sha3-256)
 *   [23]     Flags (reserved bits 4..7 MUST be zero):
 *              bit 0 (0x01) = pq_signed (unverified header claim until off-chain bundle check)
 *              bit 1 (0x02) = v0.5 has_slug_hint | v0.6 has_locator
 *              bit 2 (0x04) = sharded_super_root
 *              bit 3 (0x08) = baton_reset (claim until independently authorized)
 *   [24..55] 32-byte Recursive Commitment Digest D_N
 *   [56..N]  v0.5: Optional 1..24 byte printable ASCII slug hint (e.g. "nostrface.co")
 *            v0.6: Mandatory 24-byte tail "BTIH" (0x42544948) + 20-byte raw BitTorrent v1
 *                  infohash on modes 0x01 & 0x02 (total 80 B); forbidden on 0x03 & 0x04 (56 B).
 */

/** Minimum vout[1] satoshi value establishing a spendable baton output (oap.bitcoin-opreturn@0.6 §3.1). */
export const OAP_MIN_BATON_SATS = 546;

/** Mandatory confirmation finality threshold before a baton_reset claim is eligible (§4.2). */
export const DEFAULT_RESET_FINALITY_CONFIRMATIONS = 6;

export interface OapTxChainContext {
  txid: string;
  blockHeight?: number;
  blockHash?: string;
  txIndex?: number;
  opReturnVout: number; // Expected: 0
  hasSpendableBatonVout1: boolean; // True if tx has a spendable non-OP_RETURN vout[1] (>= 546 sats)
  vin0PrevTxid: string | null; // tx.vin[0].txid (must equal previous baton txid)
  vin0PrevVout: number | null; // tx.vin[0].vout (must equal 1)
}

export type OapBatonStatus =
  | 'genesis_baton' // Trusted seq === 0 establishing a vout[1] baton
  | 'candidate_genesis' // Unfamiliar seq === 0 observed on chain (not yet trusted)
  | 'baton_verified' // vin[0] spends prior verified tip's vout[1] & seq === prev.seq + 1
  | 'baton_reset_claim' // batonReset flag set on seq > 0 (claim until off-chain bundle check)
  | 'unverified_spoof'; // Failed vout[0] layout or failed to spend prior vout[1] baton

export interface OapDecodedAnchor {
  protocol: 'oap';
  version: 5 | 6;
  modeCode: number;
  mode: 'full_checkpoint' | 'incremental_checkpoint' | 'payload_batch' | 'key_lifecycle' | 'unknown';
  domainCode: number;
  domain: 'generic' | 'ai_models' | 'library' | 'research' | 'software' | 'media' | 'custom';
  namespaceHex: string; // 16-char lowercase hex grouping tag
  sequence: number; // Monotonic baton sequence # (0, 1, 2...)
  itemCount: number;
  hashCode: number;
  flags: number;
  hashAlgorithm: 'blake3' | 'sha256' | 'sha3-256' | 'unknown';
  pqSigned: boolean; // Header flag claim only; never implies verified PQ bundle on chain alone
  shardedSuperRoot: boolean;
  batonReset: boolean;
  commitmentDigestHex: string; // 64-char lowercase hex recursive Commitment Digest D_N
  slugHint: string | null; // v0.5 only (always null on v0.6)
  btihLocator: string | null; // v0.6 modes 0x01/0x02 40-char lowercase hex BTIH (null otherwise)
  summaryText: string; // Human-readable card label for opreturn.xyz
}

const OAP_MAGIC = [0x4f, 0x41, 0x50]; // "OAP"
const BTIH_MAGIC = [0x42, 0x54, 0x49, 0x48]; // "BTIH"
const SLUG_REGEX = /^[a-zA-Z0-9.\-_/]{1,24}$/;
const utf8Decoder = new TextDecoder('utf-8');

const MODE_MAP: Record<number, OapDecodedAnchor['mode']> = {
  0x01: 'full_checkpoint',
  0x02: 'incremental_checkpoint',
  0x03: 'payload_batch',
  0x04: 'key_lifecycle',
};

const DOMAIN_MAP: Record<number, OapDecodedAnchor['domain']> = {
  0x00: 'generic',
  0x01: 'ai_models',
  0x02: 'library',
  0x03: 'research',
  0x04: 'software',
  0x05: 'media',
};

const DOMAIN_LABELS: Record<OapDecodedAnchor['domain'], string> = {
  generic: 'Catalog',
  ai_models: 'AI Models',
  library: 'Digital Library',
  research: 'Research',
  software: 'Software',
  media: 'Media',
  custom: 'Custom App',
};

const HASH_MAP: Record<number, 'blake3' | 'sha256' | 'sha3-256'> = {
  0x01: 'blake3',
  0x02: 'sha256',
  0x03: 'sha3-256',
};

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * True when a transaction's vout[1] output is a genuinely spendable UTXO baton
 * (>= 546 sats and not an unspendable OP_RETURN script).
 */
export function isSpendableOapBatonOutput(
  out: { value?: number | null; script?: Uint8Array | string | null; scriptpubkey?: Uint8Array | string | null } | null | undefined
): boolean {
  if (!out || typeof out.value !== 'number' || !Number.isFinite(out.value) || out.value < OAP_MIN_BATON_SATS) {
    return false;
  }
  const rawScript = out.script ?? out.scriptpubkey;
  if (rawScript instanceof Uint8Array) {
    return rawScript.length > 0 && rawScript[0] !== 0x6a;
  }
  if (typeof rawScript === 'string') {
    const trimmed = rawScript.trim();
    return trimmed.length >= 2 && !/^6a/i.test(trimmed);
  }
  return true;
}

export function decodeOapOpReturn(payload: Uint8Array): OapDecodedAnchor | null {
  if (payload.length < 56 || payload.length > 80) {
    return null;
  }

  if (
    payload[0] !== OAP_MAGIC[0] ||
    payload[1] !== OAP_MAGIC[1] ||
    payload[2] !== OAP_MAGIC[2]
  ) {
    return null;
  }

  const rawVer = payload[3];
  if (rawVer !== 0x05 && rawVer !== 0x06) {
    return null;
  }
  const version = rawVer as 5 | 6;

  const flags = payload[23];
  if ((flags & 0xf0) !== 0) {
    return null;
  }

  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const modeCode = payload[4];
  const mode = MODE_MAP[modeCode] ?? 'unknown';

  const domainCode = payload[5];
  const domain = DOMAIN_MAP[domainCode] ?? (domainCode >= 0x80 ? 'custom' : 'generic');

  const namespaceHex = bytesToHex(payload.subarray(6, 14));
  const sequence = view.getUint32(14, false);
  const itemCount = view.getUint32(18, false);
  const hashCode = payload[22];
  const mappedHash = HASH_MAP[hashCode];
  if (version === 6 && (!mappedHash || mode === 'unknown')) {
    return null;
  }
  const hashAlgorithm: OapDecodedAnchor['hashAlgorithm'] = mappedHash ?? 'unknown';

  const pqSigned = (flags & 0x01) !== 0;
  const bit1Set = (flags & 0x02) !== 0;
  const shardedSuperRoot = (flags & 0x04) !== 0;
  const batonReset = (flags & 0x08) !== 0;

  const commitmentDigestHex = bytesToHex(payload.subarray(24, 56));

  let slugHint: string | null = null;
  let btihLocator: string | null = null;

  if (version === 6) {
    // Dispatch strictly by OAP\x06 rules: never reinterpret an old slug as a locator.
    if (modeCode === 0x01 || modeCode === 0x02) {
      if (
        !bit1Set ||
        payload.length !== 80 ||
        payload[56] !== BTIH_MAGIC[0] ||
        payload[57] !== BTIH_MAGIC[1] ||
        payload[58] !== BTIH_MAGIC[2] ||
        payload[59] !== BTIH_MAGIC[3]
      ) {
        return null;
      }
      btihLocator = bytesToHex(payload.subarray(60, 80));
    } else if (modeCode === 0x03 || modeCode === 0x04) {
      if (bit1Set || payload.length !== 56) {
        return null;
      }
    } else {
      return null;
    }
  } else {
    if (bit1Set && payload.length > 56) {
      const rawSlug = utf8Decoder.decode(payload.subarray(56));
      if (SLUG_REGEX.test(rawSlug)) {
        slugHint = rawSlug;
      }
    }
  }

  const catalogName = slugHint ? slugHint : `ns:${namespaceHex}`;
  const formattedCount = itemCount.toLocaleString('en-US');
  const countLabel =
    mode === 'full_checkpoint'
      ? `${formattedCount} total items`
      : mode === 'key_lifecycle'
        ? `keyset #${formattedCount}`
        : mode === 'payload_batch'
          ? `+${formattedCount} batch items`
          : `+${formattedCount} delta items`;
  const modeBadge =
    mode === 'full_checkpoint'
      ? 'Full'
      : mode === 'incremental_checkpoint'
        ? 'Delta'
        : mode === 'payload_batch'
          ? 'Batch'
          : mode === 'key_lifecycle'
            ? 'KeyRotate'
            : mode;
  // Per oap.bitcoin-opreturn@0.6 §5, chain-only observers MUST NOT report a verified PQ signature
  // based solely on header flags (on either v0.5 or v0.6): expose PQ/reset bits strictly as claims.
  const pqBadge = pqSigned ? ' · PQ-claim' : '';
  const shardedBadge = shardedSuperRoot ? ' · Sharded' : '';
  const resetBadge = batonReset ? ' · ResetClaim' : '';
  const locatorBadge = btihLocator ? ` · btih:${btihLocator.slice(0, 12)}…` : '';

  const summaryText = `OAP v0.${version} [${DOMAIN_LABELS[domain]}] ${catalogName} · Seq #${sequence} (${modeBadge}: ${countLabel})${pqBadge}${shardedBadge}${resetBadge}${locatorBadge} · ${hashAlgorithm}:${commitmentDigestHex.slice(0, 12)}…`;

  return {
    protocol: 'oap',
    version,
    modeCode,
    mode,
    domainCode,
    domain,
    namespaceHex,
    sequence,
    itemCount,
    hashCode,
    flags,
    hashAlgorithm,
    pqSigned,
    shardedSuperRoot,
    batonReset,
    commitmentDigestHex,
    slugHint,
    btihLocator,
    summaryText,
  };
}

/**
 * Builds a BitTorrent v1 recovery magnet link ONLY for a trusted lineage;
 * returns null for untrusted candidates or anchors without a BTIH locator
 * (oap.bitcoin-opreturn@0.6 §5: "Suppress automatic recovery links for untrusted lineages").
 */
export function oapRecoveryMagnetUri(
  anchor: OapDecodedAnchor,
  isTrustedLineage: boolean
): string | null {
  if (!isTrustedLineage || !anchor.btihLocator) {
    return null;
  }
  return `magnet:?xt=urn:btih:${anchor.btihLocator}&dn=oap-checkpoint`;
}

export interface OapVerifiedTip {
  txid: string;
  sequence: number;
  hasSpendableBatonVout1?: boolean;
}

/**
 * Verifies UTXO Baton continuity between the latest known tip for a lineage
 * and an incoming OAP transaction—requiring zero off-chain fetches.
 * Validates transaction layout (OP_RETURN at vout[0]) before applying the baton rule.
 */
export function verifyOapBatonLink(
  incoming: OapDecodedAnchor,
  txCtx: OapTxChainContext,
  previousVerifiedTip: OapVerifiedTip | null
): OapBatonStatus {
  if (txCtx.opReturnVout !== 0) {
    return 'unverified_spoof';
  }

  if (previousVerifiedTip === null && incoming.sequence === 0) {
    return 'genesis_baton';
  }

  const prevHadBaton = previousVerifiedTip?.hasSpendableBatonVout1 ?? true;
  if (
    previousVerifiedTip !== null &&
    prevHadBaton &&
    incoming.sequence === previousVerifiedTip.sequence + 1 &&
    txCtx.vin0PrevTxid != null &&
    txCtx.vin0PrevTxid.toLowerCase() === previousVerifiedTip.txid.toLowerCase() &&
    txCtx.vin0PrevVout === 1
  ) {
    return 'baton_verified';
  }

  if (incoming.batonReset) {
    return 'baton_reset_claim';
  }

  return 'unverified_spoof';
}

/**
 * Competing Flags Bit 3 (baton_reset) candidate evaluated under
 * oap.bitcoin-opreturn@0.6 §4.2 deterministic tie-breaking.
 */
export interface OapBatonResetCandidate {
  txid: string;
  blockHeight: number;
  txIndex: number;
  confirmations: number;
  authorityValid: boolean;
  commitmentValid: boolean;
  coldRecovery: boolean;
}

/**
 * Resolves competing Flags Bit 3 (baton_reset) claims at the same (lineage, sequence)
 * deterministically per oap.bitcoin-opreturn@0.6 §4.2:
 *  1. Require authorityValid, commitmentValid, and confirmations >= minConfirmations.
 *  2. Prefer a reset signed under an authority keyset rotated via the pre-committed
 *     cold slh-dsa-sha2-128s recovery key over any superseded hot keyset reset.
 *  3. At equal authority precedence, choose the lowest confirmed blockHeight,
 *     then lowest txIndex within the block (falling back to lexicographic txid).
 */
export function selectWinningBatonReset(
  candidates: readonly OapBatonResetCandidate[],
  minConfirmations: number = DEFAULT_RESET_FINALITY_CONFIRMATIONS
): string | null {
  const eligible = candidates.filter(
    (c) => c.authorityValid && c.commitmentValid && c.confirmations >= minConfirmations
  );
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    if (a.coldRecovery !== b.coldRecovery) return a.coldRecovery ? -1 : 1;
    if (a.blockHeight !== b.blockHeight) return a.blockHeight - b.blockHeight;
    if (a.txIndex !== b.txIndex) return a.txIndex - b.txIndex;
    return a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0;
  });
  return eligible[0].txid;
}

export interface OapLineageEvent {
  blockHeight: number;
  blockHash: string;
  txIndex: number;
  txid: string;
  status: OapBatonStatus;
  anchor: OapDecodedAnchor;
  hasSpendableBatonVout1: boolean;
  recoveryMagnetUri: string | null;
}

/**
 * Stateful explorer lineage tracker keyed strictly by (network, genesisTxid)
 * rather than the 8-byte namespace tag alone, supporting reorg rollback and
 * separating chain continuity from off-chain bundle verification.
 */
export class OapLineageTracker {
  readonly key: string;
  private steps: OapLineageEvent[] = [];
  private candidateResets: OapLineageEvent[] = [];
  private rejectedSpoofEntries: Array<{ txid: string; blockHeight: number }> = [];

  constructor(
    readonly network: string,
    readonly genesisTxid: string,
    readonly trusted: boolean = false
  ) {
    this.key = `${network}:${genesisTxid.toLowerCase()}`;
  }

  tip(): OapVerifiedTip | null {
    if (this.steps.length === 0) return null;
    const last = this.steps[this.steps.length - 1];
    return {
      txid: last.txid,
      sequence: last.anchor.sequence,
      hasSpendableBatonVout1: last.hasSpendableBatonVout1,
    };
  }

  history(): readonly OapLineageEvent[] {
    return this.steps;
  }

  resets(): readonly OapLineageEvent[] {
    return this.candidateResets;
  }

  spoofs(): readonly string[] {
    return this.rejectedSpoofEntries.map((s) => s.txid);
  }

  ingest(
    anchor: OapDecodedAnchor,
    txCtx: OapTxChainContext,
    approvedResetTxids?: ReadonlySet<string>
  ): OapBatonStatus {
    const height = txCtx.blockHeight ?? 0;
    const blockHash = txCtx.blockHash ?? '';
    const txIndex = txCtx.txIndex ?? 0;
    const currentTip = this.tip();
    const isTargetGenesis = txCtx.txid.toLowerCase() === this.genesisTxid.toLowerCase();

    // Another catalog's valid vout[0] seq=0 genesis that happens to share an 8-byte
    // namespace tag is an independent candidate genesis (§5), whether mined before or after ours.
    if (!isTargetGenesis && anchor.sequence === 0 && txCtx.opReturnVout === 0) {
      return 'candidate_genesis';
    }

    if (currentTip === null) {
      if (!isTargetGenesis) {
        return 'unverified_spoof';
      }
      if (txCtx.opReturnVout !== 0 || anchor.sequence !== 0) {
        this.rejectedSpoofEntries.push({ txid: txCtx.txid, blockHeight: height });
        return 'unverified_spoof';
      }
      const status: OapBatonStatus = this.trusted ? 'genesis_baton' : 'candidate_genesis';
      this.steps.push({
        blockHeight: height,
        blockHash,
        txIndex,
        txid: txCtx.txid,
        status,
        anchor,
        hasSpendableBatonVout1: txCtx.hasSpendableBatonVout1,
        recoveryMagnetUri: oapRecoveryMagnetUri(anchor, this.trusted),
      });
      return status;
    }

    if (anchor.namespaceHex !== this.steps[0].anchor.namespaceHex) {
      return 'unverified_spoof';
    }

    const status = verifyOapBatonLink(anchor, txCtx, currentTip);
    const ev: OapLineageEvent = {
      blockHeight: height,
      blockHash,
      txIndex,
      txid: txCtx.txid,
      status,
      anchor,
      hasSpendableBatonVout1: txCtx.hasSpendableBatonVout1,
      recoveryMagnetUri: oapRecoveryMagnetUri(anchor, this.trusted && status === 'baton_verified'),
    };

    if (status === 'baton_verified') {
      this.steps.push(ev);
      return status;
    }
    if (status === 'baton_reset_claim') {
      this.candidateResets.push(ev);
      if (
        approvedResetTxids?.has(txCtx.txid) &&
        anchor.sequence === currentTip.sequence + 1
      ) {
        ev.recoveryMagnetUri = oapRecoveryMagnetUri(anchor, this.trusted);
        this.steps.push(ev);
      }
      return status;
    }

    this.rejectedSpoofEntries.push({ txid: txCtx.txid, blockHeight: height });
    return 'unverified_spoof';
  }

  /** Rolls back orphaned blocks strictly above keepHeight during a chain reorganization. */
  rollbackToHeight(keepHeight: number): void {
    this.steps = this.steps.filter((s) => s.blockHeight <= keepHeight);
    this.candidateResets = this.candidateResets.filter((s) => s.blockHeight <= keepHeight);
    this.rejectedSpoofEntries = this.rejectedSpoofEntries.filter((s) => s.blockHeight <= keepHeight);
  }
}
