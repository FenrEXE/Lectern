// Tidy up: weigh what Audible, Google Books and Open Library each say about a
// book, instead of trusting one source alone.
//
// Each source is searched separately and gives its own best match (with
// chooseMatch, the same rules for every source). Then:
//  1. matches that are the same book are grouped (same ASIN or ISBN, or the
//     same title by the same writer, without clashing book numbers);
//  2. each group gets a weight: how much each source is trusted for this kind
//     of book (Audible for audiobooks, Google Books for ebooks), times how sure
//     that source's match was;
//  3. the heaviest group wins. Its details are merged: the most trusted source
//     first, the others filling what it lacks (an ISBN, a year, a series);
//  4. agreement raises certainty ("the title differs a little", but two
//     sources agree → fix), and disagreement lowers it (two sources point
//     to different books → needs a look).
//
// Pure functions: no network. tidy/service.ts does the asking.
import { sameAuthor, titleSimilarity, type Book, type MediaKind, type MetadataSource } from '@lectern/shared';
import { cleanTitle, numberClash, ownTitle, realSeries, sameSeries, titleVariants, type MatchResult } from './propose.js';

/** How much each source is trusted, by the kind of book. */
export const SOURCE_WEIGHT: Record<MediaKind, Record<MetadataSource, number>> = {
  // Audible knows audiobooks best: ASINs, narrators, series numbers.
  audiobook: { audible: 1, google: 0.5, openlibrary: 0.4 },
  // Google Books knows ebooks best: ISBNs. Open Library is a good second.
  ebook: { google: 1, openlibrary: 0.7, audible: 0.5 },
};

export const SOURCE_NAMES: Record<MetadataSource, string> = {
  audible: 'Audible',
  google: 'Google Books',
  openlibrary: 'Open Library',
};

/** One source's best match for the book. */
export interface SourceMatch {
  source: MetadataSource;
  result: MatchResult;
}

export interface Weighed extends MatchResult {
  /** The sources that agree on the chosen book, most trusted first. */
  sources: MetadataSource[];
}

/** How sure a source's own match was. */
const certainty = (r: MatchResult): number => (r.status === 'fix' ? 1 : r.status === 'unsure' ? 0.6 : 0);

const ids = (b: Book) => ({ asin: b.asin?.toUpperCase(), isbn: b.isbn?.replace(/[^\dX]/gi, '') });

/** Is this the same book, as two sources describe it? */
export function sameWork(a: Book, b: Book): boolean {
  const x = ids(a);
  const y = ids(b);
  if ((x.asin && x.asin === y.asin) || (x.isbn && x.isbn === y.isbn)) return true;
  if (a.authors.length && b.authors.length && !a.authors.some((p) => b.authors.some((q) => sameAuthor(p, q)))) return false;
  if (numberClash(a.title, b.title)) return false;
  // Same series, different number: different books.
  for (const s of a.series ?? []) {
    const t = (b.series ?? []).find((u) => sameSeries(u.name, s.name));
    if (s.number && t?.number && Number(s.number) !== Number(t.number)) return false;
  }
  // The whole title, without extras, and each side of "Series: Title".
  const forms = (book: Book) => [book.title, cleanTitle(book.title), ownTitle(book), ...titleVariants(book.title)].filter(Boolean);
  return forms(a).some((p) => forms(b).some((q) => titleSimilarity(p, q) >= 0.85));
}

/** The most trusted source's book, with gaps filled from the others that agree. */
export function mergeBooks(members: SourceMatch[], kind: MediaKind): Book {
  const [lead, ...rest] = members;
  const merged: Book = { ...lead!.result.book! };
  for (const { result } of rest) {
    const b = result.book!;
    merged.isbn ??= b.isbn;
    merged.publishedYear ??= b.publishedYear;
    merged.coverUrl ??= b.coverUrl;
    if (!merged.series?.length && b.series?.length) merged.series = b.series;
    if (!merged.narrators?.length && b.narrators?.length) merged.narrators = b.narrators;
    if (kind === 'audiobook') merged.asin ??= b.asin;
  }
  if (kind === 'ebook') {
    // An Audible ASIN is the audiobook's, not the ebook's; narrators neither.
    delete merged.asin;
    delete merged.narrators;
  }
  return merged;
}

/**
 * Put the sources' answers together. `matches` holds every source that was
 * asked, found or not.
 */
export function weigh(current: { series: Array<{ name: string; number?: string }> }, matches: SourceMatch[], kind: MediaKind): Weighed {
  const weight = SOURCE_WEIGHT[kind];
  const found = matches
    .filter((m) => m.result.book && m.result.status !== 'not-found')
    .sort((a, b) => weight[b.source] - weight[a.source]);

  if (found.length === 0) {
    const asked = matches.map((m) => SOURCE_NAMES[m.source]).join(', ');
    return { status: 'not-found', reason: `No close enough match on ${asked || 'any source'}.`, sources: [] };
  }

  // 1. Group the matches that are the same book.
  const groups: SourceMatch[][] = [];
  for (const m of found) {
    const group = groups.find((g) => sameWork(g[0]!.result.book!, m.result.book!));
    if (group) group.push(m);
    else groups.push([m]);
  }
  // 2. Weigh each group.
  const scored = groups
    .map((members) => ({ members, weight: members.reduce((sum, m) => sum + weight[m.source] * certainty(m.result), 0) }))
    .sort((a, b) => b.weight - a.weight);
  const best = scored[0]!;
  const lead = best.members[0]!;
  const primary = (Object.keys(weight) as MetadataSource[]).sort((a, b) => weight[b] - weight[a])[0]!;
  // A rival worth arguing with: a confident one, or the most trusted source's own pick.
  const rival = scored
    .slice(1)
    .find((g) => g.members.some((x) => x.result.status === 'fix' || x.source === primary) && g.weight >= best.weight * 0.6);
  const sources = best.members.map((m) => m.source);
  const names = sources.map((s) => SOURCE_NAMES[s]);
  const book = mergeBooks(best.members, kind);
  let { status, reason, seriesDiffers } = lead.result;

  // 3. Sources pointing at different books, both with real weight: don't pick
  //    for the admin.
  if (rival) {
    const other = rival.members[0]!;
    return {
      book,
      status: 'unsure',
      reason: `${SOURCE_NAMES[lead.source]} and ${SOURCE_NAMES[other.source]} point to different books (“${lead.result.book!.title}” and “${other.result.book!.title}”).`,
      seriesDiffers,
      sources,
    };
  }

  const agreeing = best.members.length;
  const someoneSure = best.members.some((m) => m.result.status === 'fix');

  // 4a. The most trusted source for this kind of book didn't find it.
  if (lead.source !== primary) {
    if (agreeing >= 2 && best.members.every((m) => m.result.status === 'fix')) {
      return { book, status: 'fix', reason: `Not found on ${SOURCE_NAMES[primary]}, but ${names.join(' and ')} agree.`, sources };
    }
    return {
      book,
      status: 'unsure',
      reason: `Not found on ${SOURCE_NAMES[primary]}; only ${names.join(' and ')} ${agreeing > 1 ? 'have' : 'has'} it.`,
      seriesDiffers,
      sources,
    };
  }

  // 4b. Only the title was in doubt, and another source agrees: it's this book.
  const titleDoubtOnly = status === 'unsure' && !seriesDiffers && reason?.startsWith('Probably this book');
  if (titleDoubtOnly && agreeing >= 2 && someoneSure) {
    status = 'fix';
    reason = `${names.join(' and ')} agree on this book.`;
  }

  // 4c. Audible's series differs from Audiobookshelf's, but another source has
  //     Audiobookshelf's: keep Audiobookshelf's series (still for a look).
  if (seriesDiffers) {
    const mine = realSeries(current.series as never);
    const backer = best.members.find(
      (m) => m !== lead && (m.result.book!.series ?? []).some((s) => mine.some((x) => sameSeries(x.name, s.name))),
    );
    if (backer) {
      seriesDiffers = false;
      reason = `${reason ?? ''} ${SOURCE_NAMES[backer.source]} has Audiobookshelf’s series, so that one is kept.`.trim();
    }
  }

  return { book, status, reason, seriesDiffers, sources };
}
