import { describe, expect, it } from 'vitest';
import type { Profile } from '@lectern/shared';
import { sameBook } from '../src/library/owned.js';
import { json } from './fixtures.js';
import { testApp } from './helpers.js';

describe('same book?', () => {
  const entry = { title: 'The Final Empire', authors: ['Brandon Sanderson'], asin: 'B002UZMLXM' };

  it('matches by ASIN or ISBN whatever the title says', () => {
    expect(sameBook(entry, { title: 'Mistborn 1', authors: [], asin: 'b002uzmlxm' })).toBe(true);
    expect(sameBook({ title: 'X', authors: [], isbn: '978-0-7653-1178-8' }, { title: 'Y', authors: [], isbn: '9780765311788' })).toBe(true);
  });

  it('matches the same title by the same author, case and punctuation aside', () => {
    expect(sameBook(entry, { title: 'the final empire!', authors: ['Brandon Sanderson'] })).toBe(true);
    expect(sameBook({ title: 'Dune', authors: ['Frank Herbert'] }, { title: 'Dune', authors: ['frank herbert'] })).toBe(true);
    expect(sameBook({ title: 'Mistborn: The Final Empire', authors: ['Brandon Sanderson'] }, { title: 'The Final Empire', authors: ['Brandon Sanderson'] })).toBe(true);
  });

  it('doesn’t match another book in the series, or the same title by someone else', () => {
    expect(sameBook(entry, { title: 'The Well of Ascension', authors: ['Brandon Sanderson'] })).toBe(false);
    expect(sameBook({ title: 'Home', authors: ['Toni Morrison'] }, { title: 'Home', authors: ['Marilynne Robinson'] })).toBe(false);
    expect(sameBook({ title: 'Home', authors: [] }, { title: 'Home', authors: ['Marilynne Robinson'] })).toBe(false);
  });
});

describe('POST /api/library/has', () => {
  it('finds books in the profile’s Audiobookshelf library and in its Lectern requests', async () => {
    let reads = 0;
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/libraries/lib-a/items')) {
        reads++;
        expect(url).toContain('minified=1');
        return json({
          total: 1,
          results: [{ id: 'li_1', media: { metadata: { title: 'The Final Empire', authorName: 'Brandon Sanderson', asin: 'B002UZMLXM' } } }],
        });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const { app, db, asAdmin } = await testApp({ ABS_URL: 'http://abs', ABS_API_KEY: 'k' }, { fetch: fetchFn });
    const me = (await asAdmin({ url: '/api/auth/me' })).json().me as Profile;
    db.prepare('UPDATE users SET audiobook_abs_library = ? WHERE id = ?').run('lib-a', me.id);
    db.prepare(
      `INSERT INTO requests (kind, status, book_json, torrent_id, torrent_title, user_id, created_at, updated_at)
       VALUES ('audiobook', 'downloading', ?, '9', 't', ?, '', '')`,
    ).run(JSON.stringify({ title: 'The Hero of Ages', authors: ['Brandon Sanderson'] }), me.id);

    const books = [
      { id: 'a', title: 'The Final Empire', authors: ['Brandon Sanderson'] },
      { id: 'b', title: 'The Well of Ascension', authors: ['Brandon Sanderson'] },
      { id: 'c', title: 'The Hero of Ages', authors: ['Brandon Sanderson'] },
    ];
    const res = await asAdmin({ method: 'POST', url: '/api/library/has', payload: { kind: 'audiobook', books } });
    expect(res.json()).toEqual({ owned: { a: 'library', c: 'requested' }, checked: true });

    // The list is kept for a while: asking again doesn't read Audiobookshelf again.
    await asAdmin({ method: 'POST', url: '/api/library/has', payload: { kind: 'audiobook', books } });
    expect(reads).toBe(1);
    await app.close();
  });

  it('says "not checked" without an Audiobookshelf library, and never fails the page', async () => {
    const { app, asAdmin } = await testApp();
    const res = await asAdmin({
      method: 'POST',
      url: '/api/library/has',
      payload: { kind: 'ebook', books: [{ id: 'x', title: 'Dune', authors: ['Frank Herbert'] }] },
    });
    expect(res.json()).toEqual({ owned: {}, checked: false });
    await app.close();
  });
});
