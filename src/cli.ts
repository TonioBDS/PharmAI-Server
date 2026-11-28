import { lastActivitySql } from './cleanup.js';
import { loadConfig } from './config.js';
import { iso, openDb } from './db.js';
import { setPaidUntil, subscriptionOf } from './subscription.js';

/**
 * Outils d'exploitation, en ligne de commande (même configuration que le serveur) :
 *   node dist/cli.js foyers                           liste des foyers et de leur abonnement
 *   node dist/cli.js abonner <foyer> <AAAA-MM-JJ>     abonnement payé jusqu'à cette date (incluse)
 *   node dist/cli.js sans-abonnement <foyer>          foyer hors abonnement
 * Dans Docker : docker compose exec server node dist/cli.js foyers
 */
const USAGE = `Usage :
  foyers                          liste des foyers et de leur abonnement
  abonner <foyer> <AAAA-MM-JJ>    abonnement payé jusqu'à cette date (incluse)
  sans-abonnement <foyer>         foyer hors abonnement`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const day = (v: unknown) => iso(v)?.slice(0, 10) ?? '-';

export async function run(args: string[], env: NodeJS.ProcessEnv = process.env, out: (line: string) => void = console.log): Promise<number> {
  const [command, householdId, date] = args;
  if (!command || !['foyers', 'abonner', 'sans-abonnement'].includes(command)) {
    out(USAGE);
    return 2;
  }
  if (command !== 'foyers' && !UUID.test(householdId ?? '')) {
    out('Identifiant de foyer attendu (voir « foyers »).');
    return 2;
  }
  let paidUntil: Date | null = null;
  if (command === 'abonner') {
    paidUntil = /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? new Date(`${date}T23:59:59.000Z`) : new Date(NaN);
    if (!Number.isFinite(paidUntil.getTime())) {
      out('Date attendue au format AAAA-MM-JJ.');
      return 2;
    }
  }

  const config = loadConfig(env);
  const db = await openDb(config.databaseUrl);
  try {
    if (command === 'foyers') {
      const { rows } = await db.query<{ id: string; created_at: unknown; paid_until: unknown; last_activity: unknown; devices: string | null }>(
        `SELECT id, created_at, paid_until, ${lastActivitySql} AS last_activity,
           (SELECT ${db.dialect === 'postgres' ? "string_agg(d.name, ', ')" : "group_concat(d.name, ', ')"} FROM devices d WHERE d.household_id = households.id AND d.revoked_at IS NULL) AS devices
         FROM households ORDER BY created_at`,
      );
      if (!rows.length) out('Aucun foyer.');
      for (const r of rows) {
        const sub = subscriptionOf(r.paid_until, config.subscriptionGraceDays);
        const state = sub.status === 'none' ? 'hors abonnement' : `${sub.status} jusqu'au ${day(sub.paidUntil)}`;
        out(`${r.id}  créé ${day(r.created_at)}  vu ${day(r.last_activity)}  ${state}  [${r.devices ?? ''}]`);
      }
      return 0;
    }
    if (!(await setPaidUntil(db, householdId, paidUntil))) {
      out('Foyer introuvable.');
      return 1;
    }
    out(paidUntil ? `Foyer ${householdId} : abonnement jusqu'au ${date} inclus.` : `Foyer ${householdId} : hors abonnement.`);
    return 0;
  } finally {
    await db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
