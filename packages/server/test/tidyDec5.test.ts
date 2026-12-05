// Cases from the owner's screenshots of a Tidy scan (2026-12-05). Each one was
// a wrong proposal; these tests keep them fixed.
import { describe, expect, it } from 'vitest';
import type { Book, SeriesPosition, TidyBook } from '@lectern/shared';
import {
  asinIsAnotherBook,
  checkAsinMatch,
  chooseMatch,
  diff,
  finalProposal,
  isTagline,
  numberClash,
  sameSeries,
  seriesChange,
  toTidyBook,
} from '../src/tidy/propose.js';

const shelf = (title: string, authors: string[], series: SeriesPosition[], asin?: string): TidyBook => ({
  title,
  authors,
  narrators: ['Someone'],
  series,
  asin,
  hasCover: true,
  publishedYear: 2023,
});
const audible = (title: string, subtitle: string | undefined, authors: string[], series: SeriesPosition[], asin: string): Book => ({
  title,
  subtitle,
  authors,
  series,
  asin,
});
/** What Tidy would propose and change for a found book. */
const propose = (current: TidyBook, found: Book, seriesDiffers = false) => {
  const proposed = finalProposal(current, toTidyBook(found, current), seriesDiffers);
  return { proposed, changes: diff(current, proposed) };
};
const titleChange = (changes: ReturnType<typeof diff>) => changes.find((c) => c.field === 'title')?.to;

describe('Tidy: genre taglines are not book names', () => {
  it('knows a tagline from a real name', () => {
    for (const t of ['A Slice of Life Harem LitRPG', 'An Urban Fantasy Adventure', 'A Monster Girl Men’s Fantasy', 'A Dark Fairy Tale Epic', 'A Mist Valley Slice of Life Adventure']) {
      expect(isTagline(t)).toBe(true);
    }
    for (const t of ['A Warm Place', 'Skulls and Stones', 'Probably the Last One', 'A Tale of Two Cities']) expect(isTagline(t)).toBe(false);
  });

  it('Master Class 3 keeps its title, just without “(Unabridged)”', () => {
    const current = shelf('Master Class 3 (Unabridged)', ['Virgil Knightley', 'Annabelle Hawthorne'], [{ name: 'Book 3' }]);
    const found = audible('Master Class 3', 'A Slice of Life Harem LitRPG', ['Virgil Knightley', 'Annabelle Hawthorne'], [{ name: 'Master Class', number: '3' }], 'B0CR4B3VYJ');
    const { changes } = propose(current, found);
    expect(titleChange(changes)).toBe('Master Class 3');
    // "Book 3" was never a series: it's replaced, and no "different series" doubt.
    expect(changes.find((c) => c.field === 'series')).toMatchObject({ from: 'Book 3', to: 'Master Class #3' });
    expect(checkAsinMatch(current, found).status).toBe('fix');
  });

  it('Demon Lord Academy 5 and Big and Bad', () => {
    const dla = shelf('Demon Lord Academy 5 (Unabridged)', ['Shane Hammond'], [{ name: 'Demonic Education', number: '5' }]);
    const dlaFound = audible('Demon Lord Academy 5', 'An Urban Fantasy Adventure (Demonic Education)', ['Shane Hammond'], [{ name: 'Demon Lord Academy', number: '5' }], 'B0FBGXGN61');
    expect(titleChange(propose(dla, dlaFound, true).changes)).toBe('Demon Lord Academy 5');

    const big = shelf('Big and Bad  (Unabridged)', ['Virgil Knightley', 'Yuki Knightley'], [{ name: 'Big &amp; Bad', number: '1' }]);
    const bigFound = audible('Big and Bad', 'Big and Bad: A Dark Fairy Tale Epic, Book 1', ['Virgil Knightley', 'Yuki Knightley'], [{ name: 'Big and Bad', number: '1' }], 'B0GZ9BG929');
    // "Big &amp; Bad" is the same series as "Big and Bad": no doubt about it.
    expect(checkAsinMatch(big, bigFound).status).toBe('fix');
    const { changes } = propose(big, bigFound);
    expect(titleChange(changes)).toBe('Big and Bad');
    // The HTML code is cleaned up; the series keeps its own spelling.
    expect(changes.find((c) => c.field === 'series')).toMatchObject({ to: 'Big & Bad #1' });
  });

  it('Primal Imperative 2: a junk "Book 2" series and a messy title', () => {
    const current = shelf('Book 02 - Primal Imperative 2 - Primal Imperative Series', ['Quentin Kilgore'], [{ name: 'Book 2' }]);
    const found = audible('Primal Imperative 2', 'A Monster Girl Men’s Fantasy', ['Quentin Kilgore'], [{ name: 'Primal Imperative', number: '2' }], 'B0BN2HMHZ8');
    expect(chooseMatch(current, [found]).status).not.toBe('not-found');
    expect(chooseMatch(current, [found]).seriesDiffers).toBeFalsy();
    expect(titleChange(propose(current, found).changes)).toBe('Primal Imperative 2');
  });

  it('Demon Lord Academy 4: a second series in the subtitle is not the title', () => {
    const current = shelf('Demon Lord Academy 4 (Unabridged)', ['Shane Hammond'], [{ name: 'Demonic Education', number: '4' }]);
    const found = audible('Demon Lord Academy 4', 'Demonic Education', ['Shane Hammond'], [{ name: 'Demon Lord Academy', number: '4' }], 'B0F3GR2TZQ');
    expect(titleChange(propose(current, found, true).changes)).toBe('Demon Lord Academy 4');
  });
});

describe('Tidy: the Blackwood Milk Farm books', () => {
  const found = (n: string, sub: string) =>
    audible('Blackwood Milk Farm', sub, ['Eden Redd'], [{ name: 'Blackwood Milk Farm', number: n }], `B0BMF${n}`);

  it('a title that already says more than Audible’s is kept', () => {
    const six = shelf('Blackwood Milk Farm, Book 6', ['Eden Redd'], [{ name: 'Blackwood Milk Farm', number: '6' }]);
    expect(titleChange(propose(six, found('6', 'A Mist Valley Slice of Life Adventure')).changes)).toBeUndefined();
    const three = shelf('Blackwood Milk Farm (Unabridged)', ['Eden Redd'], [{ name: 'Blackwood Milk Farm', number: '3' }]);
    expect(titleChange(propose(three, found('3', 'A Mist Valley Slice of Life Adventure, Book 3')).changes)).toBe('Blackwood Milk Farm');
  });

  it('a series called “1” is junk: book 1 becomes a plain fix', () => {
    const one = shelf('Blackwood Milk Farm', ['Eden Redd'], [{ name: '1' }]);
    const f = found('1', 'A Mist Valley Slice of Life Adventure');
    const match = chooseMatch(one, [f]);
    expect(match).toMatchObject({ status: 'fix' });
    expect(match.seriesDiffers).toBeFalsy();
    expect(propose(one, f).changes.find((c) => c.field === 'series')).toMatchObject({ from: '1', to: 'Blackwood Milk Farm #1' });
  });
});

describe('Tidy: another book in the same series is not this book', () => {
  it('“Island” and “Islands Series” are one series', () => {
    expect(sameSeries('Monster Girl Island', 'Monster Girl Islands Series')).toBe(true);
    expect(sameSeries('Big &amp; Bad', 'Big and Bad')).toBe(true);
  });

  it('titles that differ only by number clash', () => {
    expect(numberClash('Monster Girl Islands 9', 'Monster Girl Islands 5')).toBe(true);
    expect(numberClash('Monster Girl Islands 9', 'Monster Girl Islands 9 (Unabridged)')).toBe(false);
    expect(numberClash('Dune', 'Dune Messiah')).toBe(false);
  });

  it('Monster Girl Islands 9 carrying book 5’s ASIN: the ASIN is wrong, not the book', () => {
    const current = shelf('Monster Girl Islands 9', ['Logan Jacobs'], [{ name: 'Monster Girl Island', number: '9' }], 'B08GL63QF6');
    const byAsin = audible('Monster Girl Islands 5', undefined, ['Logan Jacobs'], [{ name: 'Monster Girl Islands Series', number: '5' }], 'B08GL63QF6');
    expect(asinIsAnotherBook(current, byAsin)).toBe(true);

    // Searching by title then only accepts book 9.
    const nine = audible('Monster Girl Islands 9', undefined, ['Logan Jacobs'], [{ name: 'Monster Girl Islands Series', number: '9' }], 'B09NINE');
    const match = chooseMatch(current, [byAsin, nine]);
    expect(match.book?.asin).toBe('B09NINE');
    expect(match.status).toBe('fix');
    const { changes } = propose(current, nine);
    expect(titleChange(changes)).toBeUndefined();
    expect(changes.find((c) => c.field === 'asin')).toMatchObject({ from: 'B08GL63QF6', to: 'B09NINE' });
  });

  it('with only book 5 on offer, book 9 is not found rather than renamed', () => {
    const current = shelf('Monster Girl Islands 8', ['Logan Jacobs'], [{ name: 'Monster Girl Island', number: '8' }]);
    const three = audible('Monster Girl Islands 3', undefined, ['Logan Jacobs'], [{ name: 'Monster Girl Islands Series', number: '3' }], 'B08B46JFFJ');
    expect(chooseMatch(current, [three]).status).toBe('not-found');
  });

  it('a series with nothing to fix stays as it is', () => {
    expect(seriesChange([{ name: 'Mistborn', number: '1' }], [{ name: 'Mistborn Saga', number: '1' }])).toBeUndefined();
  });
});
