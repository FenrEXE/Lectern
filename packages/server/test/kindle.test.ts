import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Profile } from '@lectern/shared';
import { checkKindleAddress, pickFile } from '../src/kindle/sender.js';
import { testApp, tmpDir } from './helpers.js';

describe('Send to Kindle', () => {
  it('only takes Kindle addresses', () => {
    expect(checkKindleAddress('me_123@kindle.com')).toBeUndefined();
    expect(checkKindleAddress('Me@Free.Kindle.com')).toBeUndefined();
    expect(checkKindleAddress('me@gmail.com')).toMatch(/@kindle\.com/);
    expect(checkKindleAddress('nope')).toMatch(/email address/);
  });

  it('picks EPUB over PDF, looks one folder down, and explains MOBI-only books', async () => {
    const dir = tmpDir('book');
    fs.mkdirSync(path.join(dir, 'inner'));
    fs.writeFileSync(path.join(dir, 'book.pdf'), 'pdf');
    fs.writeFileSync(path.join(dir, 'inner', 'book.epub'), 'epub');
    expect(path.basename((await pickFile(dir)).file)).toBe('book.epub');

    const mobi = tmpDir('mobi');
    fs.writeFileSync(path.join(mobi, 'book.azw3'), 'x');
    await expect(pickFile(mobi)).rejects.toThrow(/no EPUB/);
  });

  it('emails a finished ebook to its owner, by hand or automatically', async () => {
    const library = tmpDir('ebooks');
    fs.mkdirSync(path.join(library, 'Frank Herbert', 'Dune'), { recursive: true });
    fs.writeFileSync(path.join(library, 'Frank Herbert', 'Dune', 'Dune.epub'), 'epub');
    const sent: Array<{ to: unknown; subject: unknown; attachments: unknown }> = [];
    const { app, db, asAdmin } = await testApp(
      { SMTP_HOST: 'smtp.example', SMTP_USER: 'lectern@example.com', SMTP_PASS: 'pw' },
      { mailer: () => async (m) => void sent.push({ to: m.to, subject: m.subject, attachments: m.attachments }) },
    );
    const me = (await asAdmin({ url: '/api/auth/me' })).json().me as Profile;
    db.prepare('UPDATE users SET ebook_dir = ? WHERE id = ?').run(library, me.id);
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO requests (kind, status, book_json, torrent_id, torrent_title, library_path, user_id, created_at, updated_at)
         VALUES ('ebook', 'done', ?, '5', 'Dune', ?, ?, '', '')`,
      )
      .run(JSON.stringify({ title: 'Dune', authors: ['Frank Herbert'] }), 'Frank Herbert/Dune', me.id);
    const id = Number(lastInsertRowid);

    const noAddress = await asAdmin({ method: 'POST', url: `/api/requests/${id}/kindle` });
    expect(noAddress.json().error).toMatch(/Kindle’s email address/);

    const bad = await asAdmin({ method: 'PUT', url: '/api/me/delivery', payload: { kindleEmail: 'me@gmail.com' } });
    expect(bad.statusCode).toBe(400);
    const saved = await asAdmin({ method: 'PUT', url: '/api/me/delivery', payload: { kindleEmail: 'Me@Kindle.com', kindleAuto: true } });
    expect(saved.json()).toMatchObject({ kindleEmail: 'me@kindle.com', kindleAuto: true, kindleReady: true });

    const ok = await asAdmin({ method: 'POST', url: `/api/requests/${id}/kindle` });
    expect(ok.json()).toMatchObject({ ok: true, message: expect.stringMatching(/Dune\.epub/) });
    expect(sent[0]).toMatchObject({ to: 'me@kindle.com', subject: 'Dune', attachments: [{ filename: 'Dune.epub' }] });
    const list = (await asAdmin({ url: '/api/requests' })).json();
    expect(list[0].kindleSentAt).toEqual(expect.any(String));
    await app.close();
  });

  it('the admin email test needs a server and a from address', async () => {
    const { app, asAdmin } = await testApp();
    const res = await asAdmin({ method: 'POST', url: '/api/admin/test/smtp' });
    expect(res.json()).toEqual({ ok: false, message: 'Set the email server first.' });
    await app.close();
  });
});
