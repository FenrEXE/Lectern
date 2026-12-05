// Send to Kindle: email a finished ebook to a profile's Kindle address, the
// way Calibre's "Email to Kindle" does.
//
// Setup, once:
//  - an admin sets an email account to send from (Settings → Connections → Email);
//  - each person adds their Kindle's address (Settings → You) and adds Lectern's
//    "from" address to Amazon's Approved Personal Document E-mail List.
//
// Amazon accepts EPUB, PDF and Word files up to 50 MB by email (not MOBI or
// AZW3 any more), so Lectern picks the best of those in the book's folder.
// "Sent" means the email server took the message; Amazon doesn't say whether
// it reached the Kindle.
import fs from 'node:fs/promises';
import path from 'node:path';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import type { Config } from '../config.js';
import type { Db } from '../db.js';

/** Kindle email addresses end with one of these. */
const KINDLE_DOMAINS = ['kindle.com', 'free.kindle.com'];
/** Best first. */
const SENDABLE = ['.epub', '.pdf', '.docx', '.doc', '.rtf', '.txt'];
export const MAX_BYTES = 50 * 1024 * 1024;

export class KindleError extends Error {}

export function checkKindleAddress(address: string): string | undefined {
  const m = /^[^\s@]+@([^\s@]+)$/.exec(address.trim().toLowerCase());
  if (!m) return 'That isn’t an email address.';
  if (!KINDLE_DOMAINS.includes(m[1]!)) return 'Use your Kindle’s own address, ending in @kindle.com (Amazon → Devices → your Kindle).';
  return undefined;
}

/** The file to send from a book's folder (and one level below it), or why there isn't one. */
export async function pickFile(folder: string): Promise<{ file: string; size: number }> {
  const found: Array<{ file: string; size: number; rank: number }> = [];
  const look = async (dir: string, depth: number) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth === 0) await look(full, 1);
      if (!e.isFile()) continue;
      const rank = SENDABLE.indexOf(path.extname(e.name).toLowerCase());
      if (rank >= 0) found.push({ file: full, size: (await fs.stat(full)).size, rank });
    }
  };
  await look(folder, 0);
  if (!found.length) {
    throw new KindleError('This book has no EPUB, PDF or Word file. Amazon no longer takes MOBI or AZW3 by email.');
  }
  const small = found.filter((f) => f.size <= MAX_BYTES).sort((a, b) => a.rank - b.rank);
  if (!small.length) throw new KindleError('The book’s file is over 50 MB, the most Amazon accepts by email.');
  return small[0]!;
}

export type Mailer = (message: SendMailOptions) => Promise<unknown>;

/** A real email sender from the current settings. */
export function smtpMailer(smtp: Config['smtp']): Mailer {
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
  });
  return (message) => transport.sendMail(message);
}

/** "Test connection" for the email settings: signs in, sends nothing. */
export async function testSmtp(smtp: Config['smtp']): Promise<string> {
  if (!smtp.host) throw new KindleError('Set the email server first.');
  if (!smtp.from) throw new KindleError('Set the address to send from.');
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
  });
  try {
    await transport.verify();
  } catch (err) {
    throw new KindleError(`The email server didn’t accept the connection: ${(err as Error).message}`);
  }
  return `Connected to ${smtp.host} and signed in. Nothing was sent.`;
}

export interface KindleSettings {
  email?: string;
  auto: boolean;
}

export class KindleSender {
  constructor(
    private readonly o: {
      db: Db;
      config: () => Config;
      /** Where a profile's ebook library is. */
      ebookDir: (userId: number | null) => string | undefined;
      /** Replaceable for tests. */
      mailer?: (smtp: Config['smtp']) => Mailer;
      log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
    },
  ) {}

  /** An email account to send from is set up. */
  isReady(): boolean {
    const { host, from } = this.o.config().smtp;
    return !!(host && from);
  }

  settingsFor(userId: number): KindleSettings {
    const row = this.o.db.prepare('SELECT kindle_email, kindle_auto FROM users WHERE id = ?').get(userId) as
      | { kindle_email: string | null; kindle_auto: number }
      | undefined;
    return { email: row?.kindle_email ?? undefined, auto: row?.kindle_auto === 1 };
  }

  /** Send a finished ebook request to its owner's Kindle. Returns the file name sent. */
  async send(requestId: number): Promise<string> {
    const row = this.o.db
      .prepare('SELECT id, kind, status, book_json, library_path, user_id FROM requests WHERE id = ?')
      .get(requestId) as { kind: string; status: string; book_json: string; library_path: string | null; user_id: number | null } | undefined;
    if (!row) throw new KindleError('No such request.');
    if (row.kind !== 'ebook') throw new KindleError('Only ebooks can be sent to a Kindle.');
    if (row.status !== 'done' || !row.library_path) throw new KindleError('The ebook isn’t in the library yet.');
    if (!this.isReady()) throw new KindleError('An admin needs to set up email first (Settings → Connections → Email).');
    const email = row.user_id != null ? this.settingsFor(row.user_id).email : undefined;
    if (!email) throw new KindleError('Add your Kindle’s email address in Settings → You first.');

    const library = this.o.ebookDir(row.user_id);
    if (!library) throw new KindleError('This profile has no ebook library folder.');
    const folder = path.resolve(library, row.library_path);
    // The folder must really be inside the library.
    if (!folder.startsWith(path.resolve(library) + path.sep)) throw new KindleError('The book’s folder isn’t in the library.');
    const { file } = await pickFile(folder);

    const smtp = this.o.config().smtp;
    const title = (JSON.parse(row.book_json) as { title?: string }).title ?? path.basename(file);
    const mail = (this.o.mailer ?? smtpMailer)(smtp);
    try {
      await mail({
        from: smtp.from,
        to: email,
        subject: title,
        text: `${title}, sent by Lectern.`,
        attachments: [{ filename: path.basename(file), path: file }],
      });
    } catch (err) {
      throw new KindleError(`The email didn’t go: ${(err as Error).message}`);
    }
    this.o.db.prepare('UPDATE requests SET kindle_sent_at = ? WHERE id = ?').run(new Date().toISOString(), requestId);
    this.o.log?.info({ requestId }, 'Sent to Kindle');
    return path.basename(file);
  }

  /**
   * After an ebook is filed: send it if its owner turned on "send new ebooks"
   * and it hasn't been sent before. A problem is saved on the request, never thrown.
   */
  async autoSend(requestId: number): Promise<void> {
    const row = this.o.db.prepare('SELECT kind, user_id, kindle_sent_at, message FROM requests WHERE id = ?').get(requestId) as
      | { kind: string; user_id: number | null; kindle_sent_at: string | null; message: string | null }
      | undefined;
    if (!row || row.kind !== 'ebook' || row.kindle_sent_at || row.user_id == null) return;
    const s = this.settingsFor(row.user_id);
    if (!s.auto || !s.email || !this.isReady()) return;
    try {
      await this.send(requestId);
    } catch (err) {
      const note = `Couldn’t send it to your Kindle: ${(err as Error).message}`;
      this.o.db.prepare('UPDATE requests SET message = ? WHERE id = ?').run(row.message ? `${row.message} ${note}` : note, requestId);
      this.o.log?.warn({ requestId, err: (err as Error).message }, 'Send to Kindle failed');
    }
  }
}
