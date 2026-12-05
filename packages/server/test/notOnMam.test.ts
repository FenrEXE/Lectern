import { describe, expect, it } from 'vitest';
import type { NotOnMamResponse } from '@lectern/shared';
import { onMamAlready } from '../src/search/notOnMam.js';
import { audibleMistborn, fakeFetch, json, mamFinalEmpire } from './fixtures.js';
import { testApp } from './helpers.js';

const torrent = (title: string, authors: string[], series: Array<{ name: string; number?: string }> = []) =>
  ({ title, authors, series }) as Parameters<typeof onMamAlready>[1][number];

describe('is it on MAM already?', () => {
  const book = { title: 'The Well of Ascension', authors: ['Brandon Sanderson'], series: [{ name: 'Mistborn', number: '2' }] };

  it('the same title by the same writer, extras aside', () => {
    expect(onMamAlready(book, [torrent('The Well of Ascension (Unabridged)', ['Brandon Sanderson'])])).toBe(true);
    expect(onMamAlready(book, [torrent('The Well of Ascension', ['Someone Else'])])).toBe(false);
  });

  it('a series pack that includes the book counts', () => {
    expect(onMamAlready(book, [torrent('Mistborn Era One', ['Brandon Sanderson'], [{ name: 'Mistborn', number: '01-03' }])])).toBe(true);
    expect(onMamAlready(book, [torrent('Mistborn 4-6', ['Brandon Sanderson'], [{ name: 'Mistborn', number: '4-6' }])])).toBe(false);
  });
});

describe('GET /api/search/not-on-mam', () => {
  it('lists books Audible knows that the MAM search didn’t find, without asking MAM again', async () => {
    let mamCalls = 0;
    const f = fakeFetch([
      // MAM only has book 1.
      [/myanonamouse/, () => (mamCalls++, json({ ...mamFinalEmpire, data: mamFinalEmpire.data.slice(0, 2) }))],
      [/api\.audible\.com/, () => json(audibleMistborn)],
      [/googleapis/, () => json({ items: [] })],
    ]);
    const { app, asAdmin } = await testApp({ MAM_ID: 'cookie' }, { fetch: f, mam: { sleep: async () => {}, interfaceNames: () => [] } });

    // Before any search: nothing to compare with, so nothing shown (and still no MAM request).
    const early = (await asAdmin({ url: '/api/search/not-on-mam?q=mistborn&kind=audiobook' })).json<NotOnMamResponse>();
    expect(early).toEqual({ books: [], checked: false, partial: false });
    expect(mamCalls).toBe(0);

    await asAdmin({ url: '/api/search?q=mistborn&kind=audiobook' });
    expect(mamCalls).toBe(1);
    const res = (await asAdmin({ url: '/api/search/not-on-mam?q=mistborn&kind=audiobook' })).json<NotOnMamResponse>();
    expect(res.checked).toBe(true);
    expect(res.partial).toBe(false);
    expect(res.books.map((b) => b.title)).toEqual(['The Well of Ascension']);
    expect(res.books[0]).toMatchObject({ torrents: [], pack: false, authors: ['Brandon Sanderson'] });
    expect(mamCalls).toBe(1);
    await app.close();
  });
});
