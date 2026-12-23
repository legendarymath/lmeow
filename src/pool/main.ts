import { HELP, loadConfig } from './config.ts';
import { Pool } from './pool.ts';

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

let pool: Pool;
try {
  pool = new Pool(await loadConfig(args[i + 1]));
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
