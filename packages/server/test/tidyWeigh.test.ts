import { describe, expect, it } from 'vitest';
import type { Book, TidyRunResponse } from '@lectern/shared';
import type { MatchResult } from '../src/tidy/propose.js';
import { mergeBooks, sameWork, weigh, type SourceMatch } from '../src/tidy/weigh.js';
import { json } from './fixtures.js';
import { testApp } from './helpers.js';

const book = (title: string, extra: Partial<Book> = {}): Book => ({ title, authors: ['Brandon Sanderson'], ...extra });
const m = (source: SourceMatch['source'], status: MatchResult['status'], b?: Book, extra: Partial<MatchResult> = {}): SourceMatch => ({
  source,
  result: { status, book: b, ...extra },
});
const current = { series: [] };

describe('weighing the sources', () => {
  it('knows when two sources describe the same book', () => {
    expect(sameWork(book('The Final Empire'), book('Mistborn: The Final Empire'))).toBe(true);
    expect(sameWork(book('X', { isbn: '978-0-7653-1178-8' }), book('Y', { isbn: '9780765311788' }))).toBe(true);
    expect(sameWork(book('Monster Girl Islands 9'), book('Monster Girl Islands 5'))).toBe(false);
    expect(sameWork(book('Dune'), { title: 'Dune', authors: ['Someone Else'] })).toBe(false);
  });

  it('merges: the most trusted source first, the others filling gaps', () => {
    const audible = m('audible', 'fix', book('The Final Empire', { asin: 'B002UZMLXM', narrators: ['Michael Kramer'] }));
    const google = m('google', 'fix', book('The Final Empire', { isbn: '9780765311788', publishedYear: 2006 }));
    expect(mergeBooks([audible, google], 'audiobook')).toMatchObject({ asin: 'B002UZMLXM', isbn: '9780765311788', publishedYear: 2006 });
    // For an ebook, an Audible ASIN and narrators belong to the audiobook: left out.
    const merged = mergeBooks([google, audible], 'ebook');
    expect(merged.asin).toBeUndefined();
    expect(merged.narrators).toBeUndefined();
  });

  it('another source agreeing settles a title that differed a little', () => {
    const w = weigh(current, [
      m('audible', 'unsure', book('Master Class 3'), { reason: 'Probably this book, but the title differs a little.' }),
      m('google', 'fix', book('Master Class 3')),
      m('openlibrary', 'not-found'),
    ], 'audiobook');
    expect(w).toMatchObject({ status: 'fix', sources: ['audible', 'google'] });
    expect(w.reason).toMatch(/Audible and Google Books agree/);
  });

  it('sources pointing to different books: needs a look', () => {
    const w = weigh(current, [
      m('audible', 'unsure', book('The Hero of Ages'), { reason: 'Probably this book, but the title differs a little.' }),
      m('google', 'fix', book('The Well of Ascension')),
      m('openlibrary', 'fix', book('The Well of Ascension')),
    ], 'audiobook');
    expect(w.status).toBe('unsure');
    expect(w.reason).toMatch(/point to different books/);
  });

  it('not on Audible: two agreeing sources make a fix, one alone is a maybe', () => {
    const both = weigh(current, [m('audible', 'not-found'), m('google', 'fix', book('Elantris')), m('openlibrary', 'fix', book('Elantris'))], 'audiobook');
    expect(both).toMatchObject({ status: 'fix', sources: ['google', 'openlibrary'] });
    const one = weigh(current, [m('audible', 'not-found'), m('google', 'fix', book('Elantris')), m('openlibrary', 'not-found')], 'audiobook');
    expect(one.status).toBe('unsure');
    expect(one.reason).toMatch(/Not found on Audible; only Google Books has it/);
  });

  it('a second source backing Audiobookshelf’s series keeps it', () => {
    const w = weigh({ series: [{ name: 'Demonic Education', number: '4' }] }, [
      m('audible', 'unsure', book('Demon Lord Academy 4', { series: [{ name: 'Demon Lord Academy', number: '4' }] }), {
        reason: 'Audible has this in “Demon Lord Academy”…',
        seriesDiffers: true,
      }),
      m('openlibrary', 'fix', book('Demon Lord Academy 4', { series: [{ name: 'Demonic Education', number: '4' }] })),
    ], 'audiobook');
    expect(w.seriesDiffers).toBe(false);
    expect(w.status).toBe('unsure');
    expect(w.reason).toMatch(/Open Library has Audiobookshelf’s series/);
  });

  it('nothing anywhere', () => {
    const w = weigh(current, [m('audible', 'not-found'), m('google', 'not-found'), m('openlibrary', 'not-found')], 'ebook');
    expect(w).toMatchObject({ status: 'not-found', reason: 'No close enough match on Audible, Google Books, Open Library.' });
  });
});

describe('a Tidy scan asks all three sources', () => {
  it('an ebook not on Audible gets its details and ISBN from Google Books and Open Library', async () => {
    const asked: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      asked.push(url.hostname);
      if (url.hostname === 'abs') {
        if (url.pathname === '/api/libraries') return json({ libraries: [{ id: 'lib1', name: 'Ebooks', mediaType: 'book', folders: [] }] });
        if (url.pathname === '/api/libraries/lib1/items') {
          return json({
            total: 1,
            results: [
              {
                id: 'li_1',
                relPath: 'Sanderson/Elantris',
                media: { coverPath: '/c.jpg', ebookFile: { ino: '1' }, audioFiles: [], metadata: { title: 'Elantris (Unabridged)', authors: [{ name: 'Brandon Sanderson' }], series: [] } },
              },
            ],
          });
        }
      }
      if (url.hostname === 'api.audible.com') return json({ products: [] });
      if (url.hostname === 'www.googleapis.com') {
        return json({ items: [{ id: 'g1', volumeInfo: { title: 'Elantris', authors: ['Brandon Sanderson'], publishedDate: '2005-04-21', language: 'en', industryIdentifiers: [{ type: 'ISBN_13', identifier: '9780765350374' }] } }] });
      }
      if (url.hostname === 'openlibrary.org') return json({ docs: [{ key: '/works/OL1', title: 'Elantris', author_name: ['Brandon Sanderson'], first_publish_year: 2005, isbn: ['9780765350374'] }] });
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const { app, asAdmin } = await testApp({ ABS_URL: 'http://abs', ABS_API_KEY: 'k' }, { fetch: fetchFn, tidy: { sleep: async () => {} } });
    await asAdmin({ method: 'POST', url: '/api/admin/tidy/scan', payload: { libraryId: 'lib1' } });
    await app.tidy.running;
    const res = (await asAdmin({ url: '/api/admin/tidy' })).json<TidyRunResponse>();
    const item = res.items[0]!;
    expect(item.status).toBe('fix');
    expect(item.proposed?.sources).toEqual(['google', 'openlibrary']);
    expect(item.changes).toEqual([
      { field: 'title', from: 'Elantris (Unabridged)', to: 'Elantris' },
      { field: 'isbn', from: '—', to: '9780765350374' },
      { field: 'publishedYear', from: '—', to: '2005' },
    ]);
    expect(asked).toContain('www.googleapis.com');
    expect(asked).toContain('openlibrary.org');
    await app.close();
  });
});
