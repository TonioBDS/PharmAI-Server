import { Db, iso } from './db.js';

const DAY = 24 * 3600 * 1000;

/**
 * Abonnement d'un foyer (PharmAI Cloud, SUBSCRIPTIONS=true).
 *  - active : payé jusqu'à `paidUntil` ;
 *  - grace : abonnement terminé, le partage fonctionne encore jusqu'à `deleteAfter` ;
 *  - expired : délai de grâce passé, le partage va être effacé (les téléphones gardent leurs données) ;
 *  - none : foyer hors abonnement (créé à la main, ou serveur sans abonnements).
 * Un foyer abonné n'est jamais effacé, ni pour inactivité ni autrement.
 */
export type SubscriptionStatus = 'active' | 'grace' | 'expired' | 'none';

export interface Subscription {
  status: SubscriptionStatus;
  paidUntil: string | null;
  deleteAfter: string | null;
}

export function subscriptionOf(paidUntil: unknown, graceDays: number, now = new Date()): Subscription {
  const until = iso(paidUntil);
  const t = until ? new Date(until).getTime() : NaN;
  if (!until || !Number.isFinite(t)) return { status: 'none', paidUntil: null, deleteAfter: null };
  const deleteAfter = new Date(t + graceDays * DAY).toISOString();
  const status = t > now.getTime() ? 'active' : t + graceDays * DAY > now.getTime() ? 'grace' : 'expired';
  return { status, paidUntil: new Date(t).toISOString(), deleteAfter };
}

/** Le foyer a-t-il un abonnement en cours (pas en période de grâce) ? */
export async function hasActiveSubscription(db: Db, householdId: string, now = new Date()): Promise<boolean> {
  const { rows } = await db.query('SELECT id FROM households WHERE id = $1 AND paid_until > $2', [householdId, now.toISOString()]);
  return rows.length > 0;
}

/**
 * Efface les foyers dont l'abonnement est terminé depuis plus de `graceDays` jours.
 * Les foyers hors abonnement (paid_until NULL) ne sont pas concernés.
 */
export async function purgeExpired(db: Db, graceDays: number, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - graceDays * DAY).toISOString();
  const { rows } = await db.query<{ id: string }>('SELECT id FROM households WHERE paid_until IS NOT NULL AND paid_until < $1', [cutoff]);
  for (const r of rows) await db.query('DELETE FROM households WHERE id = $1', [r.id]);
  return rows.length;
}

/** Fixe la fin d'abonnement d'un foyer (null : hors abonnement). Renvoie faux si le foyer n'existe pas. */
export async function setPaidUntil(db: Db, householdId: string, paidUntil: Date | null): Promise<boolean> {
  const { rowCount } = await db.query('UPDATE households SET paid_until = $1 WHERE id = $2', [paidUntil ? paidUntil.toISOString() : null, householdId]);
  return rowCount > 0;
}
