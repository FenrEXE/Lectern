// "Do I already have this book?" for search results and book pages, so nobody
// downloads a book twice by accident.
//
// A book counts as yours when it's in your profile's Audiobookshelf library
// (matched by ASIN, ISBN, or title and author), or when you've already added
// it with Lectern ("requested" while it's still downloading).
//
// Audiobookshelf is read in pages of 500 and the list is kept for 15 minutes
// (and refreshed after Lectern files a book), so searching doesn't ask
// Audiobookshelf every time. This never contacts MAM.
import { normalizeText, sameAuthor, type Book, type MediaKind } from '@lectern/shared';
import type { AbsClient } from '../audiobookshelf/client.js';
import type { UserStore } from '../auth/users.js';
import type { Db } from '../db.js';

const KEEP_MS = 15 * 60 * 1000;
const PAGE = 500;
/** Libraries bigger than this are only partly read (a safety limit). */
const MAX_ITEMS = 20_000;

/** What Lectern remembers about each book in a library: just enough to recognise it. */
export interface OwnedEntry {
  title: string;
  authors: string[];
  asin?: string;
  isbn?: string;
}

export type Owned = 'library' | 'requested';

export type BookToCheck = Pick<Book, 'title' | 'authors' | 'asin' | 'isbn' | 'subtitle'>;

const cleanId = (v?: string) => v?.replace(/[^\dA-Z]/gi, '').toUpperCase() || undefined;

/** Title forms to compare: the whole title, and the part after a colon ("Series: Title"). */
function titleForms(title: string): string[] {
  const forms = [normalizeText(title)];
  const colon = title.indexOf(':');
  if (colon > 0) forms.push(normalizeText(title.slice(colon + 1)), normalizeText(title.slice(0, colon)));
  return forms.filter(Boolean);
}

/**
 * Is this the same book? An ASIN or ISBN match settles it. Otherwise the
 * titles must match exactly (after removing punctuation and case), allowing
 * for "Series: Title", and at least one author must be the same person.
 */
export function sameBook(entry: OwnedEntry, book: BookToCheck): boolean {
  const asin = cleanId(book.asin);
  if (asin && cleanId(entry.asin) === asin) return true;
  const isbn = cleanId(book.isbn);
  if (isbn && cleanId(entry.isbn) === isbn) return true;

  const mine = titleForms(entry.title);
  const theirs = titleForms(book.title);
  // The first form (the whole title) of either side must match some form of the other.
  const titleMatch = mine.slice(0, 1).some((t) => theirs.includes(t)) || theirs.slice(0, 1).some((t) => mine.includes(t));
  if (!titleMatch) return false;
  if (!book.authors.length || !entry.authors.length) return false;
  return book.authors.some((a) => entry.authors.some((b) => sameAuthor(a, b)));
}

export class OwnedBooks {
  private readonly lists = new Map<string, { at: number; entries: OwnedEntry[] }>();
  private readonly loading = new Map<string, Promise<OwnedEntry[]>>();

  constructor(
    private readonly o: { db: Db; abs: AbsClient; users: UserStore; now?: () => number },
  ) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Forget a library's list, e.g. after a book was filed into it. */
  forget(libraryId?: string): void {
    if (libraryId) this.lists.delete(libraryId);
    else this.lists.clear();
  }

  /** Every book in one Audiobookshelf library (kept for 15 minutes). */
  private async entries(libraryId: string): Promise<OwnedEntry[]> {
    const kept = this.lists.get(libraryId);
    if (kept && this.now() - kept.at < KEEP_MS) return kept.entries;
    // Two searches at once share one read.
    let pending = this.loading.get(libraryId);
    if (!pending) {
      pending = this.read(libraryId).finally(() => this.loading.delete(libraryId));
      this.loading.set(libraryId, pending);
    }
    return pending;
  }

  private async read(libraryId: string): Promise<OwnedEntry[]> {
    const entries: OwnedEntry[] = [];
    for (let page = 0; entries.length < MAX_ITEMS; page++) {
      const { items, total } = await this.o.abs.libraryItems(libraryId, page, PAGE, true);
      for (const i of items) {
        if (i.isMissing || !i.book.title) continue;
        entries.push({ title: i.book.title, authors: i.book.authors, asin: i.book.asin, isbn: i.book.isbn });
      }
      if (items.length < PAGE || (page + 1) * PAGE >= total) break;
    }
    this.lists.set(libraryId, { at: this.now(), entries });
    return entries;
  }

  /**
   * Which of these books the profile already has. Books not in the answer
   * aren't known to be yours. `checked` is false when Audiobookshelf couldn't
   * be asked (not set up, or no library chosen for this profile).
   */
  async check(userId: number, kind: MediaKind, books: Array<BookToCheck & { id: string }>): Promise<{ owned: Record<string, Owned>; checked: boolean }> {
    const owned: Record<string, Owned> = {};

    // Books this profile already added with Lectern.
    const rows = this.o.db
      .prepare("SELECT status, book_json FROM requests WHERE user_id = ? AND kind = ? AND status != 'failed' ORDER BY id DESC LIMIT 1000")
      .all(userId, kind) as Array<{ status: string; book_json: string }>;
    const requested = rows.map((r) => ({ status: r.status, book: JSON.parse(r.book_json) as Book }));
    for (const b of books) {
      const hit = requested.find((r) => sameBook(r.book, b));
      if (hit) owned[b.id] = hit.status === 'done' ? 'library' : 'requested';
    }

    const libraryId = this.o.users.get(userId)?.libraries[kind].absLibraryId;
    if (!libraryId || !this.o.abs.isConfigured()) return { owned, checked: false };
    const entries = await this.entries(libraryId);
    for (const b of books) {
      if (owned[b.id] === 'library') continue;
      if (entries.some((e) => sameBook(e, b))) owned[b.id] = 'library';
    }
    return { owned, checked: true };
  }

  /** One book: is it in the profile's library? (Used before automatic adds.) */
  async has(userId: number, kind: MediaKind, book: Book): Promise<boolean> {
    const { owned } = await this.check(userId, kind, [{ ...book, id: 'one' }]);
    return owned.one === 'library';
  }
}
