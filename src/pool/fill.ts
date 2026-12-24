// The repair for a signed payout whose recipient the network never allows (the reserve), which a ledger
// written before the pool refused that recipient can hold. The running pool names the row in a MUST ACT
// line. Run it with the pool stopped and the node it will use running:
//   node src/pool/fill.ts --config <file.json> --txid <txid>
// It marks that row failed with its proof. When signed payouts wait above its nonce, a transfer of 1 paw
// to the pool's own address takes the nonce, for one normal payout fee. Running it twice changes nothing.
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
  process.stderr.write('usage: node src/pool/fill.ts --config <file.json> --txid <64 hex digits>\n');
  process.exit(2);
}
const pool = new Pool(await loadConfig(file));
try {
  pool.openLedgerOnly();
  process.stdout.write(`${await pool.fillNeverPaid(txid)}\n`);
} catch (e) {
  process.stderr.write(`nothing done: ${(e as Error).message}\n`);
  process.exitCode = 1;
} finally {
  pool.ledger?.close();
}
