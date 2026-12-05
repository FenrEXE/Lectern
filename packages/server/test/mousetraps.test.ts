import { describe, expect, it } from 'vitest';
import type { Mousetrap, MousetrapsResponse, Profile } from '@lectern/shared';
import { AUTO_RETRY_MS, CHECK_EVERY_MS, TRAP_DAILY_LIMIT } from '../src/mousetrap/service.js';
import { setSetting, type Db } from '../src/db.js';
import { json } from './fixtures.js';
import { cookieFrom, testApp, tmpDir } from './helpers.js';

const book = { title: 'The Final Empire', authors: ['Brandon Sanderson'], series: [{ name: 'Mistborn', number: '1' }] };
const onMam = {
  data: [
    {
      id: '1001',
      title: 'The Final Empire',
      author_info: '{"77": "Brandon Sanderson"}',
      series_info: '{"99": ["Mistborn", "1"]}',
      filetype: 'm4b',
      size: '653164134',
      seeders: '40',
      leechers: '0',
      lang_code: 'ENG',
    },
  ],
};

/** Save MAM account numbers, as the hourly check would. */
function saveStats(db: Db, now: number, unsat = { count: 10, limit: 50 }, ratio = 3) {
  const GiB = 1024 ** 3;
  setSetting(db, 'mam.stats', JSON.stringify({ ratio, uploadedBytes: ratio * 10 * GiB, downloadedBytes: 10 * GiB, unsat, checkedAt: now }));
}

/** An app whose MAM answers with `answer()` and a clock we control. */
async function setup(env: Record<string, string> = {}) {
  let now = Date.UTC(2026, 11, 2, 12);
  let answer: unknown = { error: 'Nothing returned, out of 0' };
  let mamCalls = 0;
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('myanonamouse')) {
      mamCalls++;
      return json(answer);
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const t = await testApp(
    { MAM_ID: 'cookie', ...env },
    {
      fetch: fetchFn,
      mam: { sleep: async () => {}, interfaceNames: () => [], now: () => now },
      mousetraps: { now: () => now, random: () => 0.5 },
    },
  );
  return {
    ...t,
    setAnswer: (a: unknown) => (answer = a),
    advance: (ms: number) => (now += ms),
    mamCalls: () => mamCalls,
    now: () => now,
  };
}

/** Give the admin profile an audiobook library folder. */
async function giveLibrary(asAdmin: (o: object) => Promise<{ json: () => unknown }>) {
  const me = ((await asAdmin({ url: '/api/auth/me' })).json() as { me: Profile }).me;
  await asAdmin({ method: 'PUT', url: `/api/admin/users/${me.id}`, payload: { libraries: { audiobook: { dir: tmpDir('lib') } } } });
}

describe('mousetraps', () => {
  it('waits about 12 hours between checks, then springs when the book turns up', async () => {
    const { app, asAdmin, advance, setAnswer, mamCalls } = await setup();
    const trap = (await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book } })).json<Mousetrap>();
    expect(trap).toMatchObject({ status: 'watching', mode: 'notify', checks: 0 });
    // The same book again is the same trap.
    const again = (await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book } })).json<Mousetrap>();
    expect(again.id).toBe(trap.id);

    await app.mousetraps.tick();
    expect(mamCalls()).toBe(0); // not due yet: nothing is asked when a trap is set

    advance(CHECK_EVERY_MS + 60_000);
    await app.mousetraps.tick();
    expect(mamCalls()).toBe(1);
    let list = (await asAdmin({ url: '/api/mousetraps' })).json<MousetrapsResponse>();
    expect(list.traps[0]).toMatchObject({ status: 'watching', checks: 1 });
    expect(list.budget).toEqual({ used: 1, limit: TRAP_DAILY_LIMIT });

    setAnswer(onMam);
    advance(CHECK_EVERY_MS + 60_000);
    await app.mousetraps.tick();
    list = (await asAdmin({ url: '/api/mousetraps' })).json<MousetrapsResponse>();
    expect(list.traps[0]).toMatchObject({ status: 'found', torrent: { id: '1001' } });
    await app.close();
  });

  it('adds automatically in auto mode, and says why when it can’t', async () => {
    const lib = tmpDir('lib');
    const { app, db, asAdmin, advance, setAnswer, now } = await setup({ QB_URL: 'http://qb:8080' });
    setAnswer(onMam);
    saveStats(db, now());
    const trap = (await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book, mode: 'auto' } })).json<Mousetrap>();

    // No library folder yet: found, with the reason, waiting for the owner.
    advance(CHECK_EVERY_MS + 60_000);
    await app.mousetraps.tick();
    let list = (await asAdmin({ url: '/api/mousetraps' })).json<MousetrapsResponse>();
    expect(list.traps[0]).toMatchObject({ status: 'found', message: expect.stringMatching(/couldn’t add/) });

    // With a library folder, "Add" works.
    const me = (await asAdmin({ url: '/api/auth/me' })).json().me as Profile;
    await asAdmin({ method: 'PUT', url: `/api/admin/users/${me.id}`, payload: { libraries: { audiobook: { dir: lib } } } });
    const added = (await asAdmin({ method: 'POST', url: `/api/mousetraps/${trap.id}/add` })).json<Mousetrap>();
    expect(added).toMatchObject({ status: 'added', requestId: expect.any(Number) });
    await app.close();
  });

  it('auto mode keeps unsatisfied slots free and waits, then adds once there’s room', async () => {
    const { app, db, asAdmin, advance, setAnswer, now, mamCalls } = await setup({ QB_URL: 'http://qb:8080' });
    await giveLibrary(asAdmin);
    setAnswer(onMam);
    saveStats(db, now(), { count: 46, limit: 50 }); // 4 free, but 5 are kept for adding by hand
    await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book, mode: 'auto' } });

    advance(CHECK_EVERY_MS + 60_000);
    await app.mousetraps.tick();
    let list = (await asAdmin({ url: '/api/mousetraps' })).json<MousetrapsResponse>();
    expect(list.traps[0]).toMatchObject({ status: 'found', message: expect.stringMatching(/Waiting to add it: .*kept free/) });
    const searches = mamCalls();

    // An hour later, still full: no new MAM search, still waiting.
    advance(AUTO_RETRY_MS);
    await app.mousetraps.tick();
    expect(mamCalls()).toBe(searches);

    // Room again: added on the next round.
    saveStats(db, now(), { count: 20, limit: 50 });
    advance(AUTO_RETRY_MS);
    await app.mousetraps.tick();
    list = (await asAdmin({ url: '/api/mousetraps' })).json<MousetrapsResponse>();
    expect(list.traps[0]).toMatchObject({ status: 'added', requestId: expect.any(Number) });
    await app.close();
  });

  it('auto mode never re-downloads a torrent you’ve snatched, and stops at the daily cap', async () => {
    const { app, db, asAdmin, advance, setAnswer, now } = await setup({ QB_URL: 'http://qb:8080' });
    await giveLibrary(asAdmin);
    saveStats(db, now());
    setAnswer({ data: [{ ...onMam.data[0], my_snatched: '1' }] });
    await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book, mode: 'auto' } });
    advance(CHECK_EVERY_MS + 60_000);
    await app.mousetraps.tick();
    let list = (await asAdmin({ url: '/api/mousetraps' })).json<MousetrapsResponse>();
    expect(list.traps[0]).toMatchObject({ status: 'found', message: expect.stringMatching(/downloaded this torrent before/) });

    // The cap: set it to 0 for today.
    await asAdmin({ method: 'PUT', url: '/api/admin/settings', payload: { options: { trapDailyAutoAdds: 0 } } });
    setAnswer(onMam);
    const other = { title: 'The Well of Ascension', authors: ['Brandon Sanderson'] };
    setAnswer({ data: [{ ...onMam.data[0], id: '1002', title: 'The Well of Ascension' }] });
    await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book: other, mode: 'auto' } });
    advance(CHECK_EVERY_MS + 60_000);
    saveStats(db, now());
    await app.mousetraps.tick();
    list = (await asAdmin({ url: '/api/mousetraps' })).json<MousetrapsResponse>();
    const well = list.traps.find((t) => t.book.title === 'The Well of Ascension');
    expect(well).toMatchObject({ status: 'found', message: expect.stringMatching(/automatic adds are used up/) });
    await app.close();
  });

  it('stays within its daily budget, and "Check now" can’t be hammered', async () => {
    const { app, db, asAdmin, advance, mamCalls } = await setup();
    const trap = (await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book } })).json<Mousetrap>();
    advance(CHECK_EVERY_MS + 60_000);
    const day = new Date(Date.UTC(2026, 11, 2, 12) + CHECK_EVERY_MS + 60_000).toISOString().slice(0, 10);
    db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, 0)").run(`mousetrap.checks.${day}`, String(TRAP_DAILY_LIMIT));
    await app.mousetraps.tick();
    expect(mamCalls()).toBe(0); // budget used up: nothing sent

    expect((await asAdmin({ method: 'POST', url: `/api/mousetraps/${trap.id}/check` })).statusCode).toBe(200);
    const second = await asAdmin({ method: 'POST', url: `/api/mousetraps/${trap.id}/check` });
    expect(second.statusCode).toBe(429);
    await app.close();
  });

  it('keeps each person’s traps to themselves', async () => {
    const { app, asAdmin, as } = await setup();
    await asAdmin({ method: 'POST', url: '/api/admin/users', payload: { name: 'Reader', password: 'reader-pass' } });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { name: 'Reader', password: 'reader-pass' } });
    const asReader = as(cookieFrom(login));
    const mine = (await asAdmin({ method: 'POST', url: '/api/mousetraps', payload: { kind: 'audiobook', book } })).json<Mousetrap>();
    expect((await asReader({ url: '/api/mousetraps' })).json<MousetrapsResponse>().traps).toEqual([]);
    expect((await asReader({ method: 'DELETE', url: `/api/mousetraps/${mine.id}` })).statusCode).toBe(404);
    expect((await asReader({ url: '/api/mousetraps?all=1' })).json<MousetrapsResponse>().traps).toEqual([]);
    expect((await asAdmin({ url: '/api/mousetraps?all=1' })).json<MousetrapsResponse>().traps).toHaveLength(1);
    await app.close();
  });
});
