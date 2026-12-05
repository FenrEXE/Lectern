// Mousetraps (signed in; each person sees their own, admins can see everyone's):
// GET    /api/mousetraps                 your traps (?all=1: everyone's, admins only)
// POST   /api/mousetraps {kind, book, mode}
// PATCH  /api/mousetraps/:id {mode?, paused?}
// DELETE /api/mousetraps/:id
// POST   /api/mousetraps/:id/check       check MAM now (at most every 30 minutes)
// POST   /api/mousetraps/:id/add {force?} add a found book to your library (force: past the account check)
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Mousetrap, MousetrapsResponse } from '@lectern/shared';
import { MousetrapError, type MousetrapService } from '../mousetrap/service.js';

const series = z.object({ name: z.string().min(1).max(300), number: z.string().max(20).optional() });
const book = z.object({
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
  coverUrl: z.string().max(2000).optional(),
  language: z.string().max(40).optional(),
});
const createBody = z.object({ kind: z.enum(['audiobook', 'ebook']), book, mode: z.enum(['notify', 'auto']).default('notify') });
const changeBody = z.object({ mode: z.enum(['notify', 'auto']).optional(), paused: z.boolean().optional() });
const idParams = z.object({ id: z.coerce.number().int().positive() });

const fail = (reply: FastifyReply, err: unknown) => {
  if (err instanceof MousetrapError) return reply.code(err.statusCode).send({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  throw err;
};

export function mousetrapRoutes(app: FastifyInstance, traps: MousetrapService): void {
  app.get<{ Querystring: { all?: string } }>('/api/mousetraps', async (req): Promise<MousetrapsResponse> => {
    const everyone = req.query.all === '1' && req.user!.role === 'admin';
    return traps.list(everyone ? undefined : req.user!.id);
  });

  app.post('/api/mousetraps', async (req, reply): Promise<Mousetrap | void> => {
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Bad request' });
    try {
      return traps.create(req.user!.id, parsed.data);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch('/api/mousetraps/:id', async (req, reply): Promise<Mousetrap | void> => {
    const params = idParams.safeParse(req.params);
    const body = changeBody.safeParse(req.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Bad request' });
    try {
      return traps.update(params.data.id, req.user!.id, req.user!.role === 'admin', body.data);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/mousetraps/:id', async (req, reply) => {
    const params = idParams.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'Bad request' });
    try {
      traps.remove(params.data.id, req.user!.id, req.user!.role === 'admin');
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/mousetraps/:id/check', async (req, reply): Promise<Mousetrap | void> => {
    const params = idParams.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'Bad request' });
    try {
      return await traps.checkNow(params.data.id, req.user!.id, req.user!.role === 'admin');
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/mousetraps/:id/add', async (req, reply): Promise<Mousetrap | void> => {
    const params = idParams.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'Bad request' });
    try {
      const force = (req.body as { force?: unknown } | undefined)?.force === true;
      return await traps.addFound(params.data.id, req.user!.id, req.user!.role === 'admin', force);
    } catch (err) {
      return fail(reply, err);
    }
  });
}
