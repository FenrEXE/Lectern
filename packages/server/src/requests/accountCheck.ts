// "Is it safe for the MAM account to download this now?"
//
// Two things can get a MAM account into trouble:
//  - Unsatisfied torrents: downloads not yet seeded long enough. MAM has a
//    limit (it depends on your class) and refuses downloads once you reach it.
//  - Ratio: downloading more than you've uploaded. Your "buffer" is uploaded
//    minus downloaded. A torrent bigger than your buffer would drop your ratio
//    below 1. Freeleech torrents don't count against it.
//
// Lectern already saves the account's numbers hourly (mam/stats.ts), so this
// check costs MAM nothing. Because those numbers can be up to an hour old,
// downloads Lectern started since then are added on top ("pending").
//
// Pure functions only, so they're easy to test.
import type { MamStats } from '@lectern/shared';
import type { Db } from '../db.js';

/** Downloads Lectern started after the saved stats were taken. */
export interface Pending {
  count: number;
  /** Bytes that will count against the ratio (freeleech left out). */
  bytes: number;
}

export interface AccountCheckInput {
  stats: MamStats | null;
  pending: Pending;
  torrent: { sizeBytes?: number; freeleech?: boolean };
  /** Unsatisfied slots to always keep free. 0 when a person adds by hand. */
  unsatReserve?: number;
  /** Don't use ratio below this. Only for torrents that aren't freeleech. */
  minRatio?: number;
  /** Background adds (mousetraps) need known stats; a person adding by hand doesn't. */
  requireStats?: boolean;
}

export type AccountProblemCode = 'unsat' | 'buffer' | 'ratio' | 'unknown';

export interface AccountProblem {
  code: AccountProblemCode;
  message: string;
}

const GiB = 1024 ** 3;
export const formatGiB = (bytes: number): string => `${(bytes / GiB).toFixed(bytes < 10 * GiB ? 2 : 1)} GiB`;

/** Every reason not to download right now. Empty means go ahead. */
export function checkAccount(i: AccountCheckInput): AccountProblem[] {
  const problems: AccountProblem[] = [];
  const { stats, pending, torrent } = i;
  if (!stats) {
    if (i.requireStats) {
      problems.push({ code: 'unknown', message: 'Lectern hasn’t been able to check your MAM account yet, so it won’t add anything on its own.' });
    }
    return problems;
  }

  if (stats.unsat) {
    const reserve = i.unsatReserve ?? 0;
    const after = stats.unsat.count + pending.count + 1;
    const allowed = stats.unsat.limit - reserve;
    if (after > allowed) {
      const now = stats.unsat.count + pending.count;
      problems.push({
        code: 'unsat',
        message:
          reserve > 0
            ? `You have about ${now} of ${stats.unsat.limit} unsatisfied torrents, and ${reserve} are kept free for adding by hand.`
            : `You have about ${now} of ${stats.unsat.limit} unsatisfied torrents. MAM refuses new downloads at the limit; seed the others for 72 hours first.`,
      });
    }
  } else if (i.requireStats) {
    problems.push({ code: 'unknown', message: 'MAM didn’t say how many unsatisfied torrents you have, so Lectern won’t add anything on its own.' });
  }

  if (!torrent.freeleech) {
    const buffer = stats.uploadedBytes - stats.downloadedBytes - pending.bytes;
    if (torrent.sizeBytes !== undefined && torrent.sizeBytes > buffer) {
      problems.push({
        code: 'buffer',
        message: `This torrent is ${formatGiB(torrent.sizeBytes)} but your upload buffer is about ${formatGiB(Math.max(0, buffer))}, so it would drop your ratio below 1. Look for a freeleech copy, or seed more first.`,
      });
    }
    if (i.minRatio !== undefined && stats.ratio !== null && stats.ratio < i.minRatio) {
      problems.push({
        code: 'ratio',
        message: `Your ratio is ${stats.ratio.toFixed(2)}, below the ${i.minRatio} set for automatic adds. Only freeleech torrents are added automatically until it’s higher.`,
      });
    }
  }
  return problems;
}

/**
 * Downloads Lectern started after `since` (when the stats were taken): each
 * will be one more unsatisfied torrent, and its size counts against the ratio
 * unless it was freeleech. Requests that failed before reaching the torrent
 * client never downloaded anything, so they're left out.
 */
export function pendingSince(db: Db, since: number): Pending {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN freeleech = 1 THEN 0 ELSE COALESCE(size_bytes, 0) END), 0) AS bytes
       FROM requests WHERE created_at > ? AND (info_hash IS NOT NULL OR status = 'sending')`,
    )
    .get(new Date(since).toISOString()) as { n: number; bytes: number };
  return { count: row.n, bytes: row.bytes };
}
