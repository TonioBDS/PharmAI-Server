import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { rateLimiter, requireDevice } from '../auth.js';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { hasActiveSubscription } from '../subscription.js';

/** Image proposée à l'app : vignette (affichée dans la grille) et image d'origine (récupérée au choix). */
export interface ImageResult {
  thumbnail: string;
  url: string;
  width?: number;
  height?: number;
  /** Site d'où vient l'image (affiché sous la vignette). */
  source?: string;
}

type Fetch = typeof fetch;

const BRAVE_URL = 'https://api.search.brave.com/res/v1/images/search';
const BRAVE_WEB_URL = 'https://api.search.brave.com/res/v1/web/search';
const CACHE_MS = 24 * 3600 * 1000;
const CACHE_MAX = 500;
/** Langues de l'app → codes de Brave (le portugais y est régional). */
const BRAVE_LANG: Record<string, string> = { pt: 'pt-pt' };

const httpsUrl = (v: unknown): string | undefined => (typeof v === 'string' && /^https:\/\/\S+$/.test(v) && v.length <= 2048 ? v : undefined);
const size = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined);

/** Réponse de Brave Search (images) → liste simple ; tout ce qui n'est pas une adresse https est écarté. */
export function parseBrave(body: unknown): ImageResult[] {
  const results = (body as { results?: unknown })?.results;
  if (!Array.isArray(results)) return [];
  const out: ImageResult[] = [];
  for (const r of results as Record<string, any>[]) {
    const thumbnail = httpsUrl(r?.thumbnail?.src);
    const url = httpsUrl(r?.properties?.url) ?? thumbnail;
    if (!thumbnail || !url) continue;
    const source = typeof r?.meta_url?.hostname === 'string' ? r.meta_url.hostname.slice(0, 100) : typeof r?.source === 'string' ? r.source.slice(0, 100) : undefined;
    out.push({ thumbnail, url, width: size(r?.properties?.width), height: size(r?.properties?.height), source });
  }
  return out;
}

/** Nom de produit proposé à l'app à partir d'un résultat web, avec le site où il a été trouvé. */
export interface ProductName {
  name: string;
  source?: string;
}

/** Mots de boutique à retirer d'un titre de page (« Achat », « Prix », « pas cher »…). */
const SHOP_WORDS = /\b(?:achat|acheter|achetez|prix|pas cher|en ligne|livraison(?: gratuite)?|promo(?:tion)?|meilleur prix|ean|gtin|code[- ]barres?|barcode)\b/gi;

/**
 * Titre d'une page de boutique → nom du produit : on garde le premier morceau avant le nom
 * du site (« … - Pharma GDD », « … | Easypara »), sans le code-barres ni les mots de boutique.
 */
export function cleanProductTitle(title: string, ean: string): string | null {
  let t = title.replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
  t = t.split(/\s+[-|–—:·•]\s+|\s*\|\s*/)[0];
  t = t.split(ean).join(' ').replace(SHOP_WORDS, ' ');
  // Référence interne d'un site en fin de titre (« … réparatrice 255457 »)
  t = t.replace(/\s+\d{5,}\s*$/, '').replace(/\s+/g, ' ').replace(/^[\s,;.\-]+|[\s,;.\-]+$/g, '').trim();
  if (!/\p{L}{3,}/u.test(t) || t.length < 4) return null;
  return t.slice(0, 100);
}

const wordsOf = (s: string) =>
  new Set(
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3),
  );

/**
 * Réponse de Brave Search (web) pour un code-barres → noms proposés, le plus sûr d'abord :
 * seules les pages qui citent le code (titre, adresse ou extrait) comptent, et un nom dont
 * les mots reviennent sur plusieurs sites passe devant.
 */
export function parseProductNames(body: unknown, ean: string): ProductName[] {
  const results = (body as { web?: { results?: unknown } })?.web?.results;
  if (!Array.isArray(results)) return [];
  const found: (ProductName & { words: Set<string> })[] = [];
  for (const r of results as Record<string, any>[]) {
    const title = typeof r?.title === 'string' ? r.title : '';
    const text = `${title} ${typeof r?.url === 'string' ? r.url : ''} ${typeof r?.description === 'string' ? r.description : ''}`;
    if (!text.includes(ean)) continue;
    const name = cleanProductTitle(title, ean);
    if (!name) continue;
    const source = typeof r?.meta_url?.hostname === 'string' ? r.meta_url.hostname.replace(/^www\./, '').slice(0, 100) : undefined;
    const words = wordsOf(name);
    if (found.some((f) => f.name.toLowerCase() === name.toLowerCase())) continue;
    found.push({ name, source, words });
  }
  const score = (f: { words: Set<string> }) => found.reduce((n, o) => n + (o.words === f.words ? 0 : [...f.words].filter((w) => o.words.has(w)).length), 0);
  return found
    .map((f, i) => ({ f, i, s: score(f) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, 5)
    .map(({ f }) => (f.source ? { name: f.name, source: f.source } : { name: f.name }));
}

/**
 * Recherche d'images pour la photo d'un produit (grille de vignettes dans l'app).
 *
 * Le serveur relaie la recherche vers Brave Search avec sa propre clé (BRAVE_SEARCH_KEY),
 * pour que la clé ne soit jamais dans l'app. Sans clé, la route répond 404 et l'app garde
 * la recherche dans le navigateur.
 *
 * Confidentialité : la requête (un nom de produit) est envoyée dans le corps (jamais dans
 * l'adresse, donc jamais dans les journaux), n'est pas enregistrée, et n'est gardée qu'en
 * mémoire, 24 h au plus, pour ne pas payer deux fois la même recherche.
 */
export async function imageRoutes(app: FastifyInstance, opts: { db: Db; config: Config; fetch?: Fetch }) {
  const { db, config } = opts;
  const doFetch: Fetch = opts.fetch ?? fetch;
  const limit = rateLimiter(config.imageSearchRateLimit);
  const device = requireDevice(db);
  const cache = new Map<string, { at: number; images: ImageResult[] }>();
  let month = '';
  let used = 0;
  /** Plafond mensuel commun aux recherches d'images et de noms : pour rester dans le crédit gratuit de Brave (ou un budget choisi). */
  const takeQuota = (now: number): boolean => {
    const thisMonth = new Date(now).toISOString().slice(0, 7);
    if (thisMonth !== month) {
      month = thisMonth;
      used = 0;
    }
    if (config.imageSearchMonthlyLimit > 0 && used >= config.imageSearchMonthlyLimit) return false;
    used += 1;
    return true;
  };

  // Serveur ouvert (relais public pour les téléphones sans partage) ou réservé aux appareils de ses foyers
  const access = async (request: FastifyRequest, reply: FastifyReply) => {
    await limit(request, reply);
    if (reply.sent || config.imageSearchPublic) return;
    await device(request, reply);
    // Service sur abonnement : réservée aux foyers dont l'abonnement est en cours
    if (!reply.sent && config.subscriptions && !(await hasActiveSubscription(db, request.device!.householdId))) {
      return reply.code(402).send({ error: 'subscription_required' });
    }
  };

  app.post(
    '/v1/images/search',
    {
      schema: {
        body: {
          type: 'object',
          required: ['q'],
          additionalProperties: false,
          properties: {
            q: { type: 'string', minLength: 1, maxLength: 120 },
            lang: { type: 'string', pattern: '^[a-z]{2}$', default: 'fr' },
          },
        },
      },
      preHandler: access,
    },
    async (request, reply) => {
      if (!config.braveSearchKey) return reply.code(404).send({ error: 'image_search_disabled' });
      const { q, lang } = request.body as { q: string; lang: string };
      const query = q.trim().replace(/\s+/g, ' ');
      if (!query) return reply.code(400).send({ error: 'empty_query' });
      const key = `${lang}|${query.toLowerCase()}`;
      const now = Date.now();
      const hit = cache.get(key);
      if (hit && now - hit.at < CACHE_MS) return { images: hit.images };

      if (!takeQuota(now)) return reply.code(429).send({ error: 'monthly_limit' });

      const url = new URL(BRAVE_URL);
      url.searchParams.set('q', query);
      url.searchParams.set('count', '30');
      url.searchParams.set('search_lang', BRAVE_LANG[lang] ?? lang);
      url.searchParams.set('safesearch', 'strict');
      url.searchParams.set('spellcheck', '1');
      let res: Response;
      try {
        res = await doFetch(url, { headers: { accept: 'application/json', 'x-subscription-token': config.braveSearchKey }, signal: AbortSignal.timeout(8000) });
      } catch {
        // Jamais la requête dans les journaux : seulement la cause
        app.log.warn('recherche d’images : Brave injoignable');
        return reply.code(502).send({ error: 'upstream_unreachable' });
      }
      if (!res.ok) {
        app.log.warn({ status: res.status }, 'recherche d’images : réponse de Brave');
        return reply.code(502).send({ error: 'upstream_error', status: res.status });
      }
      const images = parseBrave(await res.json().catch(() => null));
      if (cache.size >= CACHE_MAX) for (const [k, v] of cache) if (now - v.at >= CACHE_MS || cache.size >= CACHE_MAX) cache.delete(k);
      cache.set(key, { at: now, images });
      return { images };
    },
  );

  /**
   * Nom d'un produit par son code-barres (parapharmacie, cosmétique… absent des bases libres
   * Open Facts) : recherche web du code, les titres des pages de boutiques donnent le nom.
   * Mêmes accès, plafond et confidentialité que la recherche d'images : le code est envoyé
   * dans le corps, jamais enregistré, gardé 24 h en mémoire seulement.
   */
  const names = new Map<string, { at: number; names: ProductName[] }>();
  app.post(
    '/v1/products/lookup',
    {
      schema: {
        body: {
          type: 'object',
          required: ['ean'],
          additionalProperties: false,
          properties: {
            ean: { type: 'string', pattern: '^(?:\\d{8}|\\d{12,13})$' },
            lang: { type: 'string', pattern: '^[a-z]{2}$', default: 'fr' },
          },
        },
      },
      preHandler: access,
    },
    async (request, reply) => {
      if (!config.braveSearchKey) return reply.code(404).send({ error: 'product_lookup_disabled' });
      const { ean, lang } = request.body as { ean: string; lang: string };
      const key = `${lang}|${ean}`;
      const now = Date.now();
      const hit = names.get(key);
      if (hit && now - hit.at < CACHE_MS) return { names: hit.names };
      if (!takeQuota(now)) return reply.code(429).send({ error: 'monthly_limit' });

      const url = new URL(BRAVE_WEB_URL);
      url.searchParams.set('q', ean);
      url.searchParams.set('count', '20');
      url.searchParams.set('search_lang', BRAVE_LANG[lang] ?? lang);
      url.searchParams.set('safesearch', 'strict');
      url.searchParams.set('spellcheck', '0');
      let res: Response;
      try {
        res = await doFetch(url, { headers: { accept: 'application/json', 'x-subscription-token': config.braveSearchKey }, signal: AbortSignal.timeout(8000) });
      } catch {
        app.log.warn('recherche de nom : Brave injoignable');
        return reply.code(502).send({ error: 'upstream_unreachable' });
      }
      if (!res.ok) {
        app.log.warn({ status: res.status }, 'recherche de nom : réponse de Brave');
        return reply.code(502).send({ error: 'upstream_error', status: res.status });
      }
      const found = parseProductNames(await res.json().catch(() => null), ean);
      if (names.size >= CACHE_MAX) for (const [k, v] of names) if (now - v.at >= CACHE_MS || names.size >= CACHE_MAX) names.delete(k);
      names.set(key, { at: now, names: found });
      return { names: found };
    },
  );
}
