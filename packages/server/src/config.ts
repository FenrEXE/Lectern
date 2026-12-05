// Reads Lectern's settings from environment variables, once, at startup.
// Every setting is listed in .env.example at the repo root.
import path from 'node:path';
import { z } from 'zod';

// Blank values count as "not set", so a copied .env.example works as-is.
const optional = z
  .string()
  .trim()
  .transform((v) => (v === '' ? undefined : v))
  .optional();

const optionalUrl = optional.refine(
  (v) => v === undefined || /^https?:\/\//.test(v),
  'must start with http:// or https://',
);

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  HOST: z.string().default('0.0.0.0'),
  DATA_DIR: z.string().default('./data'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  TRUST_PROXY: optional,
  MAM_ID: optional,
  MAM_REQUIRE_INTERFACE: optional,
  TORRENT_CLIENT: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => v || 'qbittorrent')
    .pipe(z.enum(['qbittorrent', 'transmission', 'deluge']))
    .default('qbittorrent'),
  TR_URL: optionalUrl,
  TR_USER: optional,
  TR_PASS: optional,
  DELUGE_URL: optionalUrl,
  DELUGE_PASS: optional,
  QB_URL: optionalUrl,
  QB_USER: optional,
  QB_PASS: optional,
  QB_API_KEY: optional,
  QB_CATEGORY: z.string().trim().default('lectern'),
  QB_SAVE_PATH: optional,
  QB_PATH_FROM: optional,
  QB_PATH_TO: optional,
  LIBRARY_AUDIOBOOKS_DIR: optional,
  LIBRARY_EBOOKS_DIR: optional,
  ABS_URL: optionalUrl,
  ABS_API_KEY: optional,
  ABS_AUDIOBOOKS_LIBRARY_ID: optional,
  ABS_EBOOKS_LIBRARY_ID: optional,
  AUDIBLE_REGION: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => v || 'us')
    .pipe(z.enum(['us', 'uk', 'ca', 'au', 'de', 'fr', 'it', 'es', 'in', 'jp']))
    .default('us'),
  GOOGLE_BOOKS_API_KEY: optional,
  SMTP_HOST: optional,
  SMTP_PORT: optional.refine((v) => v === undefined || /^\d{1,5}$/.test(v), 'must be a port number'),
  SMTP_SECURE: optional,
  SMTP_USER: optional,
  SMTP_PASS: optional,
  SMTP_FROM: optional.refine((v) => v === undefined || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'must be an email address'),
});

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /**
   * Behind a reverse proxy: which proxy to believe about the visitor's real
   * address and https: true (any), or the proxy's addresses/CIDRs.
   * Unset = no proxy, trust nobody.
   */
  trustProxy: boolean | string;
  mam: {
    cookie?: string;
    /** A network interface (e.g. "wg0") that must exist before Lectern talks to MAM. */
    requireInterface?: string;
  };
  /** Which torrent client gets the downloads, and how to reach Transmission or Deluge. */
  torrentClient: {
    type: 'qbittorrent' | 'transmission' | 'deluge';
    transmission: { url?: string; username?: string; password?: string };
    deluge: { url?: string; password?: string };
  };
  /**
   * qBittorrent's connection, plus settings for whichever client is used (the
   * QB_ names are kept so existing setups don't break): category, save path,
   * and the path mapping.
   */
  qbittorrent: {
    url?: string;
    username?: string;
    password?: string;
    /** qBittorrent 5.2+ API key; used instead of username/password when set. */
    apiKey?: string;
    /** Category Lectern's downloads go in. */
    category: string;
    /** Where qBittorrent should save them (as qBittorrent sees it). */
    savePath?: string;
    /**
     * When qBittorrent and Lectern see the same files under different paths,
     * replace `pathFrom` (qBittorrent's view) with `pathTo` (Lectern's).
     */
    pathFrom?: string;
    pathTo?: string;
  };
  /** The folders books are filed into, per kind. Unset = "Add" is off for that kind. */
  libraries: { audiobook?: string; ebook?: string };
  audiobookshelf: { url?: string; apiKey?: string; libraryIds: { audiobook?: string; ebook?: string } };
  audibleRegion: string;
  googleBooksApiKey?: string;
  /** An email account Lectern sends from (Send to Kindle). Unset host = off. */
  smtp: {
    host?: string;
    port: number;
    /** true: TLS from the start (usually port 465). false: STARTTLS (usually 587). */
    secure: boolean;
    user?: string;
    pass?: string;
    from?: string;
  };
}

/**
 * Settings can change while Lectern runs (the admin panel saves them), so
 * services take either a fixed Config (tests) or a function returning the
 * current one, and read it fresh each time.
 */
export type ConfigSource = Config | (() => Config);
export const readConfig = (source: ConfigSource): Config => (typeof source === 'function' ? source() : source);

/** Parse and check settings. Throws a readable error listing every bad value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Lectern's settings have problems:\n${problems}`);
  }
  const e = parsed.data;
  const trimSlash = (u?: string) => u?.replace(/\/+$/, '');
  // People often paste the whole "mam_id=..." cookie; keep just the value.
  const mamCookie = e.MAM_ID?.replace(/^mam_id=/, '').replace(/;.*$/, '');
  return {
    port: e.PORT,
    host: e.HOST,
    dataDir: path.resolve(e.DATA_DIR),
    logLevel: e.LOG_LEVEL,
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    mam: { cookie: mamCookie || undefined, requireInterface: e.MAM_REQUIRE_INTERFACE },
    torrentClient: {
      type: e.TORRENT_CLIENT,
      transmission: { url: trimSlash(e.TR_URL), username: e.TR_USER, password: e.TR_PASS },
      deluge: { url: trimSlash(e.DELUGE_URL), password: e.DELUGE_PASS },
    },
    qbittorrent: {
      url: trimSlash(e.QB_URL),
      username: e.QB_USER,
      password: e.QB_PASS,
      apiKey: e.QB_API_KEY,
      category: e.QB_CATEGORY || 'lectern',
      savePath: e.QB_SAVE_PATH,
      pathFrom: e.QB_PATH_FROM,
      pathTo: e.QB_PATH_TO,
    },
    libraries: { audiobook: e.LIBRARY_AUDIOBOOKS_DIR, ebook: e.LIBRARY_EBOOKS_DIR },
    audiobookshelf: {
      url: trimSlash(e.ABS_URL),
      apiKey: e.ABS_API_KEY,
      libraryIds: { audiobook: e.ABS_AUDIOBOOKS_LIBRARY_ID, ebook: e.ABS_EBOOKS_LIBRARY_ID },
    },
    audibleRegion: e.AUDIBLE_REGION,
    googleBooksApiKey: e.GOOGLE_BOOKS_API_KEY,
    smtp: {
      host: e.SMTP_HOST,
      port: e.SMTP_PORT ? Number(e.SMTP_PORT) : 587,
      // Unset: decide from the port, as most mail providers expect.
      secure: e.SMTP_SECURE ? e.SMTP_SECURE === 'true' : e.SMTP_PORT === '465',
      user: e.SMTP_USER,
      pass: e.SMTP_PASS,
      from: e.SMTP_FROM ?? (e.SMTP_USER?.includes('@') ? e.SMTP_USER : undefined),
    },
  };
}

/** "true" → trust any proxy; "172.18.0.0/16,10.0.0.2" → only those addresses. */
function parseTrustProxy(value?: string): boolean | string {
  if (!value || value === 'false') return false;
  return value === 'true' ? true : value;
}
