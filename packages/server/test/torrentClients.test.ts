import { describe, expect, it } from 'vitest';
import { DelugeClient, delugeLabel } from '../src/torrent/deluge.js';
import { TransmissionClient } from '../src/torrent/transmission.js';
import { TorrentClientError } from '../src/torrent/client.js';

const HASH = 'abcdef0123456789abcdef0123456789abcdef01';
const file = Buffer.from('d4:infod4:name1:xee');

describe('Transmission', () => {
  function fake(opts: { password?: string } = {}) {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    let added = false;
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('http://tr:9091/transmission/rpc');
      const headers = init!.headers as Record<string, string>;
      // The session id dance: 409 first, then requests carry the id.
      if (headers['X-Transmission-Session-Id'] !== 'sid-1') {
        return new Response('', { status: 409, headers: { 'X-Transmission-Session-Id': 'sid-1' } });
      }
      if (opts.password && headers.Authorization !== `Basic ${Buffer.from(`u:${opts.password}`).toString('base64')}`) {
        return new Response('', { status: 401 });
      }
      const { method, arguments: args } = JSON.parse(String(init!.body)) as { method: string; arguments: Record<string, unknown> };
      calls.push({ method, args });
      const ok = (a: unknown) => new Response(JSON.stringify({ result: 'success', arguments: a }));
      if (method === 'session-get') return ok({ version: '4.0.6' });
      if (method === 'torrent-add') return (added = true), ok({ 'torrent-added': { hashString: HASH } });
      if (method === 'torrent-set') return ok({});
      if (method === 'torrent-get') {
        if (!added) return ok({ torrents: [] });
        return ok({
          torrents: [
            {
              hashString: HASH,
              name: 'Book',
              percentDone: 1,
              status: 6,
              downloadDir: '/downloads',
              eta: -1,
              error: 2, // a tracker error: not the torrent's fault
              files: [{ name: 'Book/01.mp3' }],
            },
          ],
        });
      }
      return new Response(JSON.stringify({ result: 'method name not recognized' }));
    }) as typeof fetch;
    return { fetchFn, calls };
  }

  it('gets a session id, adds with labels, and reads status and files', async () => {
    const { fetchFn, calls } = fake({ password: 'p' });
    const tr = new TransmissionClient(() => ({ url: 'http://tr:9091', username: 'u', password: 'p' }), fetchFn);
    expect(await tr.describe()).toBe('Transmission 4.0.6, signed in.');
    expect(await tr.status(HASH)).toBeUndefined();
    await tr.add(file, { category: 'Sam', tags: ['audiobook', 'MAM', 'mamid=1', 'lectern'], savePath: '/downloads' });
    expect(calls.find((c) => c.method === 'torrent-add')!.args).toMatchObject({ 'download-dir': '/downloads', metainfo: file.toString('base64') });
    expect(calls.find((c) => c.method === 'torrent-set')!.args).toEqual({ ids: [HASH], labels: ['Sam', 'audiobook', 'MAM', 'mamid=1', 'lectern'] });
    expect(await tr.status(HASH.toUpperCase())).toMatchObject({ progress: 1, finished: true, error: false, savePath: '/downloads', etaSeconds: undefined });
    expect(await tr.fileNames(HASH)).toEqual(['Book/01.mp3']);
  });

  it('says when the password is wrong', async () => {
    const { fetchFn } = fake({ password: 'right' });
    const tr = new TransmissionClient(() => ({ url: 'http://tr:9091', username: 'u', password: 'wrong' }), fetchFn);
    await expect(tr.describe()).rejects.toMatchObject({ kind: 'bad-login' });
  });
});

describe('Deluge', () => {
  function fake() {
    const calls: Array<{ method: string; params: unknown[] }> = [];
    let connected = false;
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('http://deluge:8112/json');
      const { method, params } = JSON.parse(String(init!.body)) as { method: string; params: unknown[] };
      calls.push({ method, params });
      const cookie = (init!.headers as Record<string, string>).Cookie;
      const answer = (result: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify({ result, error: null, id: 1 }), { headers });
      if (method === 'auth.login') {
        return params[0] === 'deluge' ? answer(true, { 'Set-Cookie': '_session_id=s1; Path=/json' }) : answer(false);
      }
      if (cookie !== '_session_id=s1') return new Response(JSON.stringify({ result: null, error: { message: 'Not authenticated', code: 1 } }));
      if (method === 'web.connected') return answer(connected);
      if (method === 'web.get_hosts') return answer([['host-1', '127.0.0.1', 58846, 'localclient']]);
      if (method === 'web.connect') return (connected = true), answer([]);
      if (method === 'daemon.info') return answer('2.1.1');
      if (method === 'core.add_torrent_file') return answer(HASH);
      if (method === 'label.add') return new Response(JSON.stringify({ result: null, error: { message: 'Label already exists', code: 4 } }));
      if (method === 'label.set_torrent') return answer(null);
      if (method === 'core.get_torrent_status') {
        const fields = params[1] as string[];
        if (fields.includes('files')) return answer({ files: [{ path: 'Book/book.epub' }] });
        return answer({ name: 'Book', progress: 100, state: 'Seeding', save_path: '/downloads', eta: 0 });
      }
      return answer(null);
    }) as typeof fetch;
    return { fetchFn, calls };
  }

  it('signs in, connects to the daemon, adds with a label, and reads status and files', async () => {
    const { fetchFn, calls } = fake();
    const deluge = new DelugeClient(() => ({ url: 'http://deluge:8112', password: 'deluge' }), fetchFn);
    expect(await deluge.describe()).toBe('Deluge 2.1.1, signed in.');
    expect(calls.map((c) => c.method).slice(0, 4)).toEqual(['auth.login', 'web.connected', 'web.get_hosts', 'web.connect']);
    await deluge.add(file, { category: 'Sam-Ebook', tags: ['ebook'], savePath: '/downloads' });
    expect(calls.find((c) => c.method === 'core.add_torrent_file')!.params[2]).toEqual({ download_location: '/downloads' });
    expect(calls.find((c) => c.method === 'label.set_torrent')!.params).toEqual([HASH, 'sam-ebook']);
    expect(await deluge.status(HASH)).toMatchObject({ progress: 1, finished: true, error: false, savePath: '/downloads' });
    expect(await deluge.fileNames(HASH)).toEqual(['Book/book.epub']);
  });

  it('says when the password is wrong', async () => {
    const { fetchFn } = fake();
    const deluge = new DelugeClient(() => ({ url: 'http://deluge:8112', password: 'nope' }), fetchFn);
    const err = await deluge.describe().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrentClientError);
    expect(err).toMatchObject({ kind: 'bad-login' });
  });

  it('makes labels Deluge accepts', () => {
    expect(delugeLabel('Sam-Ebook')).toBe('sam-ebook');
    expect(delugeLabel('Anne Marie')).toBe('anne-marie');
  });
});
