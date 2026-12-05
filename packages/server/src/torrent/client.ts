// The torrent client Lectern hands downloads to: qBittorrent, Transmission or
// Deluge. Each speaks its own API; this is the small common shape Lectern needs
// from any of them: add a .torrent, follow it, and list its files.
//
// Which one is used is a setting (TORRENT_CLIENT), read on every call, so
// switching in the admin panel needs no restart.

export type ClientErrorKind = 'not-configured' | 'unreachable' | 'bad-login' | 'banned' | 'error';

/** A problem with the torrent client, worded for the person. */
export class TorrentClientError extends Error {
  constructor(
    readonly kind: ClientErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'TorrentClientError';
  }
}

export type TorrentClientType = 'qbittorrent' | 'transmission' | 'deluge';
export const CLIENT_TYPES: readonly TorrentClientType[] = ['qbittorrent', 'transmission', 'deluge'];

export const CLIENT_NAMES: Record<TorrentClientType, string> = {
  qbittorrent: 'qBittorrent',
  transmission: 'Transmission',
  deluge: 'Deluge',
};

/** A torrent's state, the same for every client. */
export interface TorrentStatus {
  hash: string;
  name: string;
  /** 0–1 */
  progress: number;
  /** The client's own word for it, for messages ("downloading", "Error"...). */
  state: string;
  /** The folder the torrent's files are in, as the client sees it. */
  savePath: string;
  /** Seconds left, when the client knows. */
  etaSeconds?: number;
  /** Completely downloaded and checked. */
  finished: boolean;
  /** Something is wrong with it (missing files, disk error...). */
  error: boolean;
}

export interface AddOptions {
  /** Where the client should save it (as the client sees it). Blank: its default. */
  savePath?: string;
  /** Lectern's category for it ("Sam", "Sam-Ebook"). Clients without categories get it as a label. */
  category: string;
  tags: string[];
}

export interface TorrentClient {
  /** "qBittorrent", "Transmission" or "Deluge", for messages. */
  readonly label: string;
  isConfigured(): boolean;
  /** Sign in and say what answered, e.g. "qBittorrent v5.0.4, signed in with the API key". */
  describe(): Promise<string>;
  /** Add a .torrent file. Success is checked afterwards with `status`, never from the reply. */
  add(file: Buffer, opts: AddOptions): Promise<void>;
  status(hash: string): Promise<TorrentStatus | undefined>;
  /** Paths inside the torrent, from its save path, e.g. "Book/01.mp3". */
  fileNames(hash: string): Promise<string[]>;
}

/** Uses whichever client is chosen right now. */
export class ChosenClient implements TorrentClient {
  constructor(
    private readonly choose: () => TorrentClientType,
    private readonly clients: Record<TorrentClientType, TorrentClient>,
  ) {}

  private get current(): TorrentClient {
    return this.clients[this.choose()];
  }

  get label(): string {
    return this.current.label;
  }

  isConfigured(): boolean {
    return this.current.isConfigured();
  }

  describe(): Promise<string> {
    return this.current.describe();
  }

  add(file: Buffer, opts: AddOptions): Promise<void> {
    return this.current.add(file, opts);
  }

  status(hash: string): Promise<TorrentStatus | undefined> {
    return this.current.status(hash);
  }

  fileNames(hash: string): Promise<string[]> {
    return this.current.fileNames(hash);
  }
}
