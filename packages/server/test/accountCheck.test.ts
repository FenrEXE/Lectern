import { describe, expect, it } from 'vitest';
import type { MamStats } from '@lectern/shared';
import { checkAccount, pendingSince } from '../src/requests/accountCheck.js';
import { openMemoryDb, setSetting } from '../src/db.js';
import { testApp, tmpDir } from './helpers.js';

const GiB = 1024 ** 3;
const stats = (over: Partial<MamStats> = {}): MamStats => ({
  ratio: 3,
  uploadedBytes: 30 * GiB,
  downloadedBytes: 10 * GiB,
  unsat: { count: 10, limit: 50 },
  checkedAt: Date.UTC(2026, 11, 4, 12),
  ...over,
});
const none = { count: 0, bytes: 0 };

describe('account check', () => {
  it('lets a normal download through', () => {
    expect(checkAccount({ stats: stats(), pending: none, torrent: { sizeBytes: GiB } })).toEqual([]);
  });

  it('stops at the unsatisfied limit, counting downloads started since the last check', () => {
    expect(checkAccount({ stats: stats({ unsat: { count: 49, limit: 50 } }), pending: none, torrent: {} })).toEqual([]);
    const full = checkAccount({ stats: stats({ unsat: { count: 49, limit: 50 } }), pending: { count: 1, bytes: 0 }, torrent: {} });
    expect(full.map((p) => p.code)).toEqual(['unsat']);
    expect(full[0]!.message).toMatch(/about 50 of 50/);
  });

  it('keeps a reserve of unsatisfied slots for background adds', () => {
    const p = checkAccount({ stats: stats({ unsat: { count: 45, limit: 50 } }), pending: none, torrent: {}, unsatReserve: 5 });
    expect(p.map((x) => x.code)).toEqual(['unsat']);
    expect(p[0]!.message).toMatch(/5 are kept free/);
  });

  it('refuses a torrent bigger than the upload buffer, unless it’s freeleech', () => {
    // Buffer: 30 - 10 = 20 GiB, minus 15 GiB already on its way = 5 GiB.
    const pending = { count: 1, bytes: 15 * GiB };
    expect(checkAccount({ stats: stats(), pending, torrent: { sizeBytes: 6 * GiB } }).map((p) => p.code)).toEqual(['buffer']);
    expect(checkAccount({ stats: stats(), pending, torrent: { sizeBytes: 6 * GiB, freeleech: true } })).toEqual([]);
    expect(checkAccount({ stats: stats(), pending, torrent: { sizeBytes: 4 * GiB } })).toEqual([]);
  });

  it('applies a ratio floor only when asked, and never to freeleech', () => {
    const low = stats({ ratio: 1.2 });
    expect(checkAccount({ stats: low, pending: none, torrent: {} })).toEqual([]);
    expect(checkAccount({ stats: low, pending: none, torrent: {}, minRatio: 1.5 }).map((p) => p.code)).toEqual(['ratio']);
    expect(checkAccount({ stats: low, pending: none, torrent: { freeleech: true }, minRatio: 1.5 })).toEqual([]);
  });

  it('without saved stats: a person may add, a background add may not', () => {
    expect(checkAccount({ stats: null, pending: none, torrent: {} })).toEqual([]);
    expect(checkAccount({ stats: null, pending: none, torrent: {}, requireStats: true }).map((p) => p.code)).toEqual(['unknown']);
  });

  it('counts only downloads started after the stats were taken, and only what costs ratio', () => {
    const db = openMemoryDb();
    const insert = db.prepare(
      `INSERT INTO requests (kind, status, book_json, torrent_id, torrent_title, info_hash, size_bytes, freeleech, created_at, updated_at)
       VALUES ('audiobook', ?, '{}', '1', 't', ?, ?, ?, ?, ?)`,
    );
    const before = '2026-12-04T11:00:00.000Z';
    const after = '2026-12-04T13:00:00.000Z';
    insert.run('downloading', 'h1', 100, 0, before, before); // already in MAM's numbers
    insert.run('downloading', 'h2', 200, 0, after, after);
    insert.run('done', 'h3', 400, 1, after, after); // freeleech: one more unsatisfied, no ratio
    insert.run('failed', null, 800, 0, after, after); // never reached the torrent client
    expect(pendingSince(db, Date.UTC(2026, 11, 4, 12))).toEqual({ count: 2, bytes: 200 });
  });
});

describe('POST /api/requests with the account check', () => {
  it('answers 409 with the reason, and "force" adds anyway', async () => {
    const lib = tmpDir('lib');
    const fetchFn = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const { app, db, asAdmin } = await testApp(
      { MAM_ID: 'cookie', QB_URL: 'http://qb:8080', LIBRARY_AUDIOBOOKS_DIR: lib },
      { fetch: fetchFn, mam: { sleep: async () => {}, interfaceNames: () => ['wg0'] } },
    );
    setSetting(db, 'mam.stats', JSON.stringify(stats({ unsat: { count: 50, limit: 50 } })));
    // Give the admin profile its audiobook folder.
    const me = (await asAdmin({ url: '/api/auth/me' })).json().me as { id: number };
    await asAdmin({ method: 'PUT', url: `/api/admin/users/${me.id}`, payload: { libraries: { audiobook: { dir: lib } } } });

    const payload = {
      kind: 'audiobook',
      torrent: { id: '1001', title: 'The Final Empire', sizeBytes: GiB, freeleech: false },
      book: { title: 'The Final Empire', authors: ['Brandon Sanderson'] },
    };
    const refused = await asAdmin({ method: 'POST', url: '/api/requests', payload });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'account-check', error: expect.stringMatching(/unsatisfied/) });

    const forced = await asAdmin({ method: 'POST', url: '/api/requests', payload: { ...payload, force: true } });
    expect(forced.statusCode).toBe(200);
    expect(db.prepare('SELECT size_bytes, freeleech FROM requests').get()).toEqual({ size_bytes: GiB, freeleech: 0 });
    await app.close();
  });
});
