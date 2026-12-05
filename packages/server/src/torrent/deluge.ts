// Talking to Deluge through its Web UI's JSON-RPC API (Deluge 2).
//
// How it goes: sign in with the Web UI password (a session cookie comes back),
// make sure the Web UI is connected to a Deluge daemon, then call "core.*"
// methods. Lectern's category becomes a label when the Label plugin is on
// (Deluge only allows lower-case labels: "sam", "sam-ebook"); without the
// plugin, downloads still work.
import { USER_AGENT, type FetchFn } from '../http.js';
import { TorrentClientError, type AddOptions, type TorrentClient, type TorrentStatus } from './client.js';

export interface DelugeSettings {
  /** The Web UI address, e.g. http://deluge:8112 */
  url?: string;
  /** The Web UI password. */
  password?: string;
}

interface DelugeStatus {
  name?: string;
  progress?: number;
  state?: string;
  save_path?: string;
  eta?: number;
  files?: Array<{ path: string }>;
}

/** "Sam-Ebook" → "sam-ebook": the characters Deluge's Label plugin allows. */
export const delugeLabel = (category: string): string =>
  category.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'lectern';

export class DelugeClient implements TorrentClient {
  readonly label = 'Deluge';
  private cookie?: string;
  private cookieFor?: string;
  private nextId = 1;

  constructor(
    private readonly source: () => DelugeSettings,
    private readonly fetchFn: FetchFn,
  ) {}

  private get settings(): DelugeSettings {
    const s = this.source();
    const key = JSON.stringify([s.url, s.password]);
    if (key !== this.cookieFor) {
      this.cookie = undefined;
      this.cookieFor = key;
    }
    return s;
  }

  isConfigured(): boolean {
    return !!this.settings.url;
  }

  async describe(): Promise<string> {
    const version = await this.call<string>('daemon.info', []);
    return `Deluge ${version}, signed in.`;
  }

  async add(file: Buffer, opts: AddOptions): Promise<void> {
    const hash = await this.call<string | null>('core.add_torrent_file', [
      'lectern.torrent',
      file.toString('base64'),
      opts.savePath ? { download_location: opts.savePath } : {},
    ]);
    if (!hash) return; // already there (Deluge answers null for duplicates)
    const label = delugeLabel(opts.category);
    try {
      await this.call('label.add', [label]).catch(() => undefined); // fails when it exists: fine
      await this.call('label.set_torrent', [hash, label]);
    } catch {
      /* no Label plugin */
    }
  }

  async status(hash: string): Promise<TorrentStatus | undefined> {
    const s = await this.call<DelugeStatus>('core.get_torrent_status', [hash.toLowerCase(), ['name', 'progress', 'state', 'save_path', 'eta']]);
    if (!s || s.name === undefined) return undefined;
    const progress = Math.min(1, (s.progress ?? 0) / 100);
    const state = s.state ?? '';
    return {
      hash: hash.toLowerCase(),
      name: s.name,
      progress,
      state,
      savePath: s.save_path ?? '',
      etaSeconds: s.eta && s.eta > 0 ? s.eta : undefined,
      finished: progress >= 1 && state !== 'Checking' && state !== 'Error',
      error: state === 'Error',
    };
  }

  async fileNames(hash: string): Promise<string[]> {
    const s = await this.call<DelugeStatus>('core.get_torrent_status', [hash.toLowerCase(), ['files']]);
    return (s?.files ?? []).map((f) => f.path);
  }

  // ── Plumbing ──

  /** Call a method, signing in and connecting to the daemon first if needed. */
  private async call<T>(method: string, params: unknown[]): Promise<T> {
    if (!this.settings.url) throw new TorrentClientError('not-configured', 'Deluge isn’t set up yet. Set its Web UI address.');
    if (!this.cookie) await this.signIn();
    try {
      return await this.raw<T>(method, params);
    } catch (err) {
      // Error code 1: not signed in (the session ended). Sign in again, once.
      if ((err as { code?: number }).code !== 1) throw err;
      this.cookie = undefined;
      await this.signIn();
      return this.raw<T>(method, params);
    }
  }

  private async signIn(): Promise<void> {
    const ok = await this.raw<boolean>('auth.login', [this.settings.password ?? '']);
    if (!ok || !this.cookie) throw new TorrentClientError('bad-login', 'Deluge didn’t accept the Web UI password.');
    // The Web UI must be connected to a daemon; connect to the first one if not.
    if (!(await this.raw<boolean>('web.connected', []))) {
      const hosts = await this.raw<Array<[string, ...unknown[]]>>('web.get_hosts', []);
      const first = hosts?.[0]?.[0];
      if (!first) throw new TorrentClientError('error', 'Deluge’s Web UI isn’t connected to a Deluge daemon. Add one in its Connection Manager.');
      await this.raw('web.connect', [first]);
    }
  }

  private async raw<T>(method: string, params: unknown[]): Promise<T> {
    const url = `${this.settings.url!.replace(/\/+$/, '')}/json`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'User-Agent': USER_AGENT,
          'Content-Type': 'application/json',
          ...(this.cookie ? { Cookie: this.cookie } : {}),
        },
        body: JSON.stringify({ method, params, id: this.nextId++ }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new TorrentClientError('unreachable', `Can’t reach Deluge at ${this.settings.url}: ${(err as Error).message}`);
    }
    const cookie = /(_session_id=[^;,\s]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
    if (cookie) this.cookie = cookie;
    if (!res.ok) throw new TorrentClientError('error', `Deluge answered ${res.status}.`);
    const body = (await res.json()) as { result?: T; error?: { message?: string; code?: number } | null };
    if (body.error) {
      const e = new TorrentClientError(body.error.code === 1 ? 'bad-login' : 'error', `Deluge: ${body.error.message ?? 'error'}`);
      (e as unknown as { code?: number }).code = body.error.code;
      throw e;
    }
    return body.result as T;
  }
}
