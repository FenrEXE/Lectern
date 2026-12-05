import { describe, expect, it } from 'vitest';
import type { Mousetrap } from '@lectern/shared';
import { CHECK_EVERY_MS } from '../src/mousetrap/service.js';
import { buildRequest, checkAddress } from '../src/notify/notifier.js';
import { json } from './fixtures.js';
import { testApp } from './helpers.js';

const note = { event: 'download-done' as const, title: 'Le Petit Prince’s ready', message: 'Filed.' };

describe('notification requests', () => {
  it('ntfy: posts JSON to the server with the topic inside, so accents and quotes survive', () => {
    const r = buildRequest('ntfy', 'https://ntfy.example/my-topic', note);
    expect(r.url).toBe('https://ntfy.example/');
    expect(JSON.parse(r.body)).toEqual({ topic: 'my-topic', title: note.title, message: 'Filed.', tags: ['books'] });
  });

  it('Discord and plain JSON', () => {
    expect(JSON.parse(buildRequest('discord', 'https://discord.example/api/webhooks/1/x', note).body)).toEqual({
      content: `**${note.title}**\nFiled.`,
    });
    expect(JSON.parse(buildRequest('json', 'https://gotify.example/message?token=t', note).body)).toEqual({
      title: note.title,
      message: 'Filed.',
      event: 'download-done',
    });
  });

  it('checks addresses', () => {
    expect(checkAddress('ntfy', 'https://ntfy.sh/topic')).toBeUndefined();
    expect(checkAddress('ntfy', 'https://ntfy.sh/')).toMatch(/topic/);
    expect(checkAddress('json', 'ftp://x/y')).toMatch(/https/);
    expect(checkAddress('json', 'https://user:pw@x/y')).toMatch(/username/);
  });
});

describe('notifications', () => {
  it('each profile sets its own address, and a mousetrap that finds a book tells its owner', async () => {
    let now = Date.UTC(2026, 11, 2, 12);
    const sent: Array<{ url: string; body: unknown }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('myanonamouse')) {
        return json({
          data: [{ id: '1001', title: 'The Final Empire', author_info: '{"1":"Brandon Sanderson"}', filetype: 'm4b', size: '100', seeders: '4', lang_code: 'ENG' }],
        });
      }
      if (url.startsWith('https://ntfy.example/')) {
        sent.push({ url, body: JSON.parse(String(init?.body)) });
        return new Response('{}');
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const { app, asAdmin } = await testApp(
      { MAM_ID: 'cookie' },
      { fetch: fetchFn, mam: { sleep: async () => {}, interfaceNames: () => [], now: () => now }, mousetraps: { now: () => now, random: () => 0.5 } },
    );

    const bad = await asAdmin({ method: 'PUT', url: '/api/me/delivery', payload: { notifyUrl: 'https://ntfy.example/' } });
    expect(bad.statusCode).toBe(400);
    const saved = await asAdmin({ method: 'PUT', url: '/api/me/delivery', payload: { notifyUrl: 'https://ntfy.example/lectern-x', notifyFormat: 'ntfy' } });
    expect(saved.json()).toMatchObject({ notifyUrl: 'https://ntfy.example/lectern-x', notifyFormat: 'ntfy' });

    const test = await asAdmin({ method: 'POST', url: '/api/me/delivery/test-notify' });
    expect(test.statusCode).toBe(200);
    expect(sent[0]).toMatchObject({ url: 'https://ntfy.example/', body: { topic: 'lectern-x', title: 'Lectern' } });

    await asAdmin({
      method: 'POST',
      url: '/api/mousetraps',
      payload: { kind: 'audiobook', book: { title: 'The Final Empire', authors: ['Brandon Sanderson'] } },
    });
    now += CHECK_EVERY_MS + 60_000;
    await app.mousetraps.tick();
    await new Promise((r) => setTimeout(r, 10)); // notifications are sent in the background
    expect(sent[1]).toMatchObject({ body: { topic: 'lectern-x', title: 'The Final Empire is on MAM', tags: ['mouse'] } });
    const list = (await asAdmin({ url: '/api/mousetraps' })).json<{ traps: Mousetrap[] }>();
    expect(list.traps[0]!.status).toBe('found');
    await app.close();
  });
});
