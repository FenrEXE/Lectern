// Push notifications to your phone: when a mousetrap finds a book, and when a
// download is in your library (or failed).
//
// Each profile sets its own address in Settings → You, so everyone gets only
// their own news. Three kinds of address work:
//  - ntfy (ntfy.sh or your own server): https://ntfy.sh/your-secret-topic
//    Subscribe to the same topic in the ntfy app.
//  - Discord: a channel's webhook address.
//  - Anything else that takes JSON (Gotify, Home Assistant, n8n...):
//    Lectern posts { title, message, event }.
//
// A notification that can't be sent is logged and dropped: it never stops a
// download or a mousetrap.
import type { Db } from '../db.js';
import { USER_AGENT, type FetchFn } from '../http.js';

export type NotifyFormat = 'ntfy' | 'discord' | 'json';
export const NOTIFY_FORMATS: readonly NotifyFormat[] = ['ntfy', 'discord', 'json'];

export type NotifyEvent = 'trap-found' | 'trap-added' | 'download-done' | 'download-failed' | 'test';

export interface Note {
  event: NotifyEvent;
  title: string;
  message: string;
}

// ntfy shows these emoji tags next to the title.
const NTFY_TAGS: Record<NotifyEvent, string> = {
  'trap-found': 'mouse',
  'trap-added': 'mouse',
  'download-done': 'books',
  'download-failed': 'warning',
  test: 'wave',
};

/** The request to send for one notification. Pure, so it's easy to test. */
export function buildRequest(format: NotifyFormat, address: string, note: Note): { url: string; body: string } {
  if (format === 'ntfy') {
    // ntfy's JSON form (POST to the server, topic in the body) keeps titles
    // with accents and curly quotes intact, which headers can't.
    const url = new URL(address);
    const topic = url.pathname.replace(/^\/+|\/+$/g, '');
    url.pathname = '/';
    return {
      url: url.toString(),
      body: JSON.stringify({ topic, title: note.title, message: note.message, tags: [NTFY_TAGS[note.event]] }),
    };
  }
  if (format === 'discord') {
    return { url: address, body: JSON.stringify({ content: `**${note.title}**\n${note.message}`.slice(0, 1900) }) };
  }
  return { url: address, body: JSON.stringify({ title: note.title, message: note.message, event: note.event }) };
}

/** A notification address must be a plain web address; ntfy needs a topic in it. */
export function checkAddress(format: NotifyFormat, address: string): string | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'That isn’t a web address.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'The address needs to start with https:// (or http://).';
  if (url.username || url.password) return 'Put the address without a username or password in it.';
  if (format === 'ntfy' && !/^\/[^/]+\/?$/.test(url.pathname)) return 'For ntfy, add your topic: https://ntfy.sh/your-topic';
  return undefined;
}

export interface NotifySettings {
  url?: string;
  format: NotifyFormat;
}

export class Notifier {
  constructor(
    private readonly o: {
      db: Db;
      fetch: FetchFn;
      log?: { warn: (obj: object, msg: string) => void };
    },
  ) {}

  settingsFor(userId: number): NotifySettings {
    const row = this.o.db.prepare('SELECT notify_url, notify_format FROM users WHERE id = ?').get(userId) as
      | { notify_url: string | null; notify_format: string }
      | undefined;
    const format = (NOTIFY_FORMATS as readonly string[]).includes(row?.notify_format ?? '') ? (row!.notify_format as NotifyFormat) : 'ntfy';
    return { url: row?.notify_url ?? undefined, format };
  }

  /** Send to one profile, if they've set an address. Never throws. */
  async send(userId: number | null | undefined, note: Note): Promise<void> {
    if (userId == null) return;
    try {
      await this.deliver(userId, note);
    } catch (err) {
      this.o.log?.warn({ userId, event: note.event, err: (err as Error).message }, 'Couldn’t send a notification');
    }
  }

  /** "Send a test": throws a readable error, so the person sees what's wrong. */
  async test(userId: number): Promise<void> {
    const { url } = this.settingsFor(userId);
    if (!url) throw new Error('Set an address first.');
    await this.deliver(userId, { event: 'test', title: 'Lectern', message: 'Notifications work. You’ll hear from Lectern here.' });
  }

  private async deliver(userId: number, note: Note): Promise<void> {
    const { url: address, format } = this.settingsFor(userId);
    if (!address) return;
    const { url, body } = buildRequest(format, address, note);
    let res: Response;
    try {
      res = await this.o.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body,
        // Never follow a redirect somewhere else with the message.
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new Error(`Couldn’t reach the notification address: ${(err as Error).message}`);
    }
    if (!res.ok) throw new Error(`The notification address answered ${res.status}.`);
  }
}
