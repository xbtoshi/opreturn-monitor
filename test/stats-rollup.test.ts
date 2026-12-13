import { beforeEach, describe, expect, it } from 'vitest';
import { clearAggregateMemo, listProtocols, listTicks, refreshStatsRollupIfStale, repairConfirmedFlags } from '../src/db';

/** Records every SQL string. agg_cache reads hit `cache`; other reads return `rows`. */
function captureDb(rows: Array<Record<string, unknown>>) {
  const sqls: string[] = [];
  const cache = new Map<string, { value: string; at: number }>();
  const db = {
    prepare: (sql: string) => {
      sqls.push(sql);
      let args: unknown[] = [];
      const stmt = {
        bind: (...a: unknown[]) => {
          args = a;
          return stmt;
        },
        first: async () => (sql.includes('agg_cache') ? cache.get(String(args[0])) ?? null : null),
        run: async () => ({ meta: { changes: 1 } }),
        all: async () => ({ results: rows }),
      };
      return stmt;
    },
    batch: async () => [],
  } as unknown as D1Database;
  return { db, sqls, cache };
}

describe('stats rollup', () => {
  beforeEach(() => clearAggregateMemo());

  it('reads all-time protocols from protocol_stats, not ops', async () => {
    const { db, sqls } = captureDb([{ protocol: 'text', count: 3, last_ts: 9 }]);
    await expect(listProtocols(db)).resolves.toEqual([{ protocol: 'text', count: 3, last_ts: 9 }]);
    expect(sqls.some((s) => s.includes('FROM protocol_stats'))).toBe(true);
    expect(sqls.some((s) => s.includes('FROM ops'))).toBe(false);
  });

  it('reads all-time ticks from tick_stats', async () => {
    const { db, sqls } = captureDb([{ protocol: 'stamp', tick: 'STAMP', count: 4, last_ts: 2 }]);
    await expect(listTicks(db, 'stamp', 0, 10)).resolves.toEqual([
      { protocol: 'stamp', tick: 'STAMP', count: 4, last_ts: 2 },
    ]);
    expect(sqls.some((s) => s.includes('FROM tick_stats'))).toBe(true);
    expect(sqls.some((s) => s.includes('FROM ops'))).toBe(false);
  });

  it('does not rescan ops while the rollup is fresh', async () => {
    const { db, sqls, cache } = captureDb([]);
    cache.set('stats_rollup', { value: '1', at: Date.now() });
    await expect(refreshStatsRollupIfStale(db)).resolves.toBe(false);
    expect(sqls.some((s) => s.includes('COUNT(DISTINCT'))).toBe(false);
  });

  it('repairs stuck mempool rows through the partial index', async () => {
    const { db, sqls } = captureDb([]);
    await repairConfirmedFlags(db);
    expect(sqls.some((s) => s.includes('INDEXED BY idx_messages_stale_mempool'))).toBe(true);
    expect(sqls.some((s) => s.includes('idx_messages_block_time'))).toBe(false);
  });

  it('rebuilds the rollup from ops once the stamp is old', async () => {
    const { db, sqls, cache } = captureDb([]);
    cache.set('stats_rollup', { value: '1', at: Date.now() - 7 * 60 * 60 * 1000 });
    await expect(refreshStatsRollupIfStale(db)).resolves.toBe(true);
    expect(sqls.some((s) => s.includes('INSERT INTO protocol_stats'))).toBe(true);
    expect(sqls.some((s) => s.includes('INSERT INTO tick_stats'))).toBe(true);
    expect(sqls.filter((s) => s.includes('FROM ops')).length).toBe(2);
  });
});
