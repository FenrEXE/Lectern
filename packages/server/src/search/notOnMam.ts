// "Not on MAM yet": books that match what was typed, according to Audible and
// Google Books, but that the MAM search didn't find. Search only lists what MAM
// has, so without this there'd be no way to find a book to set a mousetrap on.
//
// Costs MAM nothing: it reads the MAM search Lectern just saved (never sends a
// new one) and asks only the book info sources, whose answers are cached for a
// day. If there's no saved MAM search for these words, it says so and shows
// nothing, rather than guess.
//
// MAM answers at most 100 torrents a search. When it sent that many, a book
// missing from them might still be on MAM further down, so the answer says
// `partial` and the page words it carefully.
import {
  languageMatches,
  normalizeText,
  sameAuthor,
  titleSimilarity,
  type BookSuggestion,
  type FoundBook,
  type MediaKind,
  type NotOnMamResponse,
} from '@lectern/shared';
import type { MamClient } from '../mam/client.js';
import { seriesRanges, type ParsedTorrent } from '../mam/parse.js';
import { suggestBooks, type SuggestDeps } from './suggest.js';

/** Only books that clearly match what was typed (suggestions go down to 0.4). */
const MIN_SCORE = 0.6;
const MAX_BOOKS = 10;
/** MAM's most results per search: getting this many means there may be more. */
const MAM_PAGE = 100;

/** Title without bracketed extras like "(Unabridged)". */
const clean = (title: string) => normalizeText(title.replace(/\s*[([].*?[)\]]/g, '') || title);

const surname = (name: string) => normalizeText(name).split(' ').pop() ?? '';
const sameWriter = (a: string[], b: string[]) =>
  a.some((x) => b.some((y) => sameAuthor(x, y) || surname(x) === surname(y)));

/** Does MAM have this book: the same title by the same writer, or a pack covering its number? */
export function onMamAlready(book: Pick<BookSuggestion, 'title' | 'subtitle' | 'authors' | 'series'>, torrents: ParsedTorrent[]): boolean {
  const titles = [clean(book.title), book.subtitle ? clean(`${book.title} ${book.subtitle}`) : undefined].filter(Boolean) as string[];
  return torrents.some((t) => {
    if (book.authors.length && t.authors.length && !sameWriter(book.authors, t.authors)) return false;
    const theirs = clean(t.title);
    if (titles.some((mine) => titleSimilarity(mine, theirs) >= 0.8 || theirs.includes(mine) || mine.includes(theirs))) return true;
    // A series pack ("Books 1-3") that includes this book's number.
    return (book.series ?? []).some((mine) => {
      const n = Number(mine.number);
      if (!mine.number || Number.isNaN(n)) return false;
      return t.series.some(
        (s) => titleSimilarity(s.name, mine.name) >= 0.8 && seriesRanges(s.number).some(([from, to]) => n >= from && n <= to),
      );
    });
  });
}

export async function notOnMam(
  deps: SuggestDeps & { mam: MamClient },
  query: string,
  kind: MediaKind,
  options: { language: string },
): Promise<NotOnMamResponse> {
  // The search the page just ran. Never a new MAM request.
  const torrents = deps.mam.cachedSearch(query, kind);
  if (!torrents) return { books: [], checked: false, partial: false };

  const { suggestions } = await suggestBooks(deps, query, kind);
  const books: FoundBook[] = suggestions
    .filter((s) => s.score >= MIN_SCORE)
    .filter((s) => languageMatches(s.language, options.language))
    .filter((s) => !onMamAlready(s, torrents))
    .slice(0, MAX_BOOKS)
    .map(({ source: _source, score: _score, ...book }) => ({ ...book, pack: false, torrents: [] }));

  return { books, checked: true, partial: torrents.length >= MAM_PAGE };
}
