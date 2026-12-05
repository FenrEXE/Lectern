// Talking to Transmission's RPC API (Transmission 3 and 4).
// Spec: https://github.com/transmission/transmission/blob/main/docs/rpc-spec.md
//
// Two quirks:
//  - Every request needs a session id. The first answer is 409 with the id in
//    a header; Lectern keeps it and repeats the request.
//  - Transmission has no categories, so Lectern's category and tags become
//    labels ("Sam", "audiobook", "MAM", "mamid=123", "lectern").
import { USER_AGENT, type FetchFn } from '../http.js';
import { TorrentClientError, type AddOptions, type TorrentClient, type TorrentStatus } from './client.js';

export interface TransmissionSettings {
  /** e.g. http://transmission:9091 (Lectern adds /transmission/rpc when it's missing). */
  url?: string;
  username?: string;
  password?: string;
}

// Transmission's status numbers.
const CHECK_WAIT = 1;
const CHECKING = 2;
// error 3 is a local error (disk, missing files); 1 and 2 are only tracker trouble.
const LOCAL_ERROR = 3;

interface TrTorrent {
  hashString: string;
  name: string;
  percentDone: number;
  status: number;
  downloadDir: string;
  eta: number;
  error: number;
  errorString?: string;
  files?: Array<{ name: string }>;
}

export class TransmissionClient implements TorrentClient {
  readonly label = 'Transmission';
  private sessionId?: string;

  constructor(
    private readonly source: () => TransmissionSettings,
    private readonly fetchFn: FetchFn,
  ) {}

  private get settings(): TransmissionSettings {
    return this.source();
  }

  isConfigured(): boolean {
    return !!this.settings.url;
  }

  private endpoint(): string {
    const url = this.settings.url!.replace(/\/+$/, '');
    return /\/rpc$/.test(url) ? url : `${url}/transmission/rpc`;
  }

  async describe(): Promise<string> {
    const args = await this.rpc<{ version?: string }>('session-get', { fields: ['version'] });
    return `Transmission ${args.version ?? ''}`.trim() + ', signed in.';
  }

  async add(file: Buffer, opts: AddOptions): Promise<void> {
    const args = await this.rpc<{ 'torrent-added'?: { hashString: string }; 'torrent-duplicate'?: { hashString: string } }>('torrent-add', {
      metainfo: file.toString('base64'),
      ...(opts.savePath ? { 'download-dir': opts.savePath } : {}),
    });
    const hash = args['torrent-added']?.hashString ?? args['torrent-duplicate']?.hashString;
    if (!hash) return;
    // Labels need Transmission 3+; without them the download still works.
    try {
      await this.rpc('torrent-set', { ids: [hash], labels: [opts.category, ...opts.tags] });
    } catch {
      /* older Transmission: no labels */
    }
  }

  async status(hash: string): Promise<TorrentStatus | undefined> {
    const t = (await this.get(hash, ['hashString', 'name', 'percentDone', 'status', 'downloadDir', 'eta', 'error', 'errorString']))[0];
    if (!t) return undefined;
    const checking = t.status === CHECK_WAIT || t.status === CHECKING;
    return {
      hash: t.hashString,
      name: t.name,
      progress: Math.min(1, t.percentDone),
      state: t.error === LOCAL_ERROR ? `error: ${t.errorString ?? 'local error'}` : checking ? 'checking' : String(t.status),
      savePath: t.downloadDir,
      etaSeconds: t.eta > 0 ? t.eta : undefined,
      finished: t.percentDone >= 1 && !checking && t.error !== LOCAL_ERROR,
      error: t.error === LOCAL_ERROR,
    };
  }

  async fileNames(hash: string): Promise<string[]> {
    const t = (await this.get(hash, ['hashString', 'files']))[0];
    return (t?.files ?? []).map((f) => f.name);
  }

  private async get(hash: string, fields: string[]): Promise<TrTorrent[]> {
    const args = await this.rpc<{ torrents?: TrTorrent[] }>('torrent-get', { ids: [hash.toLowerCase()], fields });
    return (args.torrents ?? []).filter((t) => t.hashString.toLowerCase() === hash.toLowerCase());
  }

  /** One RPC call, getting a session id first if needed. Returns its "arguments". */
  private async rpc<T>(method: string, args: object): Promise<T> {
    if (!this.settings.url) throw new TorrentClientError('not-configured', 'Transmission isn’t set up yet. Set its address.');
    let res = await this.post(method, args);
    if (res.status === 409) {
      this.sessionId = res.headers.get('X-Transmission-Session-Id') ?? undefined;
      res = await this.post(method, args);
    }
    if (res.status === 401) throw new TorrentClientError('bad-login', 'Transmission didn’t accept the username or password.');
    if (res.status === 403) throw new TorrentClientError('banned', 'Transmission refused Lectern. Check its rpc-whitelist setting.');
    if (!res.ok) throw new TorrentClientError('error', `Transmission answered ${res.status}.`);
    const body = (await res.json()) as { result?: string; arguments?: T };
    if (body.result !== 'success') throw new TorrentClientError('error', `Transmission said: ${body.result ?? 'no answer'}`);
    return (body.arguments ?? {}) as T;
  }

  private async post(method: string, args: object): Promise<Response> {
    const { username, password } = this.settings;
    try {
      return await this.fetchFn(this.endpoint(), {
        method: 'POST',
        headers: {
          'User-Agent': USER_AGENT,
          'Content-Type': 'application/json',
          ...(this.sessionId ? { 'X-Transmission-Session-Id': this.sessionId } : {}),
          ...(username || password ? { Authorization: `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}` } : {}),
        },
        body: JSON.stringify({ method, arguments: args }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new TorrentClientError('unreachable', `Can’t reach Transmission at ${this.settings.url}: ${(err as Error).message}`);
    }
  }
}
