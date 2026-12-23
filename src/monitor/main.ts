import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { AlertStore } from './alerts.ts';
import { Watcher } from './watcher.ts';
import { createMonitorServer } from './server.ts';

const HELP = `LMEOW monitor: watches nodes, raises alerts, serves a status page and a block explorer.

Usage:
  node src/monitor/main.ts --config <file.json>
  node src/monitor/main.ts --help

The config file is JSON with these fields:
  network      "main", "testnet" or "regtest"
  nodes        list of node URLs, or {"name": "...", "url": "..."} objects
  port         port for the pages, default 9350
  host         address to listen on, default 127.0.0.1
  dataDir      folder for alerts.jsonl, default "monitor-data" next to the config
  webhookUrl   optional. Alerts are POSTed here as JSON. Off when left out.
  siteUrl      optional https address of the public home page. When set, the pages
               link Home, Pool and Docs there and drop the link to the status page.
  thresholds   optional overrides, see src/monitor/config.ts for names and defaults

Open http://127.0.0.1:<port>/ for the status page and /explorer for the explorer.
Alerts are also printed here and appended to <dataDir>/alerts.jsonl.
`;

const { values } = parseArgs({ options: { config: { type: 'string' }, help: { type: 'boolean' } } });

if (values.help || !values.config) {
  process.stdout.write(HELP);
  process.exit(values.help ? 0 : 1);
}

let cfg;
try {
  cfg = loadConfig(values.config);
} catch (err) {
  console.error(`Cannot use the config file ${values.config}: ${(err as Error).message}`);
  process.exit(1);
}

const store = new AlertStore({ dataDir: cfg.dataDir, webhookUrl: cfg.webhookUrl, now: () => Date.now() / 1000 });
const printed = new Set<number>();
const watcher = new Watcher(cfg, { store });
const server = createMonitorServer(watcher);

server.on('error', (err) => {
  console.error(`Cannot open port ${cfg.port}: ${err.message}`);
  process.exit(1);
});
server.listen(cfg.port, cfg.host, () => {
  console.log(`Monitor for ${cfg.network} at http://${cfg.host}:${cfg.port}/, watching ${cfg.nodes.length} node${cfg.nodes.length === 1 ? '' : 's'}.`);
  console.log(`Alerts file: ${store.file}${cfg.webhookUrl ? `, webhook on` : ', webhook off'}`);
  for (const a of store.recentAlerts(1000)) printed.add(a.id);
  watcher.start();
});

const logTimer = setInterval(() => {
  for (const a of store.recentAlerts(50).reverse()) {
    if (printed.has(a.id)) continue;
    printed.add(a.id);
    console.log(`${a.time} ${a.severity.toUpperCase()} ${a.title}${a.severity === 'resolved' ? '' : ` ${a.action}`}`);
  }
}, 1000);

async function shutdown(): Promise<void> {
  clearInterval(logTimer);
  await watcher.stop();
  await store.flush();
  server.close();
  server.closeAllConnections();
  console.log('Monitor stopped.');
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
