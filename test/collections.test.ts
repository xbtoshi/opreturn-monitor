import { beforeEach, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { clearAggregateMemo, deriveChain, listCollections, reconcileMonitored } from '../src/db';
import { generateLlmsTxt, generateOpenApiJson, renderCategoryMarkdown, renderFeedMarkdown } from '../src/seo';

type SeedCol = { name: string; slug: string; description: string; addresses: Array<{ address: string; label: string }> };
const cols = JSON.parse(readFileSync(new URL('../collections.json', import.meta.url), 'utf8')) as SeedCol[];
const binance = cols.find((c) => c.slug === 'binance-hack-ethereum-bulletin-board')!;

// BTC list of the FBI alert "North Korea Responsible for $6 Billion+ Binance Attack" (31 October 2026),
// in page order: https://www.fbi.gov/investigate/cyber/alerts/2026/north-korea-responsible-for-6-billion-binance-attack
const FBI_BTC = [
  'bc1qxrxujwxfnvz040jw76d26zhjdg5jura7hs968s',
  'bc1qepc70u3u476vgvg3hfcwjgu4mecxe2uchs4lag',
  'bc1qdfhmlrdvg4tm87zjl0vyf0xflp5ql50q3g88gw',
  'bc1qnq6jj9jmlf3945m3l8s0kxnqehrsga300k8t3s',
  'bc1q42flhayrzy3zh8lkyevw8qcjduurt9a35wlsyx',
  'bc1qz8hdwv8gmml0u96dsvnzsagz6krjyzxmgxupdp',
  'bc1qm2j6v3247khlwzxl7p9vqnfkghcllyhv9wjaat',
  'bc1q0ts8gaf9ht0rr4u02hr56f8thndqsc4kmkmfv3',
  'bc1q2wvz0kcsn4hqmajwtey30ud27fl25w8pveznn6',
  'bc1qalwnl7dtaa73fsq5tyn0ghfy3fgfpqkt69tca8',
  'bc1qjwdw6vrzq4vf6hckutvx4ucj86awwv99mxnz7w',
  'bc1qs3aej5tmcdz0vctz8y9rjcxtxg8v5385577s56',
  'bc1q63qrfrpsg5hh0zzn3kp2xx9vljl7dq7tatsjxp',
  'bc1qs6xnmhar38z44g2za93pv8ygdcwurrh8l87w3v',
  'bc1qg3nrzpuvq2pxqx74tcrywr09dc208ze96n3t53',
  'bc1qf5cyvv9w50tx9xx9s3xwsne0z87wvjj9l8a35u',
  'bc1qm8v88m5fy6kuq9myva2eemwycxqd3e0zcrs2l8',
  'bc1qrg025e2pgx0rwya2kpgtj30972p64jt0hn6zyt',
  'bc1qxg0l4p6xc50zuv9cl5f0l0wmaxjpg8wcy7s9ra',
];
const BC1P = 'bc1p0f7wmcnesrapznymf9ljdn04pudgmh96sqtrm9vmgqxdh666fh8qvn63r7';

describe('Binance board seed', () => {
  it('lists the 4 Ethereum wallets, then the FBI BTC addresses in order, then the bc1p receiver', () => {
    expect(binance.name).toBe('Binance Hack Bulletin Board');
    expect(binance.addresses).toHaveLength(24);
    expect(binance.addresses.slice(0, 4).every((a) => /^0x[0-9a-f]{40}$/.test(a.address))).toBe(true);
    expect(binance.addresses.slice(4, 23)).toEqual(FBI_BTC.map((address, i) => ({ address, label: `FBI-listed BTC address ${i + 1}` })));
    expect(binance.addresses[23]).toEqual({ address: BC1P, label: 'Binance hack BTC receiver (not on the FBI list)' });
  });

  // Checked per board, not globally: 1FeexV6… already sits in two Bitcoin boards (pre-existing, unrelated).
  it('shares no address with another board (one address belongs to one collection)', () => {
    const mine = new Set(binance.addresses.map((a) => a.address));
    expect(mine.size).toBe(binance.addresses.length);
    for (const c of cols.filter((x) => x !== binance)) for (const a of c.addresses) expect(mine.has(a.address)).toBe(false);
  });
});

describe('deriveChain', () => {
  it('is eth for 0x only, mixed for both, btc otherwise', () => {
    expect(deriveChain(4, 0)).toBe('eth');
    expect(deriveChain(4, 20)).toBe('mixed');
    expect(deriveChain(0, 8)).toBe('btc');
    expect(deriveChain(0, 0)).toBe('btc');
  });
});

/** D1 subset over node:sqlite with the real migrations applied. */
function sqliteD1(): { d1: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) raw.exec(readFileSync(new URL(f, dir), 'utf8'));
  const d1 = {
    prepare: (sql: string) => {
      let args: unknown[] = [];
      const stmt = {
        bind: (...a: unknown[]) => ((args = a), stmt),
        all: async () => ({ results: raw.prepare(sql).all(...(args as never[])) }),
        first: async () => raw.prepare(sql).get(...(args as never[])) ?? null,
        run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...(args as never[])).changes) } }),
      };
      return stmt;
    },
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;
  return { d1, raw };
}

describe('listCollections chain (real SQL)', () => {
  beforeEach(() => clearAggregateMemo());

  it('derives btc, eth and mixed from the stored address formats', async () => {
    const { d1, raw } = sqliteD1();
    const add = (id: number, name: string, addrs: string[]) => {
      raw.prepare('INSERT INTO collections (id, name, slug) VALUES (?, ?, ?)').run(id, name, name);
      for (const a of addrs) raw.prepare('INSERT INTO addresses (address, label, collection_id) VALUES (?, ?, ?)').run(a, a, id);
    };
    add(1, 'btc-only', ['bc1qa', '1Abc', '3Def']);
    add(2, 'eth-only', ['0x' + 'a'.repeat(40)]);
    add(3, 'binance', [...binance.addresses.map((a) => a.address)]);
    const byName = Object.fromEntries((await listCollections(d1)).map((c) => [c.name, c]));
    expect(byName['btc-only'].chain).toBe('btc');
    expect(byName['eth-only'].chain).toBe('eth');
    expect(byName['binance'].chain).toBe('mixed');
    expect(byName['binance'].address_count).toBe(24);
  });

  it('attaches history the block ingester stored before the BTC addresses were monitored', async () => {
    const { d1, raw } = sqliteD1();
    raw.prepare('INSERT INTO collections (id, name, slug) VALUES (9, ?, ?)').run(binance.name, binance.slug);
    for (const a of binance.addresses) raw.prepare('INSERT INTO addresses (address, label, collection_id) VALUES (?, ?, 9)').run(a.address, a.label);
    // As src/ingest.ts files an unmonitored tx: address = recipient = first non-OP_RETURN output, monitored_address NULL.
    const row = raw.prepare('INSERT INTO messages (txid, address, content, recipient) VALUES (?, ?, ?, ?)');
    row.run('a'.repeat(64), FBI_BTC[0], 'help me bro', FBI_BTC[0]);
    row.run('b'.repeat(64), BC1P, 'Hey hacker... please help', BC1P);
    // Limitation kept on purpose: only recipient/sender are matched, so a watched address that was not the first output stays unattached.
    row.run('c'.repeat(64), 'bc1qsomeoneelse', 'not ours', 'bc1qsomeoneelse');
    expect(await reconcileMonitored(d1)).toBe(2);
    const attached = raw.prepare('SELECT txid, monitored_address FROM messages WHERE monitored_address IS NOT NULL ORDER BY txid').all();
    expect(attached).toEqual([{ txid: 'a'.repeat(64), monitored_address: FBI_BTC[0] }, { txid: 'b'.repeat(64), monitored_address: BC1P }]);
    clearAggregateMemo();
    const [col] = await listCollections(d1);
    expect(col.message_count).toBe(2);
    expect(col.chain).toBe('mixed');
  });
});

describe('copy for the mixed board', () => {
  const OLD = /Binance Hack \(Ethereum\)|only non-Bitcoin|one Ethereum board/;

  it('no source, seed or test still calls it the Ethereum-only board', () => {
    const files = ['../collections.json', ...['seo.ts', 'index.ts', 'ui.ts', 'feedview.js', 'db.ts', 'evm.ts', 'types.ts'].map((f) => '../src/' + f), './evm.test.ts'];
    for (const f of files) expect(readFileSync(new URL(f, import.meta.url), 'utf8')).not.toMatch(OLD);
  });

  it('feed and category text cover Bitcoin plus the board’s Ethereum rows; llms.txt and OpenAPI describe both chains', () => {
    expect(renderFeedMarkdown('https://x.test')).toMatch(/every block of the Bitcoin chain[\s\S]*Binance hack board's Ethereum messages/);
    expect(renderCategoryMarkdown('https://x.test', 'Begging', 3)).toContain('Bitcoin OP_RETURN text, plus Ethereum input data on the Binance hack board');
    const llms = generateLlmsTxt('https://x.test');
    expect(llms).toContain('**Binance Hack Bulletin Board**');
    expect(llms).toContain('Bitcoin OP_RETURN messages to the 19 BTC addresses');
    expect(JSON.stringify(generateOpenApiJson('https://x.test'))).toContain('alongside Bitcoin OP_RETURN messages');
  });

  it('room page metadata no longer says every message is OP_RETURN', () => {
    const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(index).toContain("the on-chain conversation between monitored addresses");
    expect(index).toContain('${col.message_count} messages between');
    expect(index).not.toMatch(/OP_RETURN conversation|OP_RETURN messages between/);
  });
});
