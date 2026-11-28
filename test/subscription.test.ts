import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { purgeInactive } from '../src/cleanup.js';
import { run } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { Db, openDb } from '../src/db.js';
import { purgeExpired, setPaidUntil, subscriptionOf } from '../src/subscription.js';

const DAY = 24 * 3600 * 1000;
const daysFromNow = (n: number) => new Date(Date.now() + n * DAY);

describe('état d’un abonnement', () => {
  const now = new Date('2027-03-01T12:00:00Z');
  it('en cours, en grâce, expiré, hors abonnement', () => {
    expect(subscriptionOf(null, 30, now)).toEqual({ status: 'none', paidUntil: null, deleteAfter: null });
    expect(subscriptionOf('2027-03-31T23:59:59.000Z', 30, now)).toMatchObject({ status: 'active', deleteAfter: '2027-04-30T23:59:59.000Z' });
    expect(subscriptionOf(new Date('2027-02-15T00:00:00Z'), 30, now).status).toBe('grace');
    expect(subscriptionOf('2027-01-01T00:00:00Z', 30, now).status).toBe('expired');
    expect(subscriptionOf('2027-02-28T00:00:00Z', 0, now).status).toBe('expired');
  });
});

describe('service sur abonnement', () => {
  let db: Db;
  const env = { DATABASE_URL: 'sqlite::memory:', LOG_LEVEL: 'silent', SUBSCRIPTIONS: 'true', BRAVE_SEARCH_KEY: 'cle-test' };
  const fakeFetch = (async () => new Response(JSON.stringify({ results: [] }), { status: 200 })) as unknown as typeof fetch;

  afterEach(async () => {
    await db?.close();
  });

  async function setup() {
    db = await openDb('sqlite::memory:');
    const app = buildApp(loadConfig(env), db, { fetch: fakeFetch });
    await app.ready();
    const created = await app.inject({ method: 'POST', url: '/v1/households', payload: { deviceName: 'Test' } });
    return { app, ...(created.json() as { householdId: string; deviceToken: string }) };
  }

  it('affiche l’abonnement et réserve la recherche d’images aux abonnés', async () => {
    const { app, householdId, deviceToken } = await setup();
    const headers = { authorization: `Bearer ${deviceToken}` };
    expect((await app.inject({ url: '/health' })).json()).toMatchObject({ subscriptions: true, imageSearch: 'devices' });

    const sub = await app.inject({ url: `/v1/households/${householdId}/subscription`, headers });
    expect(sub.json()).toEqual({ enabled: true, status: 'none', paidUntil: null, deleteAfter: null });
    const search = () => app.inject({ method: 'POST', url: '/v1/images/search', headers, payload: { q: 'doliprane' } });
    expect((await search()).statusCode).toBe(402);

    await setPaidUntil(db, householdId, daysFromNow(10));
    expect((await app.inject({ url: `/v1/households/${householdId}/subscription`, headers })).json()).toMatchObject({ enabled: true, status: 'active' });
    expect((await search()).statusCode).toBe(200);

    // Période de grâce : le partage marche encore, la recherche d'images non
    await setPaidUntil(db, householdId, daysFromNow(-1));
    expect((await app.inject({ url: `/v1/households/${householdId}/subscription`, headers })).json()).toMatchObject({ status: 'grace' });
    expect((await search()).statusCode).toBe(402);
    expect((await app.inject({ url: `/v1/households/${householdId}/devices`, headers })).statusCode).toBe(200);
    await app.close();
  });

  it('serveur personnel : abonnement absent, recherche ouverte aux appareils', async () => {
    db = await openDb('sqlite::memory:');
    const app = buildApp(loadConfig({ ...env, SUBSCRIPTIONS: 'false' }), db, { fetch: fakeFetch });
    const { householdId, deviceToken } = (await app.inject({ method: 'POST', url: '/v1/households', payload: { deviceName: 'Test' } })).json();
    const headers = { authorization: `Bearer ${deviceToken}` };
    expect((await app.inject({ url: `/v1/households/${householdId}/subscription`, headers })).json()).toMatchObject({ enabled: false, status: 'none' });
    expect((await app.inject({ method: 'POST', url: '/v1/images/search', headers, payload: { q: 'doliprane' } })).statusCode).toBe(200);
    await app.close();
  });

  it('n’efface jamais un abonné pour inactivité, efface après la grâce', async () => {
    const { app, householdId } = await setup();
    const other = (await app.inject({ method: 'POST', url: '/v1/households', payload: { deviceName: 'Autre' } })).json() as { householdId: string };
    const longAgo = daysFromNow(-400).toISOString();
    await db.query('UPDATE households SET created_at = $1', [longAgo]);
    await db.query('UPDATE devices SET created_at = $1, last_seen_at = $1', [longAgo]);

    // Abonné inactif depuis 400 jours : gardé ; l'autre (hors abonnement) : effacé
    await setPaidUntil(db, householdId, daysFromNow(5));
    expect(await purgeInactive(db, 365)).toBe(1);
    const ids = async () => (await db.query<{ id: string }>('SELECT id FROM households')).rows.map((r) => r.id);
    expect(await ids()).toEqual([householdId]);
    expect(other.householdId).not.toBe(householdId);

    // Fin d'abonnement : gardé pendant la grâce, effacé ensuite
    await setPaidUntil(db, householdId, daysFromNow(-20));
    expect(await purgeExpired(db, 30)).toBe(0);
    await setPaidUntil(db, householdId, daysFromNow(-31));
    expect(await purgeExpired(db, 30)).toBe(1);
    expect(await ids()).toEqual([]);
    await app.close();
  });
});

describe('ligne de commande', () => {
  it('liste les foyers et fixe un abonnement', async () => {
    const file = `/tmp/pharmai-cli-${process.pid}-${Date.now()}.db`;
    const env = { DATABASE_URL: `sqlite:${file}`, LOG_LEVEL: 'silent', SUBSCRIPTIONS: 'true' };
    const db = await openDb(env.DATABASE_URL);
    const app = buildApp(loadConfig(env), db);
    const { householdId } = (await app.inject({ method: 'POST', url: '/v1/households', payload: { deviceName: 'Téléphone de Tonio' } })).json();
    await app.close();
    await db.close();

    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    expect(await run(['abonner', householdId, '2099-12-31'], env, out)).toBe(0);
    expect(await run(['foyers'], env, out)).toBe(0);
    expect(lines.at(-1)).toContain(householdId);
    expect(lines.at(-1)).toContain("active jusqu'au 2099-12-31");
    expect(lines.at(-1)).toContain('Téléphone de Tonio');
    expect(await run(['sans-abonnement', householdId], env, out)).toBe(0);
    expect(await run(['abonner', householdId, '31/12/2099'], env, out)).toBe(2);
    expect(await run(['abonner', '00000000-0000-0000-0000-000000000000', '2099-12-31'], env, out)).toBe(1);
    expect(await run([], env, out)).toBe(2);
  });
});
