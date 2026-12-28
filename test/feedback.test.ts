import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Db, openDb } from '../src/db.js';
import { plainMarkdown, purgeFeedback } from '../src/feedback.js';

const JPEG = `/9j/${Buffer.from('capture de test').toString('base64')}`;
const ENV = {
  DATABASE_URL: 'sqlite::memory:',
  LOG_LEVEL: 'silent',
  PUBLIC_URL: 'https://cloud.exemple.fr/',
  FEEDBACK_REPO: 'compte/Retours',
  FEEDBACK_GITHUB_TOKEN: 'jeton-test',
};

// Même base que api.test.ts : PostgreSQL y est vidé pendant ces tests, on ne l'utilise donc pas ici
describe('retours des utilisateurs', () => {
  let app: FastifyInstance;
  let db: Db;
  let issues: { url: string; auth: string; title: string; body: string; labels: string[] }[] = [];
  let status = 201;

  async function start(env: Record<string, string> = {}) {
    issues = [];
    status = 201;
    db = await openDb('sqlite::memory:');
    const github = (async (url: string, init: RequestInit) => {
      if (status === 201) issues.push({ url, auth: (init.headers as Record<string, string>).authorization, ...JSON.parse(String(init.body)) });
      return new Response('{}', { status });
    }) as unknown as typeof fetch;
    app = buildApp(loadConfig({ ...ENV, ...env }), db, { fetch: github });
    await app.ready();
  }
  afterEach(async () => {
    await app?.close();
    await db?.close();
  });

  const send = (over: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/v1/feedback', payload: { id: 'retour-numero-000001', kind: 'bug', message: 'Le scan se ferme', context: 'PharmAI 1.0.5 · Android 16', ...over } });
  const rows = async () => (await db.query<{ message: string; email: string | null; context: string; delivered_at: string | null }>('SELECT * FROM feedback')).rows;
  const until = async (ok: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 100 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
    expect(await ok()).toBe(true);
  };

  it('désactivé sans dépôt ni jeton (serveur personnel)', async () => {
    await start({ FEEDBACK_GITHUB_TOKEN: '' });
    expect((await app.inject({ method: 'GET', url: '/health' })).json().feedback).toBe(false);
    expect((await send()).statusCode).toBe(404);
    expect(await rows()).toEqual([]);
  });

  it('crée un ticket, puis oublie le texte et l’e-mail', async () => {
    await start();
    expect((await app.inject({ method: 'GET', url: '/health' })).json().feedback).toBe(true);
    expect((await send({ email: 'lea@exemple.fr' })).statusCode).toBe(204);
    await until(async () => !!(await rows())[0]?.delivered_at);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ url: 'https://api.github.com/repos/compte/Retours/issues', auth: 'Bearer jeton-test', title: '[Problème] Le scan se ferme', labels: ['problème'] });
    expect(issues[0].body).toContain('exemple.fr');
    expect((await rows())[0]).toMatchObject({ message: '', email: null, context: '' });
    // Le téléphone renvoie le même retour (réponse perdue) : pas de second ticket
    expect((await send()).statusCode).toBe(204);
    await new Promise((r) => setTimeout(r, 30));
    expect(issues).toHaveLength(1);
  });

  it('garde les captures derrière un lien secret, puis les efface', async () => {
    await start();
    await send({ images: [JPEG, JPEG] });
    await until(() => issues.length === 1);
    const links = [...issues[0].body.matchAll(/\]\(https:\/\/cloud\.exemple\.fr(\/v1\/feedback\/images\/[\w-]+)\)/g)].map((m) => m[1]);
    expect(links).toHaveLength(2);
    expect(issues[0].body).not.toContain('![');
    const res = await app.inject({ method: 'GET', url: links[0] });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.rawPayload).toEqual(Buffer.from(JPEG, 'base64'));
    expect((await app.inject({ method: 'GET', url: `/v1/feedback/images/${'a'.repeat(43)}` })).statusCode).toBe(404);
    expect(await purgeFeedback(db, 90, new Date(Date.now() + 89 * 864e5))).toBe(0);
    expect(await purgeFeedback(db, 90, new Date(Date.now() + 91 * 864e5))).toBe(1);
    expect((await app.inject({ method: 'GET', url: links[0] })).statusCode).toBe(404);
  });

  it('GitHub indisponible : rien n’est perdu, le ticket part au passage suivant', async () => {
    await start();
    status = 401;
    expect((await send({ images: [JPEG] })).statusCode).toBe(204);
    await new Promise((r) => setTimeout(r, 30));
    expect((await rows())[0]).toMatchObject({ message: 'Le scan se ferme', delivered_at: null });
    status = 201;
    await send({ id: 'retour-numero-000002', kind: 'idea', message: 'Une idée' });
    await until(() => issues.length === 2);
    expect(issues.map((i) => i.labels[0])).toEqual(['problème', 'idée']);
  });

  it('refuse un message vide, un faux e-mail, autre chose qu’un JPEG ou trop d’images', async () => {
    await start({ PUBLIC_RATE_LIMIT: '1000' });
    for (const over of [{ message: '  ' }, { email: 'pas-un-email' }, { images: [Buffer.from('<svg/>').toString('base64')] }, { kind: 'autre' }]) {
      expect((await send(over)).statusCode).toBe(400);
    }
    expect((await send({ images: [JPEG, JPEG, JPEG, JPEG] })).statusCode).toBe(400);
  });

  it('limite les envois par adresse et par jour', async () => {
    await start({ FEEDBACK_DAILY_LIMIT: '2' });
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await send({ id: `retour-numero-00001${i}` })).statusCode);
    expect(codes).toEqual([204, 204, 429, 429, 429, 429, 429]);
  });

});

describe('texte d’un utilisateur dans un ticket', () => {
  it('neutralise la mise en forme, les mentions et les renvois', () => {
    expect(plainMarkdown('@tonio voir #12 <img src=x> ![a](b)')).toBe('@\u200btonio voir \\#\u200b12 &lt;img src=x\\> \\!\\[a\\]\\(b\\)');
  });
});
