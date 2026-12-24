// Round 9 (F7): signs a pool payout again AT THE SAME NONCE, the one safe repair for a nonce gap
// whose only stored transfer is failed. Run it with the pool stopped:
//   node src/pool/resign.ts --config <file.json> --nonce <n>
// It reads the newest row at that nonce, signs a transfer to the same address for the same amount
// at today's fee, and stores it as a new signed row. The pool sends it at its next start.
import { loadConfig } from './config.ts';
import { Pool } from './pool.ts';

const args = process.argv.slice(2);
const at = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const file = at('--config');
const nonceText = at('--nonce');
if (!file || !nonceText || !/^\d+$/.test(nonceText)) {
  process.stderr.write('usage: node src/pool/resign.ts --config <file.json> --nonce <n>\n');
  process.exit(2);
}
const pool = new Pool(await loadConfig(file));
try {
  pool.openLedgerOnly();
  const row = await pool.resignAtNonce(Number(nonceText));
  process.stdout.write(`signed nonce ${row.nonce} to ${row.address}, amount ${row.amount} paws, fee ${row.fee} paws, tx ${row.txid}. Start the pool to send it.\n`);
} catch (e) {
  process.stderr.write(`nothing signed: ${(e as Error).message}\n`);
  process.exitCode = 1;
} finally {
  pool.ledger?.close();
}
