import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Db, openDb } from '../src/db.js';

const targets: [string, string][] = [['SQLite', 'sqlite::memory:']];
if (process.env.TEST_DATABASE_URL) targets.push(['PostgreSQL', process.env.TEST_DATABASE_URL]);

describe.each(targets)('codes d’homéopathie partagés (%s)', (_name, url) => {
  let app: FastifyInstance;
  let off: FastifyInstance;
  let db: Db;
  const env = { DATABASE_URL: url, LOG_LEVEL: 'silent', PUBLIC_RATE_LIMIT: '100000' };

  beforeAll(async () => {
    db = await openDb(url);
    if (url.startsWith('postgres')) await db.query('DELETE FROM code_contributions');
    app = buildApp(loadConfig({ ...env, CODE_CONTRIBUTIONS: 'true' }), db);
    off = buildApp(loadConfig(env), db);
    await app.ready();
    await off.ready();
  });

  afterAll(async () => {
    await app?.close();
    await off?.close();
    await db?.close();
  });

  const give = (code: string, cis: string, dilution: string | null, contributor: string) =>
    app.inject({ method: 'POST', url: '/v1/codes/contribute', payload: { code, cis, dilution, contributor } });
  const confirmed = async () => (await app.inject({ method: 'GET', url: '/v1/codes/confirmed' })).json().codes;

  it('désactivé par défaut (serveur personnel)', async () => {
    expect((await off.inject({ method: 'GET', url: '/health' })).json().codes).toBe(false);
    const res = await off.inject({ method: 'POST', url: '/v1/codes/contribute', payload: { code: '3400300752451', cis: '67123693', dilution: '9 CH', contributor: 'a'.repeat(22) } });
    expect(res.statusCode).toBe(404);
    expect((await off.inject({ method: 'GET', url: '/v1/codes/confirmed' })).statusCode).toBe(404);
  });

  it('refuse ce qui n’est pas un code d’homéopathie ou une dilution valide', async () => {
    expect((await give('3400930339206', '67123693', null, 'b'.repeat(22))).statusCode).toBe(400);
    expect((await give('3400300752451', '6712369', null, 'b'.repeat(22))).statusCode).toBe(400);
    expect((await give('3400300752451', '67123693', '9ch', 'b'.repeat(22))).statusCode).toBe(400);
    expect((await give('3400300752451', '67123693', null, 'court')).statusCode).toBe(400);
  });

  it('confirme un code quand deux téléphones différents donnent la même réponse', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).json().codes).toBe(true);
    expect((await give('3400300752451', '67123693', '9 CH', 'telephone-un-0000000001')).statusCode).toBe(204);
    // Le même téléphone qui répète ne compte qu'une fois
    await give('3400300752451', '67123693', '9 CH', 'telephone-un-0000000001');
    expect(await confirmed()).toEqual([]);
    await give('3400300752451', '67123693', '9 CH', 'telephone-deux-00000002');
    expect(await confirmed()).toEqual([{ code: '3400300752451', cis: '67123693', dilution: '9 CH', votes: 2 }]);
  });

  it('une réponse minoritaire ou un désaccord ne passe pas', async () => {
    await give('3400300758163', '67123693', '9 CH', 'telephone-un-0000000001');
    await give('3400300758163', '67123693', '9 CH', 'telephone-deux-00000002');
    await give('3400300758163', '69999999', null, 'telephone-trois-0000003');
    await give('3400300758163', '69999999', null, 'telephone-quatre-000004');
    expect((await confirmed()).map((c: { code: string }) => c.code)).toEqual(['3400300752451']);
    // Un téléphone corrige sa réponse : la dernière remplace la précédente
    await give('3400300758163', '67123693', '9 CH', 'telephone-quatre-000004');
    expect((await confirmed()).find((c: { code: string }) => c.code === '3400300758163')).toEqual({ code: '3400300758163', cis: '67123693', dilution: '9 CH', votes: 3 });
  });
});
