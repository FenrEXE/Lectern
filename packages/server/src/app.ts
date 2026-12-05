// Builds the Fastify app: API routes, plus the built web app when it exists.
// Kept separate from index.ts so tests can build the app without starting a server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { HOUR, pruneCache } from './cache.js';
import { installGuard, LoginLimiter } from './auth/guard.js';
import { SessionStore } from './auth/sessions.js';
import { UserStore } from './auth/users.js';
import type { Db } from './db.js';
import type { FetchFn } from './http.js';
import { AbsClient } from './audiobookshelf/client.js';
import { MamClient, type MamClientOptions } from './mam/client.js';
import { QbClient } from './qbittorrent/client.js';
import { ChosenClient } from './torrent/client.js';
import { TransmissionClient } from './torrent/transmission.js';
import { DelugeClient } from './torrent/deluge.js';
import { RequestService } from './requests/service.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { browseRoutes } from './routes/browse.js';
import { coverRoutes } from './routes/covers.js';
import { healthRoutes } from './routes/health.js';
import { requestRoutes } from './routes/requests.js';
import { searchRoutes } from './routes/search.js';
import { tidyRoutes } from './routes/tidy.js';
import { TidyService } from './tidy/service.js';
import { MousetrapService } from './mousetrap/service.js';
import { mousetrapRoutes } from './routes/mousetraps.js';
import { MamStatsService } from './mam/stats.js';
import { mamStatsRoutes } from './routes/mamStats.js';
import { Settings } from './settings.js';
import { OwnedBooks } from './library/owned.js';
import { libraryRoutes } from './routes/library.js';
import { Notifier } from './notify/notifier.js';
import { deliveryRoutes } from './routes/delivery.js';
import { KindleSender, type Mailer } from './kindle/sender.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// packages/server/dist → packages/web/dist (the same in Docker and locally)
const DEFAULT_WEB_DIR = path.resolve(here, '../../web/dist');

export interface AppOptions {
  /** Environment variables: the default settings, before anything saved in the admin panel. */
  env: NodeJS.ProcessEnv;
  db: Db;
  version: string;
  /** Where the built web app lives. Defaults to packages/web/dist. */
  webDir?: string;
  logger?: boolean;
  /** Replaceable for tests. Defaults to the real fetch. */
  fetch?: FetchFn;
  /** Extra MAM client options, for tests (fake clock, interfaces...). */
  mam?: Partial<MamClientOptions>;
  /** Watch downloads in the background (off in tests). Default true. */
  watchDownloads?: boolean;
  /** Fixed first-run setup code, for tests. Normally random and printed in the log. */
  setupCode?: string;
  /** Mousetrap options, for tests (fake clock and randomness). */
  mousetraps?: { now?: () => number; random?: () => number };
  /** Tidy up options, for tests (no pauses). */
  tidy?: { sleep?: (ms: number) => Promise<void> };
  /** Replaceable email sender, for tests. */
  mailer?: () => Mailer;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Exposed so tests can wait for a Tidy up job to finish. */
    tidy: TidyService;
    /** Exposed so tests can run a background round directly. */
    mousetraps: MousetrapService;
  }
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const settings = new Settings(opts.db, opts.env);
  // Every service reads settings through this, so admin-panel changes apply straight away.
  const config = settings.config;
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config().logLevel },
    bodyLimit: 1024 * 1024,
    // Read once at startup: a proxy is part of how Lectern is deployed.
    trustProxy: config().trustProxy,
  });
  const fetchFn = opts.fetch ?? fetch;

  const users = new UserStore(opts.db);
  const sessions = new SessionStore(opts.db);
  installGuard(app, sessions, users);

  const mam = new MamClient({ db: opts.db, config, fetch: fetchFn, log: app.log, ...opts.mam });
  const qb = new QbClient(() => config().qbittorrent, fetchFn);
  // The torrent client chosen in Settings; switching needs no restart.
  const client = new ChosenClient(() => config().torrentClient.type, {
    qbittorrent: qb,
    transmission: new TransmissionClient(() => config().torrentClient.transmission, fetchFn),
    deluge: new DelugeClient(() => config().torrentClient.deluge, fetchFn),
  });
  const abs = new AbsClient(() => config().audiobookshelf, fetchFn);
  const mamStats = new MamStatsService({ db: opts.db, mam, log: app.log });
  const notifier = new Notifier({ db: opts.db, fetch: fetchFn, log: app.log });
  const notify = (userId: number | null, note: Parameters<Notifier['send']>[1]) => void notifier.send(userId, note);
  const kindle = new KindleSender({
    db: opts.db,
    config,
    ebookDir: (userId) => (userId != null ? users.get(userId)?.libraries.ebook.dir : config().libraries.ebook),
    mailer: opts.mailer,
    log: app.log,
  });
  deliveryRoutes(app, { db: opts.db, notifier, kindle });
  const requests = new RequestService({
    db: opts.db,
    config,
    users,
    fetch: fetchFn,
    mam,
    client,
    abs,
    stats: () => mamStats.read().stats,
    notify,
    log: app.log,
  });

  healthRoutes(app, config, mam, requests, opts.version);
  authRoutes(app, { users, sessions, limiter: new LoginLimiter(), settings, config, setupCode: opts.setupCode });
  adminRoutes(app, { settings, config, users, sessions, mam, client, abs, fetch: fetchFn, downloadsFolder: () => requests.downloadsFolder() });
  searchRoutes(app, { db: opts.db, config, fetch: fetchFn, mam });
  browseRoutes(app, { db: opts.db, config, fetch: fetchFn });
  coverRoutes(app, { dataDir: config().dataDir, fetch: fetchFn });
  requestRoutes(app, requests, kindle);
  const owned = new OwnedBooks({ db: opts.db, abs, users });
  libraryRoutes(app, owned);
  // A filed book shows up in Audiobookshelf after its scan: re-read that library next time.
  // New ebooks go to the owner's Kindle, if they asked for that.
  requests.onDone = (requestId, libraryId) => {
    owned.forget(libraryId);
    void kindle.autoSend(requestId);
  };
  const tidy = new TidyService({ db: opts.db, abs, fetch: fetchFn, config, log: app.log, ...opts.tidy });
  tidy.markInterrupted();
  tidyRoutes(app, tidy);
  app.decorate('tidy', tidy);
  const mousetraps = new MousetrapService({
    db: opts.db,
    mam,
    requests,
    users,
    options: () => settings.options(),
    inLibrary: (userId, kind, book) => owned.has(userId, kind, book),
    notify,
    log: app.log,
    ...opts.mousetraps,
  });
  mousetrapRoutes(app, mousetraps);
  app.decorate('mousetraps', mousetraps);
  mamStatsRoutes(app, mamStats);

  // Background jobs (off in tests): following downloads, and the hourly MAM account check.
  if (opts.watchDownloads !== false) {
    requests.start();
    mamStats.start();
    mousetraps.start();
  }
  app.addHook('onClose', async () => {
    requests.stop();
    mamStats.stop();
    mousetraps.stop();
  });

  // Clear out expired cache entries and sign-in sessions hourly.
  const pruner = setInterval(() => {
    pruneCache(opts.db);
    sessions.pruneExpired();
  }, HOUR);
  pruner.unref();
  app.addHook('onClose', async () => clearInterval(pruner));

  const webDir = opts.webDir ?? DEFAULT_WEB_DIR;
  if (fs.existsSync(path.join(webDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDir });
    // Single-page app: any non-API address that isn't a file gets index.html,
    // so links like /search?q=... work when opened directly.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not found' });
    });
  } else {
    app.log.warn(`No built web app at ${webDir}; serving the API only.`);
  }

  return app;
}
