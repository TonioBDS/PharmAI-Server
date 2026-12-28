import type { FastifyInstance } from 'fastify';
import { hash, rateLimiter } from '../auth.js';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { deliverFeedback, FEEDBACK_KINDS, feedbackEnabled, FeedbackInput, feedbackToday, purgeFeedback, saveFeedback } from '../feedback.js';

export const MAX_IMAGES = 3;
/** 1,5 Mo par capture : trois captures tiennent sous la limite du proxy (8 Mo par requête). */
const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const MAX_IMAGE_B64 = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;

/**
 * Retours envoyés depuis l'app. Deuxième exception au principe « rien en clair » : l'utilisateur
 * écrit et envoie lui-même ce message à LET US GEEK ; il n'est lié à aucun foyer ni appareil.
 * Désactivé par défaut (FEEDBACK_REPO et FEEDBACK_GITHUB_TOKEN, sur le serveur central seulement).
 */
export async function feedbackRoutes(app: FastifyInstance, opts: { db: Db; config: Config; fetch?: typeof fetch }) {
  const { db, config } = opts;
  const fetcher = opts.fetch ?? fetch;
  const enabled = feedbackEnabled(config);

  // Un seul envoi vers GitHub à la fois : deux passages simultanés créeraient deux fois le même ticket
  let running: Promise<void> | null = null;
  let again = false;
  const deliver = () => {
    again = true;
    running ??= (async () => {
      try {
        while (again) {
          again = false;
          const { failed } = await deliverFeedback(db, config, fetcher);
          if (failed !== null) app.log.warn({ status: failed }, 'retours : ticket GitHub refusé, nouvel essai plus tard');
        }
      } catch (err) {
        app.log.error(err, 'retours : envoi');
      } finally {
        running = null;
      }
    })();
    return running;
  };

  if (enabled) {
    const tick = async () => {
      try {
        await purgeFeedback(db, config.feedbackRetentionDays);
      } catch (err) {
        app.log.error(err, 'retours : effacement');
      }
      await deliver();
    };
    let timer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      void tick();
      timer = setInterval(tick, 15 * 60 * 1000);
      timer.unref();
    });
    app.addHook('onClose', async () => {
      clearInterval(timer);
      await running;
    });
  }

  app.post(
    '/v1/feedback',
    {
      bodyLimit: MAX_IMAGES * MAX_IMAGE_B64 + 32 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['id', 'kind', 'message', 'context'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,64}$' },
            kind: { type: 'string', enum: [...FEEDBACK_KINDS] },
            message: { type: 'string', minLength: 1, maxLength: 4000, pattern: '\\S' },
            email: { type: ['string', 'null'], maxLength: 200, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' },
            context: { type: 'string', maxLength: 200 },
            images: { type: 'array', maxItems: MAX_IMAGES, items: { type: 'string', minLength: 8, maxLength: MAX_IMAGE_B64, pattern: '^/9j/[A-Za-z0-9+/]+={0,2}$' } },
          },
        },
      },
      preHandler: rateLimiter(Math.min(config.publicRateLimit, 5)),
    },
    async (request, reply) => {
      if (!enabled) return reply.code(404).send({ error: 'feedback_disabled' });
      const { images = [], email, ...rest } = request.body as Omit<FeedbackInput, 'email'> & { email?: string | null; images?: string[] };
      if ((await feedbackToday(db)) >= config.feedbackDailyLimit) return reply.code(429).send({ error: 'daily_limit' });
      await saveFeedback(db, { ...rest, email: email ?? null }, images);
      // Le téléphone n'attend pas GitHub : le retour est déjà en sûreté ici
      void deliver();
      return reply.code(204).send();
    },
  );

  // La clé secrète est dans l'adresse : cette route n'écrit pas les siennes dans le journal
  app.get(
    '/v1/feedback/images/:key',
    { logLevel: 'error', schema: { params: { type: 'object', required: ['key'], properties: { key: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } } } }, preHandler: rateLimiter(60) },
    async (request, reply) => {
      const { key } = request.params as { key: string };
      const { rows } = await db.query<{ data: string }>('SELECT data FROM feedback_images WHERE key_hash = $1', [hash(key)]);
      if (!rows[0]) return reply.code(404).send({ error: 'not_found' });
      return reply
        .headers({ 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' })
        .send(Buffer.from(rows[0].data, 'base64'));
    },
  );
}
