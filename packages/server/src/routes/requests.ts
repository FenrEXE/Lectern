// GET  /api/requests            your latest "Add to Library" requests (?all=1: everyone's, admins only)
// POST /api/requests            add a book: { kind, book, torrent: { id, title, sizeBytes?, freeleech? }, force? }
//                               409 { code: 'account-check' } when the MAM account check says no; force adds anyway
// POST /api/requests/:id/retry  try a failed one again
// POST /api/requests/:id/kindle email a finished ebook to its owner's Kindle
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { LibraryRequest } from '@lectern/shared';
import { isAllowedCover } from '../coverFetch.js';
import { RequestError, type RequestService } from '../requests/service.js';
import { KindleError, type KindleSender } from '../kindle/sender.js';

const series = z.object({ name: z.string().min(1).max(300), number: z.string().max(20).optional() });
const createBody = z.object({
  kind: z.enum(['audiobook', 'ebook']),
  torrent: z.object({
    id: z.string().regex(/^\d+$/),
    title: z.string().min(1).max(500),
    sizeBytes: z.number().int().nonnegative().optional(),
    freeleech: z.boolean().optional(),
  }),
  force: z.boolean().optional(),
  book: z.object({
    title: z.string().trim().min(1).max(500),
    subtitle: z.string().max(500).optional(),
    authors: z.array(z.string().max(200)).max(10).default([]),
    narrators: z.array(z.string().max(200)).max(20).optional(),
    series: z.array(series).max(5).optional(),
    description: z.string().max(20_000).optional(),
    asin: z.string().max(20).optional(),
    isbn: z.string().max(20).optional(),
    publishedYear: z.number().int().optional(),
    durationMinutes: z.number().optional(),
    // A cover from anywhere else is dropped (the book is still added).
    coverUrl: z
      .string()
      .max(2000)
      .optional()
      .transform((u) => (u && isAllowedCover(u) ? u : undefined)),
  }),
});

export function requestRoutes(app: FastifyInstance, requests: RequestService, kindle: KindleSender): void {
  app.get<{ Querystring: { all?: string } }>('/api/requests', async (req): Promise<LibraryRequest[]> => {
    const everyone = req.query.all === '1' && req.user!.role === 'admin';
    return requests.list(everyone ? undefined : req.user!.id);
  });

  app.post('/api/requests', async (req, reply): Promise<LibraryRequest | void> => {
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Bad request' });
    const { kind, book, torrent, force } = parsed.data;
    try {
      return await requests.create({
        kind,
        book,
        torrentId: torrent.id,
        torrentTitle: torrent.title,
        sizeBytes: torrent.sizeBytes,
        freeleech: torrent.freeleech,
        force,
        userId: req.user!.id,
      });
    } catch (err) {
      if (err instanceof RequestError) return reply.code(err.statusCode).send({ error: err.message, ...(err.code ? { code: err.code } : {}) });
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/requests/:id/retry', async (req, reply): Promise<LibraryRequest | void> => {
    const existing = requests.get(Number(req.params.id));
    // Only the person who asked (or an admin) can retry.
    if (!existing || (existing.userId !== req.user!.id && req.user!.role !== 'admin')) {
      return reply.code(404).send({ error: 'No such request.' });
    }
    try {
      return requests.retry(existing.id);
    } catch (err) {
      if (err instanceof RequestError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/requests/:id/kindle', async (req, reply) => {
    const existing = requests.get(Number(req.params.id));
    // Only the person who asked (or an admin) can send it.
    if (!existing || (existing.userId !== req.user!.id && req.user!.role !== 'admin')) {
      return reply.code(404).send({ error: 'No such request.' });
    }
    try {
      const file = await kindle.send(existing.id);
      return { ok: true, message: `Sent ${file}. It should be on the Kindle in a few minutes.` };
    } catch (err) {
      if (err instanceof KindleError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });
}
