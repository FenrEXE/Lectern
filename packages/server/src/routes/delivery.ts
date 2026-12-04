// Your own delivery settings (signed in; each person only sees their own):
// GET  /api/me/delivery             where your notifications go
// PUT  /api/me/delivery             { notifyUrl?: string|null, notifyFormat? }
// POST /api/me/delivery/test-notify  send yourself a test notification
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { checkAddress, NOTIFY_FORMATS, type Notifier, type NotifyFormat } from '../notify/notifier.js';

export interface DeliveryView {
  notifyUrl: string | null;
  notifyFormat: NotifyFormat;
}

const changes = z.object({
  notifyUrl: z.string().trim().max(500).nullable().optional(),
  notifyFormat: z.enum(NOTIFY_FORMATS as [NotifyFormat, ...NotifyFormat[]]).optional(),
});

export function deliveryRoutes(app: FastifyInstance, deps: { db: Db; notifier: Notifier }): void {
  const { db, notifier } = deps;

  const view = (userId: number): DeliveryView => {
    const n = notifier.settingsFor(userId);
    return { notifyUrl: n.url ?? null, notifyFormat: n.format };
  };

  app.get('/api/me/delivery', async (req): Promise<DeliveryView> => view(req.user!.id));

  app.put('/api/me/delivery', async (req, reply): Promise<DeliveryView | void> => {
    const parsed = changes.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Bad request' });
    const id = req.user!.id;
    const { notifyUrl, notifyFormat } = parsed.data;
    const format = notifyFormat ?? notifier.settingsFor(id).format;
    if (notifyUrl) {
      const problem = checkAddress(format, notifyUrl);
      if (problem) return reply.code(400).send({ error: problem });
    }
    if (notifyFormat !== undefined) db.prepare('UPDATE users SET notify_format = ? WHERE id = ?').run(notifyFormat, id);
    if (notifyUrl !== undefined) db.prepare('UPDATE users SET notify_url = ? WHERE id = ?').run(notifyUrl || null, id);
    return view(id);
  });

  app.post('/api/me/delivery/test-notify', async (req, reply) => {
    try {
      await notifier.test(req.user!.id);
      return { ok: true, message: 'Sent. Check your phone.' };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
}
