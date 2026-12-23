import { USAGE, parseArgs, startMiner } from './cli.ts';
import type { MinerConfig } from './cli.ts';

function log(line: string): void {
  const time = new Date().toISOString().slice(11, 19);
  console.log(`${time} ${line}`);
}

let cfg: MinerConfig | 'help';
try {
  cfg = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`${(err as Error).message}\nRun with --help for usage.`);
  process.exit(2);
}

if (cfg === 'help') {
  process.stdout.write(USAGE);
} else {
  const miner = startMiner(cfg, log);
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    log('stopping');
    miner.stop().then(() => {
      const total = miner.engine.totalHashes;
      const found = miner.pool ? `${miner.pool.stats.accepted} shares accepted` : `${miner.solo!.stats.blocks} blocks found`;
      log(`stopped after ${total} hashes, ${found}`);
    }, (err: Error) => {
      log(`error while stopping: ${err.message}`);
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
