// Round 9 (F10): sends the stored bytes of one pool payout again, the repair for a confirmed payout
// the node does not know (README "Ledger does not match the chain", step 2). Run it with the pool
// stopped and the node it will use running:
//   node src/pool/resend.ts --config <file.json> --txid <txid>
// The row turns open (sent), so the pool follows it from its next start. Nothing is marked failed.
import { loadConfig } from './config.ts';
import { Pool } from './pool.ts';

const args = process.argv.slice(2);
const at = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const file = at('--config');
const txid = at('--txid');
if (!file || !txid || !/^[0-9a-f]{64}$/.test(txid)) {
  process.stderr.write('usage: node src/pool/resend.ts --config <file.json> --txid <64 hex digits>\n');
  process.exit(2);
}
const pool = new Pool(await loadConfig(file));
try {
  pool.openLedgerOnly();
  process.stdout.write(`${await pool.resendStored(txid)}\n`);
} catch (e) {
  process.stderr.write(`nothing sent: ${(e as Error).message}\n`);
  process.exitCode = 1;
} finally {
  pool.ledger?.close();
}
