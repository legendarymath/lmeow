import { HELP, loadConfig } from './config.ts';
import { Pool } from './pool.ts';
import { readNewLedgerFlags } from './startguard.ts';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}
const i = args.indexOf('--config');
if (i < 0 || !args[i + 1]) {
  process.stderr.write('missing --config <file.json>. Run with --help for the fields.\n');
  process.exit(2);
}

if (args.includes('--check')) {
  // Round 9: changes nothing, asks for no password, opens no port. See checkPool.
  const { checkPool } = await import('./check.ts');
  const ok = await checkPool(args[i + 1], (l) => process.stdout.write(l + '\n'), readNewLedgerFlags(args));
  process.stdout.write(ok ? 'CHECK PASSED: a real start gets past every point above.\n' : 'CHECK FAILED: fix every PROBLEM line before a real start.\n');
  // Round 10: the process ends on its own, with no hard exit while handles close (a hard exit right
  // after the ledger copy closed crashed once under load on Windows). A timer bounds the wait.
  process.exitCode = ok ? 0 : 1;
  setTimeout(() => process.exit(ok ? 0 : 1), 10_000).unref();
} else {


let pool: Pool;
try {
  const cfg = await loadConfig(args[i + 1]);
  pool = new Pool(cfg);
  // Round 10 (L3): before the ledger is opened or made. The two flags are read from this command
  // line only, never from the config file.
  const { guardRealStart } = await import('./check.ts');
  await guardRealStart(cfg, pool, readNewLedgerFlags(args), (l) => console.log(l));
  await pool.start();
} catch (e) {
  process.stderr.write(`pool did not start: ${(e as Error).message}\n`);
  process.exit(1);
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log('stopping pool');
  await pool.stop();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
}
