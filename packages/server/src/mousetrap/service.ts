// Mousetraps: books someone is waiting for. Each trap is checked against MAM
// about every 12 hours, in the background, a couple at a time. When the book
// turns up, the trap either tells its owner (notify) or adds the book to their
// library straight away (auto).
//
// Polite by design:
//  - one MAM search per check (title + the author's surname), answered from the
//    shared 3-hour cache when someone searched it recently;
//  - at most CHECKS_PER_TICK checks every TICK_MS, spread out with random
//    jitter so traps don't all fall due together;
//  - mousetraps have their own daily budget (TRAP_DAILY_LIMIT) inside Lectern's
//    overall MAM limit, so people searching by hand are never crowded out.
//    With many traps, checks simply stretch out further than 12 hours.
//
// Safe by design, for traps that add on their own (an admin can tune these in
// Settings → Downloads):
//  - a few unsatisfied-torrent slots are always left free for adding by hand;
//  - at most a few automatic adds a day, across all traps;
//  - torrents that cost ratio only when the ratio is comfortably high;
//  - never a torrent you've downloaded before, or a book already in your library.
//  If a limit says "not now", the trap waits (found, with the reason) and tries
//  again later. That retry costs MAM nothing: no search, just the add itself.
import {
  languageId,
  languageMatches,
  type Book,
  type MamTorrent,
  type MediaKind,
  type Mousetrap,
  type MousetrapMode,
  type MousetrapsResponse,
  type MousetrapStatus,
} from '@lectern/shared';
import { getSetting, setSetting, type Db } from '../db.js';
import type { AppOptions } from '../settings.js';
import type { Note } from '../notify/notifier.js';
import type { UserStore } from '../auth/users.js';
import type { MamClient } from '../mam/client.js';
import { MamError } from '../mam/parse.js';
import { RequestError, type RequestService } from '../requests/service.js';
import { buildQueries, rankTorrents, scoreTorrent } from '../search/availability.js';

const HOUR = 60 * 60 * 1000;
export const CHECK_EVERY_MS = 12 * HOUR;
const JITTER_MS = HOUR;
export const TICK_MS = 15 * 60 * 1000;
export const CHECKS_PER_TICK = 2;
export const TRAP_DAILY_LIMIT = 50;
/** "Check now" can't be pressed again for this long. */
export const MANUAL_GAP_MS = 30 * 60 * 1000;
/** After a failed check (VPN down, session expired...), try again this much later. */
const RETRY_MS = HOUR;
/** Only a clear match springs the trap. */
const STRONG_MATCH = 0.85;
const MAX_TRAPS_PER_PERSON = 200;
/** An automatic add that had to wait (limits, ratio) is tried again this much later. */
export const AUTO_RETRY_MS = HOUR;
/** At most this many waiting automatic adds are retried per round. */
const AUTO_RETRIES_PER_TICK = 3;

export class MousetrapError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
    readonly code?: 'account-check',
  ) {
    super(message);
  }
}

interface Row {
  id: number;
  user_id: number;
  kind: MediaKind;
  book: string;
  mode: MousetrapMode;
  status: MousetrapStatus;
  torrent: string | null;
  request_id: number | null;
  message: string | null;
  checks: number;
  last_checked: number | null;
  next_check: number;
  found_at: number | null;
  created_at: number;
  auto_retry_at: number | null;
  user_name?: string | null;
}

const toTrap = (r: Row): Mousetrap => ({
  id: r.id,
  kind: r.kind,
  book: JSON.parse(r.book) as Book,
  mode: r.mode,
  status: r.status,
  torrent: r.torrent ? (JSON.parse(r.torrent) as MamTorrent) : undefined,
  requestId: r.request_id ?? undefined,
  message: r.message ?? undefined,
  checks: r.checks,
  lastChecked: r.last_checked ?? undefined,
  nextCheck: r.next_check,
  foundAt: r.found_at ?? undefined,
  createdAt: r.created_at,
  userName: r.user_name ?? undefined,
});

export interface MousetrapDeps {
  db: Db;
  mam: MamClient;
  requests: RequestService;
  users: UserStore;
  /** The admin's safety limits for automatic adds. Defaults apply when not given. */
  options?: () => Pick<AppOptions, 'trapUnsatReserve' | 'trapDailyAutoAdds' | 'trapMinRatio'>;
  /**
   * Is this book already in the owner's library? Set when Lectern can ask
   * Audiobookshelf. An automatic add skips books that are.
   */
  inLibrary?: (userId: number, kind: MediaKind, book: Book) => Promise<boolean>;
  /** Push a notification to a trap's owner. */
  notify?: (userId: number, note: Note) => void;
  now?: () => number;
  random?: () => number;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
}

export class MousetrapService {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;

  constructor(private readonly o: MousetrapDeps) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** About 12 hours from now, give or take up to an hour, so checks spread out. */
  private nextCheckTime(): number {
    const jitter = ((this.o.random ?? Math.random)() * 2 - 1) * JITTER_MS;
    return this.now() + CHECK_EVERY_MS + jitter;
  }

  // ── Daily budget ──

  private budgetKey(): string {
    return `mousetrap.checks.${new Date(this.now()).toISOString().slice(0, 10)}`;
  }

  budget(): { used: number; limit: number } {
    return { used: Number(getSetting(this.o.db, this.budgetKey()) ?? 0), limit: TRAP_DAILY_LIMIT };
  }

  private spendBudget(): void {
    setSetting(this.o.db, this.budgetKey(), String(this.budget().used + 1));
  }

  private get limits() {
    return this.o.options?.() ?? { trapUnsatReserve: 5, trapDailyAutoAdds: 5, trapMinRatio: 1.5 };
  }

  private autoAddsKey(): string {
    return `mousetrap.autoadds.${new Date(this.now()).toISOString().slice(0, 10)}`;
  }

  /** Automatic adds made today, across every trap. */
  autoAddsToday(): number {
    return Number(getSetting(this.o.db, this.autoAddsKey()) ?? 0);
  }

  // ── Managing traps ──

  list(userId?: number): MousetrapsResponse {
    const select = `SELECT mousetraps.*, users.name AS user_name FROM mousetraps JOIN users ON users.id = mousetraps.user_id`;
    // Found first (they need attention), then watching, newest first.
    const order = `ORDER BY CASE mousetraps.status WHEN 'found' THEN 0 WHEN 'watching' THEN 1 WHEN 'added' THEN 2 ELSE 3 END, mousetraps.id DESC`;
    const rows = (
      userId === undefined
        ? this.o.db.prepare(`${select} ${order}`).all()
        : this.o.db.prepare(`${select} WHERE mousetraps.user_id = ? ${order}`).all(userId)
    ) as Row[];
    return { traps: rows.map(toTrap), budget: this.budget() };
  }

  /** How many traps have found something for this person and wait for them. */
  foundCount(userId: number): number {
    return (
      this.o.db.prepare("SELECT COUNT(*) AS n FROM mousetraps WHERE user_id = ? AND status = 'found'").get(userId) as { n: number }
    ).n;
  }

  private row(id: number, userId: number, isAdmin: boolean): Row {
    const row = this.o.db.prepare('SELECT * FROM mousetraps WHERE id = ?').get(id) as Row | undefined;
    if (!row || (row.user_id !== userId && !isAdmin)) throw new MousetrapError('No such mousetrap.', 404);
    return row;
  }

  get(id: number, userId: number, isAdmin = false): Mousetrap {
    return toTrap(this.row(id, userId, isAdmin));
  }

  create(userId: number, input: { kind: MediaKind; book: Book; mode: MousetrapMode }): Mousetrap {
    const same = (this.o.db.prepare('SELECT * FROM mousetraps WHERE user_id = ? AND kind = ?').all(userId, input.kind) as Row[]).find((r) => {
      const b = JSON.parse(r.book) as Book;
      return b.title.toLowerCase() === input.book.title.toLowerCase() && (b.authors[0] ?? '') === (input.book.authors[0] ?? '');
    });
    if (same) return toTrap(same);
    const count = (this.o.db.prepare('SELECT COUNT(*) AS n FROM mousetraps WHERE user_id = ?').get(userId) as { n: number }).n;
    if (count >= MAX_TRAPS_PER_PERSON) throw new MousetrapError(`You can have up to ${MAX_TRAPS_PER_PERSON} mousetraps.`);
    const { lastInsertRowid } = this.o.db
      .prepare('INSERT INTO mousetraps (user_id, kind, book, mode, next_check, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, input.kind, JSON.stringify(input.book), input.mode, this.nextCheckTime(), this.now());
    return this.get(Number(lastInsertRowid), userId);
  }

  update(id: number, userId: number, isAdmin: boolean, changes: { mode?: MousetrapMode; paused?: boolean }): Mousetrap {
    const row = this.row(id, userId, isAdmin);
    if (changes.mode) {
      this.o.db.prepare('UPDATE mousetraps SET mode = ? WHERE id = ?').run(changes.mode, id);
      // Switched to "add automatically" after it was found: try in the next round.
      if (changes.mode === 'auto' && row.status === 'found') {
        this.o.db.prepare('UPDATE mousetraps SET auto_retry_at = ? WHERE id = ?').run(this.now(), id);
      }
    }
    if (changes.paused === true && row.status === 'watching') {
      this.o.db.prepare("UPDATE mousetraps SET status = 'paused' WHERE id = ?").run(id);
    }
    if (changes.paused === false && row.status === 'paused') {
      this.o.db.prepare("UPDATE mousetraps SET status = 'watching', next_check = ? WHERE id = ?").run(this.nextCheckTime(), id);
    }
    return this.get(id, userId, isAdmin);
  }

  remove(id: number, userId: number, isAdmin: boolean): void {
    this.row(id, userId, isAdmin);
    this.o.db.prepare('DELETE FROM mousetraps WHERE id = ?').run(id);
  }

  // ── Checking ──

  /** "Check now", pressed by a person: at most every 30 minutes per trap. */
  async checkNow(id: number, userId: number, isAdmin: boolean): Promise<Mousetrap> {
    const row = this.row(id, userId, isAdmin);
    if (row.status !== 'watching' && row.status !== 'paused') return toTrap(row);
    if (row.last_checked && this.now() - row.last_checked < MANUAL_GAP_MS) {
      const minutes = Math.ceil((MANUAL_GAP_MS - (this.now() - row.last_checked)) / 60_000);
      throw new MousetrapError(`Checked a moment ago. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, 429);
    }
    await this.check(row);
    return this.get(id, userId, isAdmin);
  }

  /** The background round: the next few traps that are due, if today's budget allows. */
  async tick(): Promise<void> {
    if (this.ticking || !this.o.mam.isConfigured()) return;
    this.ticking = true;
    try {
      const due = this.o.db
        .prepare("SELECT * FROM mousetraps WHERE status = 'watching' AND next_check <= ? ORDER BY next_check LIMIT ?")
        .all(this.now(), CHECKS_PER_TICK) as Row[];
      for (const row of due) {
        if (this.budget().used >= TRAP_DAILY_LIMIT) break;
        await this.check(row);
      }
      // Found books waiting to be added automatically (they hit a limit earlier).
      const waiting = this.o.db
        .prepare("SELECT * FROM mousetraps WHERE status = 'found' AND mode = 'auto' AND auto_retry_at <= ? ORDER BY auto_retry_at LIMIT ?")
        .all(this.now(), AUTO_RETRIES_PER_TICK) as Row[];
      for (const row of waiting) {
        if (await this.autoAdd(row)) this.tellAdded(row);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async check(row: Row): Promise<void> {
    const book = JSON.parse(row.book) as Book;
    const query = buildQueries(book)[0];
    if (!query) return;
    const language = this.o.users.get(row.user_id)?.language ?? 'english';

    let found: MamTorrent[];
    try {
      // A cached answer costs MAM nothing, so only real requests use the budget.
      if (!this.o.mam.cachedSearch(query, row.kind)) this.spendBudget();
      const torrents = await this.o.mam.search(query, row.kind);
      found = rankTorrents(
        row.kind,
        torrents
          .filter((t) => languageMatches(languageId(t.language), language))
          .map((t) => ({ ...t, matchScore: scoreTorrent(book, t) }))
          .filter((t) => t.matchScore >= STRONG_MATCH),
      );
    } catch (err) {
      const message = err instanceof MamError ? err.message : `Couldn’t check: ${(err as Error).message}`;
      this.o.db
        .prepare('UPDATE mousetraps SET message = ?, last_checked = ?, next_check = ? WHERE id = ?')
        .run(message, this.now(), this.now() + RETRY_MS, row.id);
      return;
    }

    const checks = row.checks + 1;
    // Prefer a single book over a pack of several.
    const best = found.find((t) => !t.collection) ?? found[0];
    if (!best) {
      this.o.db
        .prepare('UPDATE mousetraps SET checks = ?, last_checked = ?, next_check = ?, message = NULL WHERE id = ?')
        .run(checks, this.now(), this.nextCheckTime(), row.id);
      return;
    }

    this.o.db
      .prepare("UPDATE mousetraps SET status = 'found', torrent = ?, found_at = ?, checks = ?, last_checked = ?, message = NULL WHERE id = ?")
      .run(JSON.stringify(best), this.now(), checks, this.now(), row.id);
    this.o.log?.info({ trap: row.id, torrent: best.id }, 'Mousetrap found a book');
    const title = (JSON.parse(row.book) as Book).title;
    if (row.mode === 'auto') {
      const fresh = this.o.db.prepare('SELECT * FROM mousetraps WHERE id = ?').get(row.id) as Row;
      if (await this.autoAdd(fresh)) {
        this.tellAdded(row);
        return;
      }
      // Found, but waiting (a limit, or it needs its owner): say so.
      const { message } = this.o.db.prepare('SELECT message FROM mousetraps WHERE id = ?').get(row.id) as { message: string | null };
      this.o.notify?.(row.user_id, { event: 'trap-found', title: `${title} is on MAM`, message: message ?? 'Open Traps in Lectern.' });
      return;
    }
    this.o.notify?.(row.user_id, { event: 'trap-found', title: `${title} is on MAM`, message: 'Your mousetrap found it. Open Traps in Lectern to add it.' });
  }

  private tellAdded(row: Row): void {
    const title = (JSON.parse(row.book) as Book).title;
    this.o.notify?.(row.user_id, { event: 'trap-added', title: `${title} is on its way`, message: 'Your mousetrap found it on MAM and added it to your library.' });
  }

  /**
   * Add a found book on its own, but only within the safety limits. When a
   * limit says "not now", the trap stays found with the reason and is tried
   * again in an hour. When the answer will never change (downloaded before,
   * already in the library) it waits for its owner instead.
   */
  private async autoAdd(row: Row): Promise<boolean> {
    const torrent = JSON.parse(row.torrent!) as MamTorrent;
    const book = JSON.parse(row.book) as Book;
    const waitForOwner = (message: string) =>
      this.o.db.prepare('UPDATE mousetraps SET message = ?, auto_retry_at = NULL WHERE id = ?').run(message, row.id);
    const tryLater = (message: string) =>
      this.o.db.prepare('UPDATE mousetraps SET message = ?, auto_retry_at = ? WHERE id = ?').run(message, this.now() + AUTO_RETRY_MS, row.id);

    if (torrent.snatched) {
      waitForOwner('Found, but you’ve downloaded this torrent before, so it wasn’t added automatically. Tap Add if you want it again.');
      return false;
    }
    if (this.o.inLibrary) {
      let have = false;
      try {
        have = await this.o.inLibrary(row.user_id, row.kind, book);
      } catch {
        // Audiobookshelf didn't answer: don't guess, try again later.
        tryLater('Found. Waiting to add it: Lectern couldn’t check your library just now.');
        return false;
      }
      if (have) {
        waitForOwner('Found, but it looks like it’s already in your library, so it wasn’t added automatically.');
        return false;
      }
    }
    const limits = this.limits;
    if (this.autoAddsToday() >= limits.trapDailyAutoAdds) {
      tryLater(`Found. Waiting to add it: today’s ${limits.trapDailyAutoAdds} automatic adds are used up.`);
      return false;
    }
    const problems = this.o.requests.accountProblems(torrent, {
      unsatReserve: limits.trapUnsatReserve,
      minRatio: limits.trapMinRatio,
      requireStats: true,
    });
    if (problems.length) {
      tryLater(`Found. Waiting to add it: ${problems.map((p) => p.message).join(' ')}`);
      return false;
    }

    try {
      // The check above is stricter than the one for adding by hand, so skip that one.
      const request = await this.o.requests.create({
        kind: row.kind,
        book,
        torrentId: torrent.id,
        torrentTitle: torrent.title,
        sizeBytes: torrent.sizeBytes,
        freeleech: torrent.freeleech,
        force: true,
        userId: row.user_id,
      });
      setSetting(this.o.db, this.autoAddsKey(), String(this.autoAddsToday() + 1));
      this.o.db
        .prepare("UPDATE mousetraps SET status = 'added', request_id = ?, message = NULL, auto_retry_at = NULL WHERE id = ?")
        .run(request.id, row.id);
      this.o.log?.info({ trap: row.id, request: request.id }, 'Mousetrap added a book');
      return true;
    } catch (err) {
      waitForOwner(`Found, but couldn’t add it: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Add a found book when its owner taps Add. The usual account check applies;
   * `force` adds anyway after the person has seen the warning.
   */
  async addFound(id: number, userId: number, isAdmin = false, force = false): Promise<Mousetrap> {
    const row = this.row(id, userId, isAdmin);
    if (row.status !== 'found' || !row.torrent) throw new MousetrapError('This mousetrap hasn’t found anything yet.');
    const torrent = JSON.parse(row.torrent) as MamTorrent;
    try {
      const request = await this.o.requests.create({
        kind: row.kind,
        book: JSON.parse(row.book) as Book,
        torrentId: torrent.id,
        torrentTitle: torrent.title,
        sizeBytes: torrent.sizeBytes,
        freeleech: torrent.freeleech,
        force,
        userId: row.user_id,
      });
      this.o.db
        .prepare("UPDATE mousetraps SET status = 'added', request_id = ?, message = NULL, auto_retry_at = NULL WHERE id = ?")
        .run(request.id, id);
    } catch (err) {
      const code = err instanceof RequestError ? err.code : undefined;
      throw new MousetrapError((err as Error).message, code ? 409 : 400, code);
    }
    return toTrap(this.o.db.prepare('SELECT * FROM mousetraps WHERE id = ?').get(id) as Row);
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
