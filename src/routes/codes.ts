import type { FastifyInstance } from 'fastify';
import { hash, rateLimiter } from '../auth.js';
import type { Config } from '../config.js';
import type { Db } from '../db.js';

/**
 * Codes de boîte de l'homéopathie unitaire (34001… à 34005…), absents de la base officielle
 * des médicaments : les téléphones qui ont reconnu un tube (étiquette lue, souche choisie)
 * partagent, avec l'accord de l'utilisateur, le couple « code → fiche officielle (CIS) et dilution ».
 * PharmAI-Data récupère chaque semaine les couples confirmés et les ajoute au catalogue signé.
 *
 * Exception assumée au principe « rien en clair » : ces données décrivent un produit du commerce,
 * pas une armoire. Elles ne sont liées à aucun foyer ni appareil, sans compte ni adresse IP :
 * seul le haché d'un identifiant tiré au hasard par l'app pour cet usage permet de compter des
 * téléphones différents (une réponse par téléphone et par code, la dernière remplace la précédente).
 *
 * Désactivé par défaut (CODE_CONTRIBUTIONS=true sur le serveur central seulement).
 */
export async function codeRoutes(app: FastifyInstance, opts: { db: Db; config: Config }) {
  const { db, config } = opts;
  const limit = rateLimiter(config.publicRateLimit);

  app.post(
    '/v1/codes/contribute',
    {
      schema: {
        body: {
          type: 'object',
          required: ['code', 'cis', 'contributor'],
          additionalProperties: false,
          properties: {
            code: { type: 'string', pattern: '^3400[1-5]\\d{8}$' },
            cis: { type: 'string', pattern: '^\\d{8}$' },
            dilution: { type: ['string', 'null'], pattern: '^(?:\\d{1,4} (?:CH|DH|K|MK)|LM\\d{1,2})$' },
            contributor: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,64}$' },
          },
        },
      },
      preHandler: limit,
    },
    async (request, reply) => {
      if (!config.codeContributions) return reply.code(404).send({ error: 'code_contributions_disabled' });
      const { code, cis, dilution, contributor } = request.body as { code: string; cis: string; dilution?: string | null; contributor: string };
      await db.query(
        `INSERT INTO code_contributions (code, contributor_hash, cis, dilution, created_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (code, contributor_hash) DO UPDATE SET cis = excluded.cis, dilution = excluded.dilution, created_at = excluded.created_at`,
        [code, hash(contributor), cis, dilution ?? null, new Date().toISOString()],
      );
      return reply.code(204).send();
    },
  );

  /**
   * Couples confirmés : au moins CODE_MIN_VOTES téléphones différents donnent la même réponse,
   * et elle est majoritaire pour ce code. Lecture publique (aucune donnée personnelle).
   */
  app.get('/v1/codes/confirmed', async (_request, reply) => {
    if (!config.codeContributions) return reply.code(404).send({ error: 'code_contributions_disabled' });
    const { rows } = await db.query<{ code: string; cis: string; dilution: string; votes: number | string }>(
      `WITH v AS (
         SELECT code, cis, COALESCE(dilution, '') AS dilution, COUNT(*) AS votes FROM code_contributions GROUP BY code, cis, COALESCE(dilution, '')
       ), t AS (
         SELECT code, COUNT(*) AS total FROM code_contributions GROUP BY code
       )
       SELECT v.code, v.cis, v.dilution, v.votes FROM v JOIN t ON t.code = v.code
        WHERE v.votes >= $1 AND v.votes * 2 > t.total
        ORDER BY v.code`,
      [config.codeMinVotes],
    );
    return { codes: rows.map((r) => ({ code: r.code, cis: r.cis, dilution: r.dilution || null, votes: Number(r.votes) })) };
  });
}
