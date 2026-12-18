import { beforeEach, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import * as db from '../src/db';
import { reparseLegacy, reparseTextRows, sweepTags } from '../src/cron';
import { decodeTx, reparseContent } from '../src/protocols';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

interface BoundStmt {
  sql: string;
  args: SQLInputValue[];
}

/**
 * Real SQLite D1 harness backed by node:sqlite with all migrations 0001..0013
 * applied. Records every executed SELECT/UPDATE and provides EXPLAIN QUERY PLAN
 * inspection against the real schema and partial indexes.
 */
function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(new URL(file, MIGRATIONS_DIR), 'utf8');
    sqlite.exec(sql);
  }

  const executed: BoundStmt[] = [];

  function runBound(b: BoundStmt): { results: Record<string, unknown>[]; meta: { changes: number; last_row_id: number } } {
    executed.push(b);
    const trimmed = b.sql.trim();
    const stmt = sqlite.prepare(b.sql);
    if (/^(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(trimmed)) {
      const rows = stmt.all(...b.args) as Record<string, unknown>[];
      return { results: rows, meta: { changes: 0, last_row_id: 0 } };
    }
    const info = stmt.run(...b.args);
    return {
      results: [],
      meta: {
        changes: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
      },
    };
  }

  function makePrepared(sql: string, args: SQLInputValue[] = []): D1PreparedStatement {
    const bound: BoundStmt = { sql, args };
    return {
      bind: (...nextArgs: unknown[]) => makePrepared(sql, nextArgs as SQLInputValue[]),
      first: async <T = Record<string, unknown>>(col?: string) => {
        const { results } = runBound(bound);
        const row = results[0] ?? null;
        if (!row) return null as T;
        if (col) return (row[col] ?? null) as T;
        return row as unknown as T;
      },
      all: async <T = Record<string, unknown>>() => {
        const res = runBound(bound);
        return { results: res.results as unknown as T[], success: true, meta: res.meta } as unknown as D1Result<T>;
      },
      run: async () => {
        const res = runBound(bound);
        return { results: [], success: true, meta: res.meta } as unknown as D1Response;
      },
      raw: async () => [],
      // Attach internal handle for batch()
      __bound: bound,
    } as unknown as D1PreparedStatement;
  }

  const d1 = {
    prepare: (sql: string) => makePrepared(sql),
    batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
      sqlite.exec('SAVEPOINT d1_batch');
      try {
        const out = stmts.map((s) => {
          const b = (s as unknown as { __bound: BoundStmt }).__bound;
          const res = runBound(b);
          return { results: res.results as T[], success: true, meta: res.meta } as unknown as D1Result<T>;
        });
        sqlite.exec('RELEASE d1_batch');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK TO d1_batch');
        sqlite.exec('RELEASE d1_batch');
        throw e;
      }
    },
    exec: async (sql: string) => {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
    withSession: () => d1 as unknown as D1DatabaseSession,
  } as unknown as D1Database;

  function explain(b: BoundStmt): string[] {
    const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${b.sql}`).all(...b.args) as Array<{ detail: string }>;
    return rows.map((r) => String(r.detail));
  }

  return { sqlite, d1, executed, explain };
}

function txid(n: number): string {
  return n.toString(16).padStart(64, '0');
}

describe('D1 query plans & performance optimizations (migrations 0001..0013)', () => {
  beforeEach(() => db.clearAggregateMemo());

  it('serves protocol feeds (new & hot) and multi-protocol $LEAF secondary_ops with zero full scans or temp sorts', async () => {
    const { d1, executed, explain } = createSqliteD1();

    // Insert single-protocol ico-20 & crc-20 rows plus a dual-protocol $LEAF tx (ico-20 primary + crc-20 secondary)
    const leafDual = reparseContent('{"p":"ico-20","op":"transfer","tick":"LEAF","amt":"100"}\n{"p":"crc-20","op":"mint","tick":"LEAF"}');
    await db.insertMessage(d1, {
      txid: txid(1),
      address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
      content: '{"p":"ico-20","op":"transfer","tick":"LEAF","amt":"100"}\n{"p":"crc-20","op":"mint","tick":"LEAF"}',
      raw_hex: null,
      is_mempool: false,
      fee_sats: 500,
      fee_rate: 2,
      block_time: 1_700_000_200,
      block_height: 980_001,
      sender: 'bc1qsender1',
      protocol: leafDual.protocol,
      recipient: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
      monitored_address: null,
      content_hash: db.contentHash('dual-leaf'),
      ops: leafDual.ops,
    });

    for (let i = 2; i <= 6; i++) {
      const c = `{"p":"crc-20","op":"mint","tick":"LEAF","amt":"${i}"}`;
      const r = reparseContent(c);
      await db.insertMessage(d1, {
        txid: txid(i),
        address: 'bc1qaddr' + i,
        content: c,
        raw_hex: null,
        is_mempool: false,
        fee_sats: 300,
        fee_rate: 1,
        block_time: 1_700_000_000 + i * 50,
        block_height: 980_000 + i,
        sender: 'bc1qs' + i,
        protocol: r.protocol,
        recipient: 'bc1qaddr' + i,
        monitored_address: null,
        content_hash: db.contentHash(c),
        ops: r.ops,
      });
    }

    // Give likes to the dual-op tx (likes=5) and one primary crc-20 tx (likes=9)
    await db.addVote(d1, 1, 'v1', 'up');
    await d1.prepare('UPDATE messages SET likes = 5 WHERE id = 1').run();
    await d1.prepare('UPDATE messages SET likes = 9 WHERE id = 3').run();

    executed.length = 0;
    // /p/crc-20 sort=new must surface both primary crc-20 rows AND the dual-protocol txid(1)
    const pNew1 = await db.getMessages(d1, { protocol: 'crc-20', sort: 'new', limit: 3, kind: 'all' });
    const pNew2 = await db.getMessages(d1, {
      protocol: 'crc-20',
      sort: 'new',
      limit: 10,
      kind: 'all',
      before: pNew1.next_before ?? undefined,
    });
    const allNewTxids = [...pNew1.messages, ...pNew2.messages].map((m) => m.txid);
    // txid(4) and txid(1) share ts=1_700_000_200; id DESC tie-break puts id=4 before id=1
    expect(allNewTxids).toEqual([txid(6), txid(5), txid(4), txid(1), txid(3), txid(2)]);

    // /p/crc-20 sort=hot must order liked rows first (id=3 likes=9, id=1 likes=5), then unliked by ts DESC, across cursor boundary
    const pHot1 = await db.getMessages(d1, { protocol: 'crc-20', sort: 'hot', limit: 2, kind: 'all' });
    expect(pHot1.messages.map((m) => m.txid)).toEqual([txid(3), txid(1)]);
    expect(pHot1.next_before).toBeTruthy();
    const pHot2 = await db.getMessages(d1, {
      protocol: 'crc-20',
      sort: 'hot',
      limit: 2,
      kind: 'all',
      before: pHot1.next_before!,
    });
    const pHot3 = await db.getMessages(d1, {
      protocol: 'crc-20',
      sort: 'hot',
      limit: 5,
      kind: 'all',
      before: pHot2.next_before!,
    });
    expect([...pHot1.messages, ...pHot2.messages, ...pHot3.messages].map((m) => m.txid)).toEqual([
      txid(3),
      txid(1),
      txid(6),
      txid(5),
      txid(4),
      txid(2),
    ]);

    for (const q of executed.filter((s) => s.sql.trim().startsWith('SELECT'))) {
      const plan = explain(q).join(' | ');
      expect(plan, q.sql).not.toMatch(/SCAN messages\b(?! USING)/);
      expect(plan, q.sql).not.toMatch(/SCAN ops\b(?! USING)/);
      expect(plan, q.sql).not.toContain('USE TEMP B-TREE');
    }
  });

  it('serves ticker feeds, category feeds, and global text feeds with pinned indexes and zero temp B-trees', async () => {
    const { d1, executed, explain } = createSqliteD1();

    for (let i = 1; i <= 5; i++) {
      const c = `{"p":"ico-20","op":"mint","tick":"LEAF","amt":"${i * 10}"}`;
      const r = reparseContent(c);
      await db.insertMessage(d1, {
        txid: txid(100 + i),
        address: 'bc1qt' + i,
        content: c,
        raw_hex: null,
        is_mempool: false,
        fee_sats: 200,
        fee_rate: 1,
        block_time: 1_700_010_000 + i * 10,
        block_height: 980_100 + i,
        sender: 'bc1qs' + i,
        protocol: r.protocol,
        recipient: 'bc1qt' + i,
        monitored_address: null,
        content_hash: db.contentHash(c),
        ops: r.ops,
      });
    }
    await d1.prepare('UPDATE messages SET likes = 12 WHERE txid = ?').bind(txid(102)).run();

    for (let i = 1; i <= 4; i++) {
      const msg = `Human haiku number ${i}`;
      await db.insertMessage(d1, {
        txid: txid(200 + i),
        address: 'bc1qh' + i,
        content: msg,
        raw_hex: null,
        is_mempool: false,
        fee_sats: 250,
        fee_rate: 1,
        block_time: 1_700_020_000 + i * 10,
        block_height: 980_200 + i,
        sender: 'bc1qhs' + i,
        protocol: 'text',
        recipient: 'bc1qh' + i,
        monitored_address: null,
        content_hash: db.contentHash(msg),
        ops: [{ vout: 0, protocol: 'text', op: null, tick: null, amount: null, text: msg, payload_hex: '' }],
      });
    }
    await db.setCategories(d1, [
      { id: 6, category: 'Haiku / Philosophical' },
      { id: 7, category: 'Haiku / Philosophical' },
      { id: 8, category: 'Haiku / Philosophical' },
      { id: 9, category: 'Graffiti / Greetings' },
    ]);
    await d1.prepare('UPDATE messages SET likes = 7 WHERE id = 7').run();

    executed.length = 0;

    const tickHot1 = await db.getMessages(d1, { tick: 'LEAF', sort: 'hot', limit: 2, kind: 'all' });
    const tickHot2 = await db.getMessages(d1, {
      tick: 'LEAF',
      sort: 'hot',
      limit: 5,
      kind: 'all',
      before: tickHot1.next_before!,
    });
    expect([...tickHot1.messages, ...tickHot2.messages].map((m) => m.txid)).toEqual([
      txid(102),
      txid(105),
      txid(104),
      txid(103),
      txid(101),
    ]);

    const tickNew = await db.getMessages(d1, { tick: 'LEAF', sort: 'new', limit: 3, kind: 'all' });
    expect(tickNew.messages.map((m) => m.txid)).toEqual([txid(105), txid(104), txid(103)]);

    const catHot = await db.getMessages(d1, { category: 'Haiku / Philosophical', sort: 'hot', limit: 10, kind: 'text' });
    expect(catHot.messages.map((m) => m.id)).toEqual([7, 8, 6]);

    const catNew = await db.getMessages(d1, { category: 'Haiku / Philosophical', sort: 'new', limit: 10, kind: 'text' });
    expect(catNew.messages.map((m) => m.id)).toEqual([8, 7, 6]);

    const globalHot = await db.getMessages(d1, { kind: 'text', sort: 'hot', limit: 10, chain: 'btc' });
    expect(globalHot.messages.map((m) => m.id)).toEqual([7, 9, 8, 6]);

    for (const q of executed.filter((s) => s.sql.trim().startsWith('SELECT'))) {
      const plan = explain(q).join(' | ');
      expect(plan, q.sql).not.toMatch(/SCAN messages\b(?! USING)/);
      expect(plan, q.sql).not.toMatch(/SCAN ops\b(?! USING)/);
      expect(plan, q.sql).not.toContain('USE TEMP B-TREE');
    }
  });

  it('uses partial indexes for listTextRows, listTextRowsForReparse, listIndexNowCandidates, listMessagesNeedingDetail, and listFrequentTokenGroups', async () => {
    const { d1, executed, explain } = createSqliteD1();

    // Seed one legacy NULL-protocol row, one text row needing detail, and a 20x repeated tag group
    await d1
      .prepare(
        `INSERT INTO messages (txid, address, content, is_mempool, protocol, content_hash, ts, is_dup, dup_count)
         VALUES (?, 'bc1qlegacy', 'OUT:' || ?, 0, NULL, 'h_leg', 1700000000, 0, 1)`
      )
      .bind(txid(301), 'A'.repeat(64))
      .run();

    await db.insertMessage(d1, {
      txid: txid(302),
      address: 'bc1qhuman',
      content: 'gm from block 980639',
      raw_hex: null,
      is_mempool: false,
      fee_sats: null,
      fee_rate: null,
      block_time: 1_700_000_500,
      block_height: 980_639,
      sender: null,
      protocol: 'text',
      recipient: null,
      monitored_address: null,
      content_hash: db.contentHash('gm from block 980639'),
      ops: [{ vout: 0, protocol: 'text', op: null, tick: null, amount: null, text: 'gm from block 980639', payload_hex: '' }],
    });

    // Repeated short inscription tag (20x) that wasn't in TAG_WORDS
    const customTag = 'ZZTOP9';
    const tagHash = db.contentHash(customTag);
    for (let i = 0; i < 20; i++) {
      await db.insertMessage(d1, {
        txid: txid(400 + i),
        address: 'bc1qtagbox',
        content: customTag,
        raw_hex: null,
        is_mempool: false,
        fee_sats: 150,
        fee_rate: 1,
        block_time: 1_700_001_000 + i,
        block_height: 980_640,
        sender: 'bc1qspammer',
        protocol: 'text',
        recipient: 'bc1qtagbox',
        monitored_address: null,
        content_hash: tagHash,
        ops: [{ vout: 0, protocol: 'text', op: null, tick: null, amount: null, text: customTag, payload_hex: '' }],
      });
    }

    executed.length = 0;
    const textRows = await db.listTextRows(d1, 0, 50);
    expect(textRows.map((r) => r.txid)).toEqual([txid(301), txid(302), txid(419)]);

    const reparseRows = await db.listTextRowsForReparse(d1, 0, 5);
    expect(reparseRows.length).toBe(5);
    expect(reparseRows[0].txid).toBe(txid(301));

    const indexNow = await db.listIndexNowCandidates(d1, 0, 50);
    expect(indexNow.map((r) => r.txid)).toEqual([txid(302), txid(419)]);

    // Pass 1 yields text row txid(302), Pass 2 yields non-text/legacy row txid(301)
    const detail1 = await db.listMessagesNeedingDetail(d1, 10);
    expect(detail1.map((r) => r.txid)).toEqual([txid(302), txid(301)]);

    const tagGroups = await db.listFrequentTokenGroups(d1, 20, 10);
    expect(tagGroups).toEqual([{ address: 'bc1qtagbox', content_hash: tagHash, content: customTag, n: 20 }]);

    for (const q of executed.filter((s) => s.sql.trim().startsWith('SELECT'))) {
      const plan = explain(q).join(' | ');
      expect(plan, q.sql).not.toMatch(/SCAN messages\b(?! USING)/);
      expect(plan, q.sql).not.toContain('USE TEMP B-TREE');
    }

    // applyDetail marks detail_tries = 3 immediately even when recipient is null (OP_RETURN-only tx)
    await db.applyDetail(d1, txid(302), {
      sender: 'bc1qfound_sender',
      recipient: null,
      fee_sats: 410,
      fee_rate: 2.5,
      block_time: 1_700_000_500,
      block_height: 980_639,
    });
    expect((await db.listMessagesNeedingDetail(d1, 10)).map((r) => r.txid)).toEqual([txid(301)]);

    // sweepTags converts all 20 ZZTOP9 rows to protocol='tag' and untag restores them cleanly
    const swept = await sweepTags(d1, 20);
    expect(swept).toEqual({ groups: 1, rows: 20 });
    const tagFeed = await db.getMessages(d1, { protocol: 'tag', sort: 'new', limit: 10, kind: 'all' });
    expect(tagFeed.messages.length).toBe(1);
    expect(tagFeed.messages[0].dup_count).toBe(20);
    expect(await db.untag(d1, customTag)).toBe(20);

    // Batched reparseLegacy + reparseTextRows update protocols, secondary_ops, and stats rollups
    expect(await reparseLegacy(d1, 100)).toBe(1);
    await db.insertMessage(d1, {
      txid: txid(500),
      address: 'bc1qstale',
      content: 'SYMB:BTC-PERP',
      raw_hex: null,
      is_mempool: false,
      fee_sats: 200,
      fee_rate: 1,
      block_time: 1_700_002_000,
      block_height: 980_641,
      sender: 'bc1qs',
      protocol: 'text',
      recipient: 'bc1qstale',
      monitored_address: null,
      content_hash: db.contentHash('SYMB:BTC-PERP'),
      ops: [{ vout: 0, protocol: 'text', op: null, tick: null, amount: null, text: 'SYMB:BTC-PERP', payload_hex: '53594d423a4254432d50455250' }],
    });
    const rep = await reparseTextRows(d1, 0, 500);
    expect(rep.changed).toBe(1);
    expect(rep.next_after).toBeNull();
    const symbMsg = await db.getMessageByTxid(d1, txid(500));
    expect(symbMsg?.protocol).toBe('symb');
    expect(symbMsg?.ops?.[0]).toMatchObject({ protocol: 'symb', payload_hex: '53594d423a4254432d50455250' });
    const protos = await db.listProtocols(d1, 0);
    expect(protos.some((p) => p.protocol === 'symb' && p.count === 1)).toBe(true);
  });

  it('eliminates redundant updates when re-polling already-complete confirmed monitored transactions', async () => {
    const { d1, executed } = createSqliteD1();
    await db.createCollection(d1, 'Test Board', 'desc', 'test-board');
    await db.createAddress(d1, 'bc1qmon', 'Monitored', 1);

    const decoded = decodeTx([
      { scriptpubkey: '0014' + '11'.repeat(20), scriptpubkey_address: 'bc1qmon', value: 600 },
      { scriptpubkey: '6a0568656c6c6f' }, // "hello"
    ]);
    const payload = {
      txid: txid(900),
      address: 'bc1qmon',
      content: decoded.content,
      raw_hex: null,
      is_mempool: false,
      fee_sats: 300,
      fee_rate: 1.5,
      block_time: 1_700_005_000,
      block_height: 980_650,
      sender: 'bc1qalice',
      protocol: decoded.protocol,
      recipient: decoded.recipient,
      monitored_address: 'bc1qmon',
      content_hash: db.contentHash(decoded.content, decoded.ops[0]?.payload_hex),
      ops: decoded.ops,
    };

    expect(await db.insertMessage(d1, payload)).toBe(true);

    const status = await db.pollStatusForTxids(d1, [txid(900)]);
    expect(status.get(txid(900))).toEqual({
      is_mempool: 0,
      block_height: 980_650,
      monitored_address: 'bc1qmon',
      sender: 'bc1qalice',
      recipient: 'bc1qmon',
      fee_sats: 300,
    });

    // Even if insertMessage is called directly on an already-complete row, adoptExisting performs zero UPDATEs
    executed.length = 0;
    expect(await db.insertMessage(d1, payload)).toBe(false);
    expect(executed.filter((s) => s.sql.trim().startsWith('UPDATE')).length).toBe(0);
  });

  it('prevents copycat OAP spoof replays from collapsing or superseding genuine baton anchors, and traces/rolls back oap_anchors', async () => {
    const { d1 } = createSqliteD1();
    const seq0Hex =
      '4f4150060101c1930f20a2b661dd000000000000000102037a7565e8b04a41fbb391fb5d92f94048ea7812d13468d7a03657f070572ed8af425449480101010101010101010101010101010101010101';
    const seq1Hex =
      '4f4150060201c1930f20a2b661dd00000001000000010203c41dd7740dc64905629b500cc89be9b72438dc9a68777b025c59368963cab789425449480303030303030303030303030303030303030303';
    const seq2ResetHex =
      '4f4150060401c1930f20a2b661dd000000020000000102098bf04f2b779a3ff3f25200d8aaafa5a2b69e9abe7fc882c679e4ff1dea2b0f5d';

    const wrap = (h: string) => {
      const len = h.length / 2;
      return (len <= 0x4b ? '6a' + len.toString(16).padStart(2, '0') : '6a4c' + len.toString(16).padStart(2, '0')) + h;
    };

    const txGenesis = '10'.repeat(32);
    const txRivalGenesis = 'ff'.repeat(32);
    const txSeq1Valid = '20'.repeat(32);
    const txSeq1Copycat = '99'.repeat(32);
    const txSeq2Reset = '30'.repeat(32);
    const batonScript = '0014' + '22'.repeat(20);

    const storeOapTx = async (opts: {
      txid: string;
      payloadHex: string;
      height: number;
      txIndex: number;
      ts: number;
      vin0PrevTxid: string | null;
      vin0PrevVout: number | null;
    }) => {
      const decoded = decodeTx([
        { scriptpubkey: wrap(opts.payloadHex), value: 0 },
        { scriptpubkey: batonScript, scriptpubkey_address: 'bc1qbaton', value: 546 },
      ]);
      await db.insertMessage(d1, {
        txid: opts.txid,
        address: 'bc1qbaton',
        content: decoded.content,
        raw_hex: null,
        is_mempool: false,
        fee_sats: 300,
        fee_rate: 1.5,
        block_time: opts.ts,
        block_height: opts.height,
        sender: 'bc1qpublisher',
        protocol: decoded.protocol,
        recipient: 'bc1qbaton',
        monitored_address: null,
        content_hash: db.messageContentHash(decoded.protocol, opts.txid, decoded.content, decoded.ops[0]?.payload_hex),
        ops: decoded.ops,
      });
      const rec = db.buildOapAnchorRecord({
        txid: opts.txid,
        ops: decoded.ops,
        vout1: { value: 546, scriptpubkey: batonScript, address: 'bc1qbaton' },
        vin0PrevTxid: opts.vin0PrevTxid,
        vin0PrevVout: opts.vin0PrevVout,
        blockHeight: opts.height,
        blockHash: opts.height.toString(16).padStart(64, '0'),
        txIndex: opts.txIndex,
        isMempool: false,
        ts: opts.ts,
      });
      expect(rec).not.toBeNull();
      await db.upsertOapAnchors(d1, [rec!]);
    };

    await storeOapTx({ txid: txGenesis, payloadHex: seq0Hex, height: 890_100, txIndex: 1, ts: 1_766_000_000, vin0PrevTxid: 'aa'.repeat(32), vin0PrevVout: 0 });
    await storeOapTx({ txid: txRivalGenesis, payloadHex: seq0Hex, height: 890_100, txIndex: 2, ts: 1_766_000_001, vin0PrevTxid: 'bb'.repeat(32), vin0PrevVout: 0 });
    await storeOapTx({ txid: txSeq1Valid, payloadHex: seq1Hex, height: 890_101, txIndex: 1, ts: 1_766_000_600, vin0PrevTxid: txGenesis, vin0PrevVout: 1 });
    // Later copycat replay carrying identical payloadHex and identical recipient address 'bc1qbaton'
    await storeOapTx({ txid: txSeq1Copycat, payloadHex: seq1Hex, height: 890_102, txIndex: 1, ts: 1_766_001_200, vin0PrevTxid: 'cc'.repeat(32), vin0PrevVout: 0 });
    await storeOapTx({ txid: txSeq2Reset, payloadHex: seq2ResetHex, height: 890_102, txIndex: 2, ts: 1_766_001_201, vin0PrevTxid: 'dd'.repeat(32), vin0PrevVout: 0 });

    // Genuine Seq #1 anchor must NEVER be marked is_dup=1 by the newer copycat replay
    const validMsg = await db.getMessageByTxid(d1, txSeq1Valid);
    const spoofMsg = await db.getMessageByTxid(d1, txSeq1Copycat);
    expect(validMsg?.is_dup).toBe(0);
    expect(spoofMsg?.is_dup).toBe(0);
    expect(validMsg?.oap_baton?.continuity_status).toBe('baton_verified');
    expect(validMsg?.oap_baton?.prev_anchor?.txid).toBe(txGenesis);
    expect(spoofMsg?.oap_baton?.continuity_status).toBe('unverified_spoof');

    // Genesis anchor links forward to verified Seq #1
    const genMsg = await db.getMessageByTxid(d1, txGenesis);
    expect(genMsg?.oap_baton?.continuity_status).toBe('genesis_anchor');
    expect(genMsg?.oap_baton?.next_anchors).toHaveLength(1);
    expect(genMsg?.oap_baton?.next_anchors[0]).toMatchObject({ txid: txSeq1Valid, sequence: 1, baton_verified: true });

    // Lineage trace keyed strictly by ('mainnet', txGenesis) ignores rival genesis with same 8-byte namespace tag
    const lineage = await db.traceOapLineage(d1, txGenesis);
    expect(lineage).not.toBeNull();
    expect(lineage!.chain_only_observer).toBe(true);
    expect(lineage!.steps.map((s) => s.txid)).toEqual([txGenesis, txSeq1Valid]);
    expect(lineage!.tip).toEqual({ txid: txSeq1Valid, sequence: 1, baton_spendable: true });
    expect(lineage!.reset_claims.map((r) => r.txid)).toEqual([txSeq2Reset]);
    expect(lineage!.rejected_spoofs).toContain(txSeq1Copycat);
    expect(lineage!.steps.some((s) => s.txid === txRivalGenesis)).toBe(false);

    // Reorg rollback from height 890102 cleans up orphaned oap_anchors rows
    await db.rollbackFrom(d1, 890_102);
    const afterReorg = await db.traceOapLineage(d1, txGenesis);
    expect(afterReorg!.steps.map((s) => s.txid)).toEqual([txGenesis, txSeq1Valid]);
    expect(afterReorg!.reset_claims).toHaveLength(0);
    expect(afterReorg!.rejected_spoofs).toHaveLength(0);
  });
});
