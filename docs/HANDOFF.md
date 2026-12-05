# Handoff: picking up work on Lectern

Read this first in a new session, then `CLAUDE.md` (the rules) and `docs/DESIGN.md`
(the product). Together they replace the long chat history this project was built in.
This repo is **public**, so nothing here names people, hosts, addresses or real paths.
The owner's own deployment (the home server, its folders, VPN and other apps) is
described in the owner's private seedbox repo (`LAYOUT.md` there), not here.

_Last updated: 2026-12-04. Branch `mousesearch-ideas` (PR) adds the account check, safer
auto mousetraps, "in your library", notifications, Send to Kindle, Transmission/Deluge and a
UI clean-up, after comparing Lectern with MouseSearch (ideas only, no code)._

## How we work

- **The owner is learning as he goes.** Explain in plain language when asked, keep code
  plain and commented, and give short summaries rather than long recaps.
- **Two Claudes.** This session (cloud) writes the code and pushes branches/PRs to GitHub.
  A separate Claude Code runs **on the home server** and deploys. To change the
  server, write a **prompt for the owner to paste** into that Claude Code. Make it read-only
  or check-first, with **CHECKPOINTs** where it stops and reports. It must never print secrets,
  must back up the database before a migration, and must use `docker exec -u 1000:1000`
  when it reads the database.
- **Secrets never pass through chat.** Keys, cookies and passwords are entered on the server
  or in Lectern's Settings, never pasted to Claude.
- **Don't start downloads for the owner**, and never add `&fl` (it spends a freeleech wedge).
- **Commits:** small, one item at a time, tests passing. Commit messages end with the
  attribution lines the session asks for. The GitHub app can't delete branches (403), so the
  owner deletes old ones in the GitHub UI.

## Owner decisions to keep

| Decision | Detail |
|---|---|
| Hardlink only | No copy/"download and sort" option. It was built, then removed on request. Copying happens only as an automatic fallback across drives, and the app says when it does. |
| qBittorrent category per profile | The profile's name for audiobooks, `<Name>-Ebook` for ebooks. `QB_CATEGORY` is only a fallback. |
| qBittorrent tags | `audiobook`/`ebook`, `MAM`, `mamid=<id>`, `lectern`. Keep `mamid=`: other tools on the box rely on it. |
| API key | qBittorrent API key (5.2+) preferred; username/password kept as the fallback. |
| MAM-first search | One MAM request per search, fuzzy matching locally. The owner's biggest pain point was MAM search being too exact. |
| Language per profile | Author/series pages must not show other languages or look-alike authors (an "R. Knight" page used to show "R.J. Knight" and "A.R. Knight"). |
| Tidy up | Details first, folders later. Example of the wanted behaviour: "Monster Girl Defense Force: Skulls and Stones" becomes title **Skulls and Stones**, series **Monster Girl Defense Force #2**. |
| Mousetraps | The owner chooses per trap whether it notifies or auto-adds. Checks run every ~12 hours. |
| Licence | GPL-3.0-or-later. Brand: forest green `#1F3A2E`, cream `#F1E6CF`. |
| Look and feel | Like Audible/Amazon: simple, cover-forward, phone first, runs in the browser (no native app). |
| Not copied from MouseSearch | No auto-buying VIP, upload credit or wedges (bonus store isn't one of Lectern's three MAM endpoints), no dynamic seedbox IP updater, no `dlLink`. |

## Where things stand

Done and deployed (see the roadmap in `CLAUDE.md`):
- search, book/author/series pages, Add to Library, profiles and sign-in;
- the Settings panel, MAM stats, Tidy up (details);
- mousetraps, the README, the Docker image and CI.

**Open work, in rough priority order:**

0. **Roll out `mousesearch-ideas`** (migration 7). Then test for real: a notification address
   (ntfy), Send to Kindle with a real SMTP account, and the account check with real stats.
   Transmission and Deluge are tested only against fakes of their APIs.

1. **Tidy up still picks wrong or different-series matches sometimes.** Dec 5: the scan
   export arrived (seedbox repo, `tidy-export` branch). The owner's screenshots gave six bugs, fixed
   in `tidy-fixes-dec5` with `test/tidyDec5.test.ts`: taglines as titles, wrong ASINs trusted,
   Island/Islands, junk series ("1", "Book 2"), `&amp;`, a second series in the subtitle. Earlier note: The plan was to get a
   real scan export from the server and turn the bad cases into regression tests in
   `packages/server/test/tidy.test.ts`. The owner's server Claude was asked to write
   `tidy-export/scan-<date>.jsonl` (one line per book: current details, proposal, status,
   reason) to the private seedbox repo, on branch `tidy-export`. It hadn't arrived yet. Fetch
   that branch or ask the owner. Don't commit real library data to this public repo; turn
   cases into made-up fixtures that have the same shape.
2. **The owner should undo an old Tidy run.** About 222 fixes were applied from a scan made
   before several rule fixes. The advice was **Undo this run**, then rescan.
3. **Test Add to Library with a real download** (roadmap item 4), including ebooks.
4. **The ebook side** (roadmap 6): ebook libraries per profile exist; matching and import for
   ebooks need real testing. Converting to EPUB was an early idea, and isn't built.
5. **New releases / followed authors** (roadmap 6), checked in the background within the MAM
   budget, never when a page opens.
6. **Tidy folders** (moving files to `Author/Series/Book N - Title/`). It must keep seeding
   working (hardlinks) and be undoable.
7. **Release:** tag `v0.1.0` so `:latest` exists, make the GHCR package public, and check
   MAM's rules on automated tools before sharing it with the MAM community.
8. Ideas parked by the owner: after "Add", close the book page or stay on it; optional Calibre
   support; offline support for the installed app.

## Map of the code

Server: `packages/server/src`

| Area | Files | Notes |
|---|---|---|
| Startup | `index.ts`, `app.ts` | `app.ts` builds Fastify, wires the services and starts the background jobs (unless `watchDownloads: false`, which tests use). |
| Config | `config.ts`, `settings.ts` | Environment values are defaults and values saved in the DB win. Always use `readConfig()`. Secrets are masked; changing an address needs its secret typed again. |
| Database | `db.ts` | Numbered migrations through `user_version`. Currently 7: 4 is `users.language`, 5 is `tidy_runs`/`tidy_items`, 6 is `mousetraps`, 7 is request size/freeleech/kindle_sent_at, `mousetraps.auto_retry_at`, and per-profile notify/Kindle columns. Add new ones at the end and never edit old ones. Also a `kv` table, used for counters and caches. |
| Auth | `auth/*`, `routes/auth.ts` | The guard decides by `req.routeOptions.url`. It also checks Origin, uses scrypt and hashed session tokens, needs a setup code, and runs a login limiter. |
| MAM | `mam/client.ts`, `mam/parse.ts`, `mam/stats.ts` | The only code that talks to MAM: a queue with 2 s spacing, a 3 h cache, 150 searches a day, a `wg0` guard and cookie refresh. |
| Search | `search/mamSearch.ts`, `details.ts`, `onMam.ts`, `browse.ts`, `availability.ts`, `suggest.ts` | `mamSearch` groups torrents into books and ranks them. `details` adds covers and descriptions for books on screen. `browse` builds author and series pages from Audible. |
| Metadata | `metadata/audible.ts`, `googleBooks.ts`, `openLibrary.ts` | When a source answers "quota exceeded", it rests for an hour. |
| Downloads | `requests/service.ts`, `qbittorrent/client.ts`, `torrent/torrentFile.ts` | The request state machine and the 10 s watcher. Torrents are followed by info hash. |
| Import | `library/importer.ts`, `library/hardlinkCheck.ts`, `audiobookshelf/client.ts` | Builds the folder layout, writes `metadata.json`, saves the cover and triggers an ABS scan. |
| Covers | `coverFetch.ts`, `routes/covers.ts` | An allowlist of hosts, every redirect re-checked, WebP cache. |
| Tidy up | `tidy/propose.ts` (rules, pure functions), `tidy/service.ts` (scan/apply/undo) | See below. |
| Mousetraps | `mousetrap/service.ts`, `routes/mousetraps.ts` | `autoAdd` applies the safety limits. |
| Account check | `requests/accountCheck.ts` | Pure functions; `pendingSince` adds downloads since the last stats. |
| Torrent clients | `torrent/client.ts`, `torrent/transmission.ts`, `torrent/deluge.ts`, `qbittorrent/client.ts` | |
| In your library | `library/owned.ts`, `routes/library.ts` | |
| Notifications, Kindle | `notify/notifier.ts`, `kindle/sender.ts`, `routes/delivery.ts` | |

Shared: `packages/shared/src`. `types.ts` has every API type, `language.ts` has languages and `sameAuthor`, and `match.ts` has fuzzy title/author scoring.
Web: `packages/web/src`. Views are in `views/`; settings panels are in `components/settings/`; `api.ts` is the single API client; `session.ts` holds the signed-in profile.

## Tidy up rules and why each exists

Each rule came from a real mistake the owner caught in screenshots. They're all in `tidy/propose.ts` and covered by `tidy.test.ts`.

- **Series names aren't renamed for spelling.** `seriesKey`/`sameSeries` treat "Paradox" and
  "Paradox Series" as the same series. Renaming one book's series would split the series in
  Audiobookshelf. `seriesChange` only adds a missing series or fixes its number.
- **A match from a different series is only used if its title clearly matches.** Even then
  it's "needs a look", and `replaceSeries` takes Audible's series. Example: "A Warm Place"
  (book 8) was once matched to "Lakeside Cougars" book 2.
- **Narrators, year and cover are filled only when missing.** Earlier versions replaced
  narrators.
- **Placeholder titles** ("Series, Book 3") are looked up by series and number:
  `seriesFromTitle`, `chooseBySeries`.
- **Never drop real words from a title.** `losesWords` checks this; the subtitle isn't counted
  as kept. `ownTitle` uses the part after the colon when Audible's title is just the series
  name. `titleVariants` also searches "Series: Book Name" by the part after the colon.
  `numberFromPath` (from ABS, the title or the folder) rules out other books in the series.
- **Undo** works per run and per book. Applying a run saves each book's "before".

The remaining problem (open work #1): some books still get a match from a different series,
or the wrong book in the right series. Start from real cases.

## Checks before pushing

```
npm run typecheck && npm test && npm run build
```
144 tests passed on `mousesearch-ideas`. When a server change needs a rollout, write the server prompt:
pull, back up `lectern.db`, rebuild only the `lectern` container, check the logs, and
report.
