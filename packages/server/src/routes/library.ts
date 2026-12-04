// POST /api/library/has  { kind, books: [{ id, title, authors, asin?, isbn? }] }
//   → { owned: { [id]: 'library' | 'requested' }, checked }
// Which of these books the signed-in profile already has. Never contacts MAM.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { OwnedBooks } from '../library/owned.js';

const body = z.object({
  kind: z.enum(['audiobook', 'ebook']),
  books: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        title: z.string().min(1).max(500),
        subtitle: z.string().max(500).optional(),
        authors: z.array(z.string().max(200)).max(10).default([]),
        asin: z.string().max(20).optional(),
        isbn: z.string().max(20).optional(),
      }),
    )
    .max(100),
});

export function libraryRoutes(app: FastifyInstance, owned: OwnedBooks): void {
  app.post('/api/library/has', async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Bad request' });
    try {
      return await owned.check(req.user!.id, parsed.data.kind, parsed.data.books);
    } catch (err) {
      // Audiobookshelf not answering shouldn't break searching: say it wasn't checked.
      req.log.warn({ err: (err as Error).message }, 'Couldn’t check the library');
      return { owned: {}, checked: false };
    }
  });
}
