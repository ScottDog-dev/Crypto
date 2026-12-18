/**
 * Print a split BTC and XRP desk post from fixtures.
 * Does not call Discord, the tracker, or any market API.
 *
 *   npx tsx scripts/dry-run-discord-desk.ts
 */
import { buildDeskDryRun } from '../api/_lib/deskDryRun';

const sample = buildDeskDryRun();
process.stdout.write(`${sample.btc}\n\n${sample.xrp}\n`);
