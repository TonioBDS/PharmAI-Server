import Fastify, { FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { blobRoutes } from './routes/blobs.js';
import { changeRoutes } from './routes/changes.js';
import { householdRoutes } from './routes/households.js';
import { codeRoutes } from './routes/codes.js';
import { feedbackEnabled } from './feedback.js';
import { feedbackRoutes } from './routes/feedback.js';
import { imageRoutes } from './routes/images.js';
import { purgeInactive } from './cleanup.js';
import { purgeExpired } from './subscription.js';

export const VERSION = '0.8.0';

/** `fetch` : remplacé dans les tests (appels à Brave Search et à GitHub). */
export function buildApp(config: Config, db: Db, deps: { fetch?: typeof fetch } = {}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      // Jamais de jeton ni de contenu dans les journaux.
      redact: ['req.headers.authorization'],
    },
    trustProxy: true,
  });

  app.get('/health', async () => {
    await db.query('SELECT 1 AS ok');
    return {
      status: 'ok',
      version: VERSION,
      registration: config.allowRegistration,
      imageSearch: config.braveSearchKey ? (config.imageSearchPublic ? 'public' : 'devices') : false,
      // Nom d'un produit par son code-barres (même clé et mêmes accès que la recherche d'images)
      productLookup: !!config.braveSearchKey,
      subscriptions: config.subscriptions,
      // Reçoit les codes d'homéopathie reconnus par les téléphones (serveur central)
      codes: config.codeContributions,
      // Reçoit les retours écrits dans l'app (serveur central)
      feedback: feedbackEnabled(config),
    };
  });

  app.register(householdRoutes, { db, config });
  app.register(changeRoutes, { db, config });
  app.register(blobRoutes, { db, config });
  app.register(codeRoutes, { db, config });
  app.register(feedbackRoutes, { db, config, fetch: deps.fetch });
  app.register(imageRoutes, { db, config, fetch: deps.fetch });

  // Nettoyage une fois par jour : partages abandonnés (désactivé par défaut) et abonnements
  // terminés depuis plus que le délai de grâce (service sur abonnement seulement)
  if (config.inactiveDays > 0 || config.subscriptions) {
    const run = async () => {
      try {
        const inactive = await purgeInactive(db, config.inactiveDays);
        if (inactive) app.log.info({ households: inactive }, 'foyers inactifs effacés');
        if (config.subscriptions) {
          const expired = await purgeExpired(db, config.subscriptionGraceDays);
          if (expired) app.log.info({ households: expired }, 'foyers sans abonnement depuis le délai de grâce effacés');
        }
      } catch (err) {
        app.log.error(err, 'nettoyage des foyers');
      }
    };
    let timer: NodeJS.Timeout | undefined;
    app.addHook('onReady', async () => {
      void run();
      timer = setInterval(run, 24 * 3600 * 1000);
      timer.unref();
    });
    app.addHook('onClose', async () => clearInterval(timer));
  }

  return app;
}
