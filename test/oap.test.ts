import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RESET_FINALITY_CONFIRMATIONS,
  OAP_MIN_BATON_SATS,
  OapLineageTracker,
  decodeOapOpReturn,
  isSpendableOapBatonOutput,
  oapRecoveryMagnetUri,
  selectWinningBatonReset,
  verifyOapBatonLink,
  type OapBatonResetCandidate,
  type OapBatonStatus,
  type OapTxChainContext,
} from '../src/oap';
import { parseRawBlock, txidOf } from '../src/blocks';
import { messageCardSvg } from '../src/og';
import { messageHeadline, protocolBlurb, renderMessageMarkdown } from '../src/seo';
import {
  decodeScript,
  decodeTx,
  hexToBytes,
  isClassifiable,
  isStorableProtocol,
  protocolLabel,
} from '../src/protocols';

interface BatonVectorCase {
  name: string;
  payloadHex: string;
  payloadByteLength: number;
  txid: string;
  prevTip: { txid: string; sequence: number } | null;
  vin0PrevTxid: string | null;
  vin0PrevVout: number | null;
  expectedCommitment: string;
  expectedBatonStatus: OapBatonStatus;
}

// Golden conformance vectors from OAP v0.5 suite 04-bitcoin-opreturn-baton
const GOLDEN_V05_CASES: BatonVectorCase[] = [
  {
    name: 'seq0_genesis_baton_with_slug',
    payloadHex:
      '4f4150050101c1930f20a2b661dd00000000000009ec01032b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b6e6f737472666163652e636f',
    payloadByteLength: 68,
    txid: '11'.repeat(32),
    prevTip: null,
    vin0PrevTxid: null,
    vin0PrevVout: null,
    expectedCommitment: '2b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b',
    expectedBatonStatus: 'genesis_baton',
  },
  {
    name: 'seq1_valid_weekly_delta_baton_spend',
    payloadHex:
      '4f4150050201c1930f20a2b661dd000000010000002f0103f4e6cd546d5bba539cea1e2bbf912dc25cc0d7e6b5e3986aaf5352fa44994a296e6f737472666163652e636f',
    payloadByteLength: 68,
    txid: '22'.repeat(32),
    prevTip: { txid: '11'.repeat(32), sequence: 0 },
    vin0PrevTxid: '11'.repeat(32),
    vin0PrevVout: 1,
    expectedCommitment: 'f4e6cd546d5bba539cea1e2bbf912dc25cc0d7e6b5e3986aaf5352fa44994a29',
    expectedBatonStatus: 'baton_verified',
  },
  {
    name: 'seq1_copycat_spoof_rejected_without_baton',
    payloadHex:
      '4f4150050201c1930f20a2b661dd000000010000002f0103f4e6cd546d5bba539cea1e2bbf912dc25cc0d7e6b5e3986aaf5352fa44994a296e6f737472666163652e636f',
    payloadByteLength: 68,
    txid: '99'.repeat(32),
    prevTip: { txid: '11'.repeat(32), sequence: 0 },
    vin0PrevTxid: 'aa'.repeat(32),
    vin0PrevVout: 0,
    expectedCommitment: 'f4e6cd546d5bba539cea1e2bbf912dc25cc0d7e6b5e3986aaf5352fa44994a29',
    expectedBatonStatus: 'unverified_spoof',
  },
  {
    name: 'seq2_hot_wallet_rotation_baton_reset_claim',
    payloadHex:
      '4f4150050201c1930f20a2b661dd000000020000000c010bf4e6cd546d5bba539cea1e2bbf912dc25cc0d7e6b5e3986aaf5352fa44994a296e6f737472666163652e636f',
    payloadByteLength: 68,
    txid: '33'.repeat(32),
    prevTip: { txid: '22'.repeat(32), sequence: 1 },
    vin0PrevTxid: 'bb'.repeat(32),
    vin0PrevVout: 0,
    expectedCommitment: 'f4e6cd546d5bba539cea1e2bbf912dc25cc0d7e6b5e3986aaf5352fa44994a29',
    expectedBatonStatus: 'baton_reset_claim',
  },
];

// Golden conformance vectors from OAP v0.6-draft.2 (spec/drafts/v0.6/vectors.json)
const GOLDEN_V06_ENVELOPES: Array<{ name: string; hex: string; expected: string }> = [
  {
    name: 'checkpoint_pack',
    hex: '4f4150060101c1930f20a2b661dd00000000000000000102000000000000000000000000000000000000000000000000000000000000000042544948897d18835046903ee8cd7d2c9afafc46f453a710',
    expected: '897d18835046903ee8cd7d2c9afafc46f453a710',
  },
  {
    name: 'full',
    hex: '4f4150060101c1930f20a2b661dd00000000000009ec01032b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b42544948000102030405060708090a0b0c0d0e0f10111213',
    expected: '000102030405060708090a0b0c0d0e0f10111213',
  },
  {
    name: 'short',
    hex: '4f4150060101c1930f20a2b661dd00000000000009ec01032b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b42544948000102030405060708090a0b0c0d0e0f101112',
    expected: 'reject',
  },
  {
    name: 'long',
    hex: '4f4150060101c1930f20a2b661dd00000000000009ec01032b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b42544948000102030405060708090a0b0c0d0e0f1011121330',
    expected: 'reject',
  },
  {
    name: 'unknown tag',
    hex: '4f4150060101c1930f20a2b661dd00000000000009ec01032b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b49504653000102030405060708090a0b0c0d0e0f10111213',
    expected: 'reject',
  },
  {
    name: 'missing locator',
    hex: '4f4150060101c1930f20a2b661dd00000000000009ec01012b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b',
    expected: 'reject',
  },
  {
    name: 'rotation',
    hex: '4f4150060401c1930f20a2b661dd00000000000009ec01012b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b',
    expected: 'no_locator',
  },
  {
    name: 'unexpected tail',
    hex: '4f4150060401c1930f20a2b661dd00000000000009ec01012b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b42544948000102030405060708090a0b0c0d0e0f10111213',
    expected: 'reject',
  },
];

function wrapOpReturnScriptHex(payloadHex: string): string {
  const byteLen = payloadHex.length / 2;
  if (byteLen <= 0x4b) {
    return '6a' + byteLen.toString(16).padStart(2, '0') + payloadHex;
  }
  return '6a4c' + byteLen.toString(16).padStart(2, '0') + payloadHex;
}

function buildLegacyTx(
  prevTxidDisplayHex: string,
  prevVout: number,
  outputs: Array<{ valueSats: number; scriptHex: string }>
): Uint8Array {
  const chunks: number[] = [];
  const pushU32LE = (v: number) => {
    chunks.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  };
  const pushU64LE = (v: number) => {
    pushU32LE(v >>> 0);
    pushU32LE(Math.floor(v / 0x100000000) >>> 0);
  };

  pushU32LE(2);
  chunks.push(1);
  const prevBytes = hexToBytes(prevTxidDisplayHex);
  for (let i = 31; i >= 0; i--) chunks.push(prevBytes[i]);
  pushU32LE(prevVout);
  chunks.push(0);
  pushU32LE(0xffffffff);

  chunks.push(outputs.length);
  for (const o of outputs) {
    pushU64LE(o.valueSats);
    const s = hexToBytes(o.scriptHex);
    chunks.push(s.length);
    for (const b of s) chunks.push(b);
  }
  pushU32LE(0);
  return new Uint8Array(chunks);
}

describe('OAP v0.5 & v0.6 OP_RETURN decoder and (network, genesisTxid) baton verifier', () => {
  it('passes all 4 OAP v0.5 golden conformance vectors without reinterpreting slugs as locators', () => {
    for (const tc of GOLDEN_V05_CASES) {
      const payload = hexToBytes(tc.payloadHex);
      expect(payload.length, tc.name).toBe(tc.payloadByteLength);

      const anchor = decodeOapOpReturn(payload);
      expect(anchor, tc.name).not.toBeNull();
      expect(anchor!.version, tc.name).toBe(5);
      expect(anchor!.namespaceHex, tc.name).toBe('c1930f20a2b661dd');
      expect(anchor!.commitmentDigestHex, tc.name).toBe(tc.expectedCommitment);
      expect(anchor!.slugHint, tc.name).toBe('nostrface.co');
      expect(anchor!.btihLocator, tc.name).toBeNull();

      const ctx: OapTxChainContext = {
        txid: tc.txid,
        opReturnVout: 0,
        hasSpendableBatonVout1: true,
        vin0PrevTxid: tc.vin0PrevTxid,
        vin0PrevVout: tc.vin0PrevVout,
      };
      expect(verifyOapBatonLink(anchor!, ctx, tc.prevTip), tc.name).toBe(tc.expectedBatonStatus);
    }
  });

  it('passes all OAP v0.6-draft.2 BTIH locator & envelope framing vectors', () => {
    for (const tc of GOLDEN_V06_ENVELOPES) {
      const dec = decodeOapOpReturn(hexToBytes(tc.hex));
      if (tc.expected === 'reject') {
        expect(dec, tc.name).toBeNull();
      } else if (tc.expected === 'no_locator') {
        expect(dec, tc.name).not.toBeNull();
        expect(dec!.version, tc.name).toBe(6);
        expect(dec!.btihLocator, tc.name).toBeNull();
        expect(dec!.slugHint, tc.name).toBeNull();
      } else {
        expect(dec, tc.name).not.toBeNull();
        expect(dec!.version, tc.name).toBe(6);
        expect(dec!.btihLocator, tc.name).toBe(tc.expected);
        expect(dec!.slugHint, tc.name).toBeNull();
      }
    }

    // Never reinterpret a v0.5 payload carrying "BTIH" bytes as a v0.6 locator
    const v05WithBtihBytes = hexToBytes(
      '4f4150050101c1930f20a2b661dd00000000000009ec01032b854c18f1807e1f13e90116ae68d99a6a03d2e9551ac6a877505e70445b1c0b42544948000102030405060708090a0b0c0d0e0f10111213'
    );
    const dec05 = decodeOapOpReturn(v05WithBtihBytes);
    expect(dec05?.version).toBe(5);
    expect(dec05?.btihLocator).toBeNull();
  });

  it('tracks lineages by (network, genesisTxid), suppresses untrusted recovery magnets, and rolls back reorgs', () => {
    const seq0 = decodeOapOpReturn(
      hexToBytes(
        '4f4150060101c1930f20a2b661dd000000000000000102037a7565e8b04a41fbb391fb5d92f94048ea7812d13468d7a03657f070572ed8af425449480101010101010101010101010101010101010101'
      )
    )!;
    const seq1Batch = decodeOapOpReturn(
      hexToBytes(
        '4f4150060301c1930f20a2b661dd00000001000000010201b3dd2ce2b3dabb90dd0954af0d69e8dbbf940f91e0a3118b56c98c7be5f44865'
      )
    )!;
    const seq2Rot = decodeOapOpReturn(
      hexToBytes(
        '4f4150060401c1930f20a2b661dd000000020000000102018bf04f2b779a3ff3f25200d8aaafa5a2b69e9abe7fc882c679e4ff1dea2b0f5d'
      )
    )!;
    const seq3Inc = decodeOapOpReturn(
      hexToBytes(
        '4f4150060201c1930f20a2b661dd00000003000000010203c41dd7740dc64905629b500cc89be9b72438dc9a68777b025c59368963cab789425449480303030303030303030303030303030303030303'
      )
    )!;

    // Untrusted candidate suppresses automatic magnet link
    expect(oapRecoveryMagnetUri(seq0, false)).toBeNull();
    expect(oapRecoveryMagnetUri(seq0, true)).toBe(
      'magnet:?xt=urn:btih:0101010101010101010101010101010101010101&dn=oap-checkpoint'
    );

    const trustedGenesis = '10'.repeat(32);
    const rivalGenesisSameNs = 'ff'.repeat(32);
    const tracker = new OapLineageTracker('mainnet', trustedGenesis, true);

    // Rival genesis with identical 8-byte namespace tag does NOT hijack tracker
    expect(
      tracker.ingest(seq0, {
        txid: rivalGenesisSameNs,
        blockHeight: 100,
        opReturnVout: 0,
        hasSpendableBatonVout1: true,
        vin0PrevTxid: null,
        vin0PrevVout: null,
      })
    ).toBe('candidate_genesis');
    expect(tracker.tip()).toBeNull();

    // Trusted genesis establishes tip
    expect(
      tracker.ingest(seq0, {
        txid: trustedGenesis,
        blockHeight: 101,
        opReturnVout: 0,
        hasSpendableBatonVout1: true,
        vin0PrevTxid: null,
        vin0PrevVout: null,
      })
    ).toBe('genesis_baton');

    const tx1 = '20'.repeat(32);
    expect(
      tracker.ingest(seq1Batch, {
        txid: tx1,
        blockHeight: 102,
        opReturnVout: 0,
        hasSpendableBatonVout1: true,
        vin0PrevTxid: trustedGenesis,
        vin0PrevVout: 1,
      })
    ).toBe('baton_verified');

    const tx2 = '30'.repeat(32);
    expect(
      tracker.ingest(seq2Rot, {
        txid: tx2,
        blockHeight: 103,
        opReturnVout: 0,
        hasSpendableBatonVout1: true,
        vin0PrevTxid: tx1,
        vin0PrevVout: 1,
      })
    ).toBe('baton_verified');

    // Orphaned block 104 followed by reorg rollback to height 103 & replacement tx3Prime at 104
    expect(
      tracker.ingest(seq3Inc, {
        txid: '40'.repeat(32),
        blockHeight: 104,
        opReturnVout: 0,
        hasSpendableBatonVout1: true,
        vin0PrevTxid: tx2,
        vin0PrevVout: 1,
      })
    ).toBe('baton_verified');
    expect(tracker.tip()?.sequence).toBe(3);

    tracker.rollbackToHeight(103);
    expect(tracker.tip()?.txid).toBe(tx2);
    expect(tracker.tip()?.sequence).toBe(2);

    const tx3Prime = '44'.repeat(32);
    expect(
      tracker.ingest(seq3Inc, {
        txid: tx3Prime,
        blockHeight: 104,
        opReturnVout: 0,
        hasSpendableBatonVout1: true,
        vin0PrevTxid: tx2,
        vin0PrevVout: 1,
      })
    ).toBe('baton_verified');
    expect(tracker.tip()?.txid).toBe(tx3Prime);
    expect(tracker.history()[3].recoveryMagnetUri).toBe(
      'magnet:?xt=urn:btih:0303030303030303030303030303030303030303&dn=oap-checkpoint'
    );
  });

  it('integrates cleanly with decodeScript, decodeTx, and protocolLabel for v0.5 and v0.6', () => {
    const script06 = wrapOpReturnScriptHex(GOLDEN_V06_ENVELOPES[0].hex);
    const op06 = decodeScript(script06, 0);
    expect(op06).toMatchObject({
      vout: 0,
      protocol: 'oap',
      op: 'full_checkpoint',
      tick: 'ns:c1930f20a2b661dd',
      amount: '0',
    });
    expect(op06?.text).toContain('OAP v0.6 [AI Models]');
    expect(op06?.text).toContain('btih:897d18835046');
    expect(protocolLabel('oap')).toBe('Open Archive Protocol');
    expect(isStorableProtocol('oap')).toBe(true);
    expect(isClassifiable('oap')).toBe(false);

    const tx = decodeTx([
      { scriptpubkey: script06, scriptpubkey_type: 'op_return', value: 0 },
      {
        scriptpubkey: '0014' + '22'.repeat(20),
        scriptpubkey_type: 'v0_p2wpkh',
        scriptpubkey_address: 'bc1qbatonutxo',
        value: 546,
      },
    ]);
    expect(tx.protocol).toBe('oap');
    expect(tx.recipient).toBe('bc1qbatonutxo');
  });

  it('verifies UTXO baton spending across raw Bitcoin block transactions', () => {
    const coinbaseTx = buildLegacyTx('00'.repeat(32), 0xffffffff, [
      { valueSats: 312_500_000, scriptHex: '0014' + '01'.repeat(20) },
    ]);
    const genesisOapTx = buildLegacyTx('ab'.repeat(32), 0, [
      { valueSats: 0, scriptHex: wrapOpReturnScriptHex(GOLDEN_V05_CASES[0].payloadHex) },
      { valueSats: 546, scriptHex: '0014' + '02'.repeat(20) },
    ]);

    const tmpHeader = new Uint8Array(80);
    const tmpBlock = new Uint8Array(80 + 1 + coinbaseTx.length + genesisOapTx.length);
    tmpBlock.set(tmpHeader, 0);
    tmpBlock[80] = 2;
    tmpBlock.set(coinbaseTx, 81);
    tmpBlock.set(genesisOapTx, 81 + coinbaseTx.length);
    const parsedTmp = parseRawBlock(tmpBlock, false);
    const genesisTxid = txidOf(tmpBlock, parsedTmp.txs[1]);

    const seq1OapTx = buildLegacyTx(genesisTxid, 1, [
      { valueSats: 0, scriptHex: wrapOpReturnScriptHex(GOLDEN_V05_CASES[1].payloadHex) },
      { valueSats: 546, scriptHex: '0014' + '03'.repeat(20) },
    ]);
    const spoofOapTx = buildLegacyTx('cd'.repeat(32), 0, [
      { valueSats: 0, scriptHex: wrapOpReturnScriptHex(GOLDEN_V05_CASES[1].payloadHex) },
      { valueSats: 546, scriptHex: '0014' + '04'.repeat(20) },
    ]);

    const fullBlock = new Uint8Array(
      80 + 1 + coinbaseTx.length + genesisOapTx.length + seq1OapTx.length + spoofOapTx.length
    );
    fullBlock[80] = 4;
    let off = 81;
    for (const part of [coinbaseTx, genesisOapTx, seq1OapTx, spoofOapTx]) {
      fullBlock.set(part, off);
      off += part.length;
    }

    const opTxs = parseRawBlock(fullBlock, true).txs;
    const [tx0, tx1, tx2] = opTxs;
    const dec0 = decodeOapOpReturn(hexToBytes(decodeScript(tx0.outputs[0].script)!.payload_hex))!;
    const dec1 = decodeOapOpReturn(hexToBytes(decodeScript(tx1.outputs[0].script)!.payload_hex))!;
    const dec2 = decodeOapOpReturn(hexToBytes(decodeScript(tx2.outputs[0].script)!.payload_hex))!;

    expect(
      verifyOapBatonLink(
        dec0,
        {
          txid: txidOf(fullBlock, tx0),
          opReturnVout: 0,
          hasSpendableBatonVout1: tx0.outputs[1].value >= 546,
          vin0PrevTxid: tx0.vin0PrevTxid,
          vin0PrevVout: tx0.vin0PrevVout,
        },
        null
      )
    ).toBe('genesis_baton');

    const tip0 = { txid: txidOf(fullBlock, tx0), sequence: dec0.sequence };
    expect(
      verifyOapBatonLink(
        dec1,
        {
          txid: txidOf(fullBlock, tx1),
          opReturnVout: 0,
          hasSpendableBatonVout1: tx1.outputs[1].value >= 546,
          vin0PrevTxid: tx1.vin0PrevTxid,
          vin0PrevVout: tx1.vin0PrevVout,
        },
        tip0
      )
    ).toBe('baton_verified');

    expect(
      verifyOapBatonLink(
        dec2,
        {
          txid: txidOf(fullBlock, tx2),
          opReturnVout: 0,
          hasSpendableBatonVout1: tx2.outputs[1].value >= 546,
          vin0PrevTxid: tx2.vin0PrevTxid,
          vin0PrevVout: tx2.vin0PrevVout,
        },
        tip0
      )
    ).toBe('unverified_spoof');
  });

  it('passes all 4 OAP v0.6-draft.3 baton_reset_tiebreak vectors (§4.2)', () => {
    expect(DEFAULT_RESET_FINALITY_CONFIRMATIONS).toBe(6);
    const cases: Array<{
      name: string;
      candidates: OapBatonResetCandidate[];
      expectedWinner: string | null;
    }> = [
      {
        name: 'cold_slh_dsa_recovery_overrides_earlier_hot_reset',
        candidates: [
          {
            txid: 'aaaa000000000000000000000000000000000000000000000000000000000001',
            blockHeight: 890100,
            txIndex: 1,
            confirmations: 12,
            authorityValid: true,
            commitmentValid: true,
            coldRecovery: false,
          },
          {
            txid: 'bbbb000000000000000000000000000000000000000000000000000000000002',
            blockHeight: 890103,
            txIndex: 4,
            confirmations: 9,
            authorityValid: true,
            commitmentValid: true,
            coldRecovery: true,
          },
        ],
        expectedWinner: 'bbbb000000000000000000000000000000000000000000000000000000000002',
      },
      {
        name: 'lowest_block_height_wins_within_same_auth_tier',
        candidates: [
          {
            txid: 'cccc000000000000000000000000000000000000000000000000000000000001',
            blockHeight: 890205,
            txIndex: 1,
            confirmations: 8,
            authorityValid: true,
            commitmentValid: true,
            coldRecovery: false,
          },
          {
            txid: 'dddd000000000000000000000000000000000000000000000000000000000002',
            blockHeight: 890201,
            txIndex: 9,
            confirmations: 12,
            authorityValid: true,
            commitmentValid: true,
            coldRecovery: false,
          },
        ],
        expectedWinner: 'dddd000000000000000000000000000000000000000000000000000000000002',
      },
      {
        name: 'lowest_tx_index_wins_in_same_block',
        candidates: [
          {
            txid: 'eeee000000000000000000000000000000000000000000000000000000000007',
            blockHeight: 890300,
            txIndex: 7,
            confirmations: 6,
            authorityValid: true,
            commitmentValid: true,
            coldRecovery: true,
          },
          {
            txid: 'eeee000000000000000000000000000000000000000000000000000000000002',
            blockHeight: 890300,
            txIndex: 2,
            confirmations: 6,
            authorityValid: true,
            commitmentValid: true,
            coldRecovery: true,
          },
        ],
        expectedWinner: 'eeee000000000000000000000000000000000000000000000000000000000002',
      },
      {
        name: 'unfinalized_or_unauthorized_candidates_rejected',
        candidates: [
          {
            txid: 'ffff000000000000000000000000000000000000000000000000000000000001',
            blockHeight: 890400,
            txIndex: 1,
            confirmations: 3,
            authorityValid: true,
            commitmentValid: true,
            coldRecovery: true,
          },
          {
            txid: 'ffff000000000000000000000000000000000000000000000000000000000002',
            blockHeight: 890390,
            txIndex: 1,
            confirmations: 13,
            authorityValid: false,
            commitmentValid: true,
            coldRecovery: true,
          },
        ],
        expectedWinner: null,
      },
    ];

    for (const tc of cases) {
      expect(selectWinningBatonReset(tc.candidates, 6), tc.name).toBe(tc.expectedWinner);
    }
  });

  it('validates spendable vout[1] batons, summaryText §5 claims, OG cards, and Markdown output', () => {
    expect(OAP_MIN_BATON_SATS).toBe(546);
    expect(isSpendableOapBatonOutput({ value: 546, scriptpubkey: '0014' + '22'.repeat(20) })).toBe(true);
    expect(isSpendableOapBatonOutput({ value: 545, scriptpubkey: '0014' + '22'.repeat(20) })).toBe(false);
    // Burned OP_RETURN at vout[1] is unspendable even if >= 546 sats
    expect(isSpendableOapBatonOutput({ value: 1000, scriptpubkey: '6a04deadbeef' })).toBe(false);
    expect(isSpendableOapBatonOutput({ value: 1000, script: new Uint8Array([0x6a, 0x01, 0x00]) })).toBe(false);

    // Both v0.5 and v0.6 must expose PQ bit strictly as 'PQ-claim' (§5), full 16-hex ns tag, and distinct Batch label
    const v05 = decodeOapOpReturn(hexToBytes(GOLDEN_V05_CASES[0].payloadHex))!;
    expect(v05.summaryText).toContain('PQ-claim');
    expect(v05.summaryText).not.toMatch(/· PQ ·/);

    const v06Batch = decodeOapOpReturn(
      hexToBytes(
        '4f4150060301c1930f20a2b661dd00000001000000010205b3dd2ce2b3dabb90dd0954af0d69e8dbbf940f91e0a3118b56c98c7be5f44865'
      )
    )!;
    expect(v06Batch.summaryText).toContain('ns:c1930f20a2b661dd');
    expect(v06Batch.summaryText).toContain('(Batch: +1 batch items)');
    expect(v06Batch.summaryText).toContain('PQ-claim');
    expect(v06Batch.summaryText).toContain('Sharded');

    const fullHex = GOLDEN_V06_ENVELOPES[0].hex;
    const oapMsg = {
      id: 99,
      txid: '12'.repeat(32),
      address: 'bc1qbatonutxo',
      content: decodeOapOpReturn(hexToBytes(fullHex))!.summaryText,
      category: null,
      likes: 0,
      is_mempool: 0,
      created_at: '2026-12-18 00:00:00',
      block_time: 1_766_000_000,
      block_height: 890_100,
      raw_hex: null,
      fee_sats: 420,
      fee_rate: 2.1,
      collection_id: null,
      protocol: 'oap',
      recipient: 'bc1qbatonutxo',
      ops: [
        {
          vout: 0,
          protocol: 'oap',
          op: 'full_checkpoint',
          tick: 'ns:c1930f20a2b661dd',
          amount: '0',
          payload_hex: fullHex,
        },
      ],
      oap_baton: {
        op_return_vout: 0,
        layout_valid: true,
        vin0_prev_txid: null,
        vin0_prev_vout: null,
        baton_vout1_sats: 546,
        baton_address: 'bc1qbatonutxo',
        baton_spendable: true,
        continuity_status: 'genesis_anchor' as const,
        prev_anchor: null,
        next_anchors: [],
      },
    };

    const svg = messageCardSvg(oapMsg, '');
    expect(svg).toContain('OPEN ARCHIVE PROTOCOL');
    expect(svg).toContain('BITCOIN OP_RETURN ANCHOR');
    expect(svg).not.toContain('UNCLASSIFIED');
    expect(svg).not.toContain('UNTRACKED ADDRESS');

    expect(protocolBlurb('oap')).toContain('Open Archive Protocol');
    expect(messageHeadline(oapMsg)).toBe('Open Archive Protocol v0.6 Seq #0 (ns:c1930f20a2b661dd)');
    const md = renderMessageMarkdown('https://opreturn.xyz', oapMsg);
    expect(md).toContain('# Open Archive Protocol v0.6 Anchor');
    expect(md).toContain('`897d18835046903ee8cd7d2c9afafc46f453a710`');
    expect(md).toContain('`genesis_anchor` (vout[1]: 546 sats)');
  });
});
