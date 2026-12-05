// Tidy up, step 1: for one book already in Audiobookshelf, work out what its
// details should be and which ones differ. Pure functions, no network.
//
// Rules that keep this safe:
//  - only ever *set* a field from the matched book; never blank one out;
//  - the year and narrators are only filled in when they're missing (a
//    different narrator usually means a different recording, not a mistake);
//  - a series is never renamed just because Audible spells it differently
//    ("Paradox" vs "Paradox Series", "A Warm Place" vs "Warm Place"): that
//    would split a series in Audiobookshelf. Only a missing series is added,
//    or a wrong book number corrected;
//  - a match whose series is a different one entirely isn't trusted;
//  - a cover is only added when the book has none (an existing cover is left alone);
//  - a match is "fix" only when it's clearly the same book; anything less
//    certain is "unsure" and isn't selected unless the admin ticks it.
import {
  authorKey,
  normalizeText,
  sameAuthor,
  titleSimilarity,
  type Book,
  type SeriesPosition,
  type TidyBook,
  type TidyChange,
  type TidyStatus,
} from '@lectern/shared';

const CLEAR_TITLE = 0.9;
const LIKELY_TITLE = 0.7;

/**
 * The title without extras, for looking it up: "(Unabridged)", "[Dramatized]",
 * a leading "Book 08 -", and a trailing ": Paradox Series, Book 2".
 */
export const cleanTitle = (title: string): string =>
  title
    .replace(/\s*[([].*?[)\]]/g, '')
    .replace(/^\s*book\s*\d+(\.\d+)?\s*[-–:.]\s*/i, '')
    .replace(/\s*[-–:,]\s*[^-–:,]*\b(series|saga|trilogy|duology)\b.*$/i, '')
    .replace(/\s*[,:]\s*book\s*\d+.*$/i, '')
    .trim() || title;

/**
 * A series name with the parts that vary between sources removed, so
 * "Paradox", "Paradox Series" and "The Paradox Saga" all match, as do
 * "A Warm Place" and "Warm Place".
 */
export function seriesKey(name: string): string {
  return normalizeText(decodeEntities(name).replace(/&/g, ' and '))
    .replace(/^(the|a|an) /, '')
    .replace(/\b(series|saga|trilogy|duology|books|novels|collection)\b/g, '')
    .split(' ')
    // "Monster Girl Island" and "Monster Girl Islands" are the same series.
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * "Big &amp; Bad" → "Big & Bad". Some tools save names with HTML codes in
 * them; Audiobookshelf then shows them as they are.
 */
export function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/**
 * A "series" that is really just a number, left behind by a folder name:
 * "1", "Book 2", "#3". It's no series at all; its number is still useful.
 */
export function isJunkSeries(s: SeriesPosition): boolean {
  return /^\s*(?:book|vol(?:ume)?|part|#)?\s*\d+(?:\.\d+)?\s*$/i.test(s.name);
}

/** The book's real series: junk ones left out. */
export const realSeries = (series: SeriesPosition[]): SeriesPosition[] => series.filter((s) => !isJunkSeries(s));

/** The book number a junk series spells out ("Book 2" → "2"). */
const junkNumber = (series: SeriesPosition[]): string | undefined => {
  const junk = series.find(isJunkSeries);
  const m = junk ? /(\d+(?:\.\d+)?)/.exec(junk.name) : null;
  return junk?.number ?? (m ? String(Number(m[1])) : undefined);
};

/**
 * Genre taglines Audible puts in subtitles: "A Slice of Life Harem LitRPG",
 * "An Urban Fantasy Adventure", "A Monster Girl Men's Fantasy". They describe
 * the book; they aren't its name.
 */
const TAGLINE_END = new Set([
  'adventure', 'fantasy', 'litrpg', 'gamelit', 'rpg', 'epic', 'romance', 'romcom', 'novel', 'novella', 'tale', 'story',
  'saga', 'thriller', 'mystery', 'comedy', 'harem', 'series', 'cultivation', 'progression', 'isekai', 'apocalypse',
  'survival', 'opera', 'life', 'western', 'horror', 'quest', 'odyssey', 'romp',
]);
export function isTagline(text: string): boolean {
  const words = normalizeText(text).split(' ').filter(Boolean);
  if (words.length < 2 || !/^(a|an)$/.test(words[0]!)) return false;
  return TAGLINE_END.has(words[words.length - 1]!) || words.some((w) => w === 'litrpg' || w === 'gamelit' || w === 'harem');
}

/** Both have a series, and they're different series (not just spelled differently). */
/**
 * The same series, however each source writes it: equal keys, or one name
 * being the other with words added ("Solar Dragons" / "Solar Dragons Need
 * Love, Too!").
 */
export function sameSeries(a: string, b: string): boolean {
  const x = seriesKey(a);
  const y = seriesKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 5 && (long.startsWith(`${short} `) || long.endsWith(` ${short}`));
}

// Junk series ("1", "Book 2") never conflict: they aren't a series at all.
const seriesConflict = (a: SeriesPosition[], b: SeriesPosition[]): boolean => {
  const mine = realSeries(a);
  return mine.length > 0 && b.length > 0 && !mine.some((x) => b.some((y) => sameSeries(x.name, y.name)));
};

/**
 * Two titles that differ only in their number are different books in a series:
 * "Monster Girl Islands 9" isn't "Monster Girl Islands 5".
 */
export function numberClash(a: string, b: string): boolean {
  const split = (t: string) => {
    const words = normalizeText(cleanTitle(t)).split(' ').filter(Boolean);
    return { text: words.filter((w) => !/^\d+$/.test(w)).join(' '), numbers: words.filter((w) => /^\d+$/.test(w)).map(Number) };
  };
  const x = split(a);
  const y = split(b);
  if (!x.text || x.text !== y.text || !x.numbers.length || !y.numbers.length) return false;
  return x.numbers.join(',') !== y.numbers.join(',');
}

/**
 * The book's own name. Audible sometimes titles a book with just its series
 * ("Monster Girl Defense Force") and puts the real name in the subtitle
 * ("Skulls and Stones"); then the subtitle, without "Series, Book 2" parts, is
 * the title. Otherwise the title as it is.
 */
export function ownTitle(b: Pick<Book, 'title' | 'subtitle' | 'series'>, otherSeries: string[] = []): string {
  // Audiobookshelf's series count too: Audible sometimes puts a second series
  // in the subtitle ("Demon Lord Academy 4", subtitle "Demonic Education").
  const seriesNames = [...(b.series ?? []).map((s) => s.name), ...otherSeries];
  const isSeriesName = (text: string) => seriesNames.some((n) => sameSeries(text, n)) || !!seriesFromTitle(text);
  if (!b.subtitle || !isSeriesName(cleanTitle(b.title))) return b.title;
  const parts = b.subtitle
    .replace(/\s*[([].*?[)\]]/g, '')
    .split(/\s*[:,]\s*|\s[-–]\s/)
    .map((p) => p.trim())
    .filter((p) => p && !/^book\s*\d/i.test(p) && !isSeriesName(p) && !/\b(series|saga|trilogy)\b/i.test(p) && !isTagline(p));
  return parts.length ? parts.join(': ') : b.title;
}

/** A found book as Tidy compares it. `current`: the book in Audiobookshelf, for its series names. */
export function toTidyBook(b: Book, current?: Pick<TidyBook, 'series' | 'title'>): TidyBook {
  let title = ownTitle(b, realSeries(current?.series ?? []).map((s) => s.name));
  // Audible's title is just the series name ("Blackwood Milk Farm") and the
  // current title already starts with it ("Blackwood Milk Farm, Book 6"):
  // keep the current one, minus edition notes. It says more, not less.
  if (current?.title && (b.series ?? []).some((s) => seriesKey(s.name) === seriesKey(title))) {
    const mine = current.title.replace(/\s*[([](un)?abridged[)\]]/gi, '').replace(/\s+/g, ' ').trim();
    if (normalizeText(mine).startsWith(normalizeText(title))) title = mine;
  }
  return {
    title,
    subtitle: b.subtitle,
    authors: b.authors,
    narrators: b.narrators ?? [],
    series: b.series ?? [],
    asin: b.asin,
    isbn: b.isbn,
    publishedYear: b.publishedYear,
    hasCover: !!b.coverUrl,
    coverUrl: b.coverUrl,
  };
}

// Every way of reading the title: whole, and each side of a "Series: Name" split.
const titleScore = (current: TidyBook, found: Book): number =>
  Math.max(
    ...titleVariants(current.title).flatMap((t) => [
      titleSimilarity(t, found.title),
      titleSimilarity(t, [found.title, found.subtitle].filter(Boolean).join(' ')),
      titleSimilarity(t, [...(found.series ?? []).map((s) => s.name), found.title].join(' ')),
    ]),
  );

const authorsMatch = (current: TidyBook, found: Book): boolean =>
  current.authors.length === 0 || current.authors.some((a) => found.authors.some((b) => sameAuthor(a, b) || titleSimilarity(a, b) >= 0.85));

/** The best of several candidates, and how sure Lectern is. */
export interface MatchResult {
  book?: Book;
  status: TidyStatus;
  reason?: string;
  /** Audible puts the book in a different series than Audiobookshelf does. */
  seriesDiffers?: boolean;
}

export function chooseMatch(
  current: TidyBook,
  candidates: Book[],
  /** The book's place in a series, if known (from Audiobookshelf, the title or the folder). */
  position?: Partial<SeriesPosition> | string,
): MatchResult {
  const hint: Partial<SeriesPosition> | undefined =
    typeof position === 'string'
      ? { number: position }
      : position ?? bookPosition(current);

  // Another number in the same series is another book (book 1 isn't book 2).
  const wrongNumber = (b: Book): boolean => {
    if (numberClash(current.title, b.title)) return true;
    if (!hint?.number) return false;
    const theirs = (b.series ?? []).filter((s) => s.number && (!hint.name || sameSeries(s.name, hint.name)));
    return theirs.length > 0 && !theirs.some((s) => sameNumber(s.number, hint.number));
  };
  // How well the candidate's own title (not its subtitle or series) matches.
  const ownTitle = (b: Book): number => Math.max(...titleVariants(current.title).map((t) => titleSimilarity(t, b.title)));

  const scored = candidates
    .filter((b) => !wrongNumber(b))
    .map((book) => ({
      book,
      title: titleScore(current, book),
      author: authorsMatch(current, book),
      conflict: seriesConflict(current.series, book.series ?? []),
      own: ownTitle(book),
    }))
    // A different series is fine only when the title itself clearly matches:
    // Audiobookshelf's series may be the thing that's wrong. Otherwise it's
    // another book ("A Warm Place 8" isn't "Lakeside Cougars 2").
    .filter((c) => !c.conflict || c.own >= CLEAR_TITLE);

  let best: (typeof scored)[number] | undefined;
  for (const c of scored) {
    const rank = (x: typeof c) => [Number(x.author), Number(!x.conflict), x.title];
    const [a1, a2, a3] = rank(c);
    const [b1, b2, b3] = best ? rank(best) : [-1, -1, -1];
    if (a1! > b1! || (a1 === b1 && (a2! > b2! || (a2 === b2 && a3! > b3!)))) best = c;
  }
  if (!best || best.title < LIKELY_TITLE) return { status: 'not-found', reason: 'No book with a close enough title on Audible.' };
  if (!best.author) return { book: best.book, status: 'unsure', reason: 'Title matches, but the author is different.' };
  if (best.conflict) {
    return {
      book: best.book,
      status: 'unsure',
      reason: `Audible has this in “${best.book.series?.[0]?.name}”, Audiobookshelf in “${realSeries(current.series)[0]?.name}”. Fixing it uses Audible’s series.`,
      seriesDiffers: true,
    };
  }
  if (best.title < CLEAR_TITLE) return { book: best.book, status: 'unsure', reason: 'Probably this book, but the title differs a little.' };
  return { book: best.book, status: 'fix' };
}

/** The book's place in its series, from Audiobookshelf's series, a junk series ("Book 2") or the title. */
export function bookPosition(book: TidyBook): Partial<SeriesPosition> | undefined {
  const real = realSeries(book.series).find((s) => s.number);
  if (real) return real;
  const fromTitle = seriesFromTitle(book.title);
  if (fromTitle) return fromTitle;
  const junk = junkNumber(book.series);
  return junk ? { number: junk } : undefined;
}

/**
 * The ASIN Audiobookshelf has belongs to another book in the series: its
 * number on Audible differs from the book's own ("Monster Girl Islands 9"
 * carrying book 5's ASIN). Then the ASIN is wrong, not the book.
 */
export function asinIsAnotherBook(current: TidyBook, found: Book, numberInFolder?: string): boolean {
  if (numberClash(current.title, found.title)) return true;
  const position = bookPosition(current) ?? (numberInFolder ? { number: numberInFolder } : undefined);
  if (!position?.number) return false;
  const theirs = (found.series ?? []).filter((s) => s.number && (!position.name || sameSeries(s.name, position.name)));
  return theirs.length > 0 && !theirs.some((s) => sameNumber(s.number, position.number));
}

/** A book found by the ASIN Audiobookshelf already had: trusted, unless it's plainly another book. */
export function checkAsinMatch(current: TidyBook, found: Book): Omit<MatchResult, 'book'> {
  if (seriesConflict(current.series, found.series ?? [])) {
    return {
      status: 'unsure',
      reason: `Audible has this ASIN in “${found.series?.[0]?.name}”, Audiobookshelf in “${realSeries(current.series)[0]?.name}”. Fixing it uses Audible’s series.`,
      seriesDiffers: true,
    };
  }
  if (titleScore(current, found) >= 0.5 || authorsMatch(current, found)) return { status: 'fix' };
  return { status: 'unsure', reason: 'The ASIN in Audiobookshelf points to a book with a different title and author.' };
}

const seriesText = (s: SeriesPosition[]): string => s.map((x) => (x.number ? `${x.name} #${x.number}` : x.name)).join(', ') || '—';
const listText = (names: string[]): string => names.join(', ') || '—';
const sameNumber = (a?: string, b?: string): boolean =>
  (a === undefined && b === undefined) || (a !== undefined && b !== undefined && Number(a) === Number(b) && !Number.isNaN(Number(a))) || a === b;
const sameNames = (a: string[], b: string[]): boolean =>
  a.map(authorKey).sort().join('|') === b.map(authorKey).sort().join('|');

// Words a title can drop without losing anything: edition notes and series filler.
const FILLER = new Set(['unabridged', 'abridged', 'book', 'books', 'series', 'saga', 'volume', 'vol', 'part', 'edition', 'novel', 'a', 'an', 'the', 'and', 'of']);

/**
 * Would the new title throw away real words? "Monster Girl Defense Force:
 * Skulls and Stones" → "Monster Girl Defense Force" drops the book's own name,
 * so the title is left alone. Dropping "(Unabridged)", "Paradox Series, Book 2"
 * or a repeated series name is fine.
 */
export function losesWords(current: TidyBook, proposed: TidyBook): boolean {
  const kept = new Set([
    // Only what would actually be written counts: Lectern doesn't write subtitles.
    ...normalizeText(proposed.title).split(' '),
    ...[...current.series, ...proposed.series].flatMap((s) => normalizeText(s.name).split(' ')),
  ]);
  return normalizeText(current.title)
    .split(' ')
    .some((w) => w && !kept.has(w) && !FILLER.has(w) && !/^\d+$/.test(w));
}

/** What would change, field by field. Only fields the match actually has. */
export function diff(current: TidyBook, proposed: TidyBook): TidyChange[] {
  const changes: TidyChange[] = [];
  if (proposed.title && normalizeText(proposed.title) !== normalizeText(current.title) && !losesWords(current, proposed)) {
    changes.push({ field: 'title', from: current.title || '—', to: proposed.title });
  }
  if (proposed.authors.length && !sameNames(current.authors, proposed.authors)) {
    changes.push({ field: 'authors', from: listText(current.authors), to: listText(proposed.authors) });
  }
  const series = seriesChange(current.series, proposed.series);
  if (series) changes.push({ field: 'series', from: seriesText(current.series), to: seriesText(series) });
  if (proposed.narrators.length && current.narrators.length === 0) {
    changes.push({ field: 'narrators', from: '—', to: listText(proposed.narrators) });
  }
  if (proposed.asin && proposed.asin !== current.asin) {
    changes.push({ field: 'asin', from: current.asin ?? '—', to: proposed.asin });
  }
  // An ISBN is only filled in when missing (an ebook's edition is the owner's call).
  if (proposed.isbn && !current.isbn) {
    changes.push({ field: 'isbn', from: '—', to: proposed.isbn });
  }
  if (proposed.publishedYear && !current.publishedYear) {
    changes.push({ field: 'publishedYear', from: '—', to: String(proposed.publishedYear) });
  }
  if (proposed.coverUrl && !current.hasCover) {
    changes.push({ field: 'cover', from: 'none', to: 'from Audible' });
  }
  return changes;
}

/**
 * The series a book should end up with, or undefined for "leave it".
 *  - no series yet: take the match's;
 *  - the same series (however it's spelled): keep the name as it is in
 *    Audiobookshelf, and only correct the book number;
 *  - a different series: leave it (the match is probably another book).
 */
export function seriesChange(currentWithJunk: SeriesPosition[], proposed: SeriesPosition[]): SeriesPosition[] | undefined {
  // Junk series ("1", "Book 2") are dropped, and HTML codes in names decoded
  // ("Big &amp; Bad" → "Big & Bad"); neither is a rename.
  const current = realSeries(currentWithJunk).map((s) => ({ ...s, name: decodeEntities(s.name) }));
  const cleaned =
    current.length !== currentWithJunk.length || current.some((s, i) => s.name !== realSeries(currentWithJunk)[i]!.name);
  if (proposed.length === 0) return cleaned && current.length ? current : undefined;
  if (current.length === 0) return proposed;
  for (const [i, mine] of current.entries()) {
    const theirs = proposed.find((p) => sameSeries(p.name, mine.name));
    if (!theirs) continue;
    if (!theirs.number || sameNumber(mine.number, theirs.number)) return cleaned ? current : undefined;
    return current.map((s, j) => (j === i ? { name: mine.name, number: theirs.number } : s));
  }
  return cleaned ? current : undefined;
}

/**
 * The match, adjusted to what would actually be written: its series replaced
 * by the result of seriesChange (so the name already in Audiobookshelf is kept).
 */
export function finalProposal(current: TidyBook, proposed: TidyBook, replaceSeries = false): TidyBook {
  if (replaceSeries && proposed.series.length) return proposed;
  return { ...proposed, series: seriesChange(current.series, proposed.series) ?? current.series };
}

/**
 * The series and book number a title spells out, when the title is really just
 * that: "Country Mage, Book 03", "Trailer Park Elves, Book 2",
 * "Book 03 - Fostering Faust 3 - Fostering Faust Series".
 */
export function seriesFromTitle(title: string): SeriesPosition | undefined {
  const t = title.replace(/\s*[([].*?[)\]]/g, '').trim();
  let m = /^(.+?)\s*[,:\-–]\s*book\s*(\d+(?:\.\d+)?)\s*$/i.exec(t);
  if (m) return { name: m[1]!.replace(/\s+series$/i, '').trim(), number: String(Number(m[2])) };
  m = /^book\s*(\d+(?:\.\d+)?)\s*[-–:]\s*.*?[-–:]\s*(.+?)\s+series\s*$/i.exec(t);
  if (m) return { name: m[2]!.trim(), number: String(Number(m[1])) };
  return undefined;
}

/** The series position to look a book up by: its own series, or one spelled out in its title. */
export function seriesHint(book: TidyBook): SeriesPosition | undefined {
  return realSeries(book.series).find((s) => s.number) ?? seriesFromTitle(book.title);
}

/**
 * Find the book by series and number among an author's (or a series') books on
 * Audible. Used when the title alone finds nothing, e.g. "Country Mage, Book 03".
 */
export function chooseBySeries(current: TidyBook, wanted: SeriesPosition, candidates: Book[]): { book?: Book; status: TidyStatus; reason?: string } {
  const matches = candidates.filter((b) =>
    (b.series ?? []).some((s) => sameSeries(s.name, wanted.name) && sameNumber(s.number, wanted.number)),
  );
  if (matches.length === 0) return { status: 'not-found', reason: `Couldn’t find ${wanted.name} #${wanted.number} on Audible.` };
  const byAuthor = matches.find((b) => authorsMatch(current, b));
  if (!byAuthor) return { book: matches[0], status: 'unsure', reason: 'Same series and number, but a different author.' };
  return { book: byAuthor, status: 'fix', reason: undefined };
}

/**
 * The titles worth searching for. "Monster Girl Defense Force: Skulls and
 * Stones" is often "<series>: <the book's own name>", so the part after the
 * colon (or dash) is tried as well as the whole title.
 */
export function titleVariants(title: string): string[] {
  const whole = cleanTitle(title);
  const variants = [whole];
  const m = /^(.+?)\s*(?::|\s[-–]\s)\s*(.+)$/.exec(title.replace(/\s*[([].*?[)\]]/g, '').trim());
  if (m) {
    const after = cleanTitle(m[2]!);
    if (after && after.split(' ').length >= 1 && !/^book\s*\d/i.test(after)) variants.push(after);
  }
  return [...new Set(variants.filter(Boolean))];
}

/** A book number in the last folder name, e.g. "MGDF Book 2" or "Book 03". */
export function numberFromPath(relPath?: string): string | undefined {
  const last = relPath?.split('/').filter(Boolean).pop();
  const m = last ? /\b(?:book|vol(?:ume)?|#)\s*(\d+(?:\.\d+)?)\b/i.exec(last) : null;
  return m ? String(Number(m[1])) : undefined;
}
