// node src/auxrpc/main.ts --settings <file.json> [--new-journal <payout address>]
// The pool bridge: Dogecoin style JSON-RPC for merged mining beside one LMEOW node. README.md in
// this folder is the operator's guide.
import { genesisId, toHex } from '../core/index.ts';
import { readKeystore, unlockKeystore, WrongPasswordError } from '../wallet/keystore.ts';
import { ask, stopInput } from '../wallet/prompt.ts';
import { lockFolder } from './lock.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { startBridge } from './rpc.ts';
import { loadSettings } from './settings.ts';
import { printable } from './quiet.ts';

// The lowest holdSeconds the bridge starts with. See the check in main().
export const MIN_HOLD_SECONDS = 16;
import { keepStreams, operatorLog } from './alerts.ts';

keepStreams();
let stamp: (line: string) => void = (line) => {
  try {
    console.log(`${new Date().toISOString()} ${printable(line)}`);
  } catch {
    // Standard output is gone.
  }
};

async function main(argv: string[]): Promise<void> {
  const i = argv.indexOf('--settings');
  const j = argv.indexOf('--new-journal');
  const newJournal = j >= 0 ? argv[j + 1] : undefined;
  if (i < 0 || !argv[i + 1] || (j >= 0 && !newJournal) || argv.length !== (j >= 0 ? 4 : 2)) {
    console.log('Usage: node src/auxrpc/main.ts --settings <file.json> [--new-journal <payout address>]\nSee src/auxrpc/README.md.');
    process.exitCode = 2;
    return;
  }
  const s = loadSettings(argv[i + 1]);
  // Before anything else: one bridge per data folder, and so per journal.
  const lock = lockFolder(s.dataDir);
  stamp = operatorLog(s.dataDir);
  const node = new NodeClient(s.nodeUrl);
  const st = await node.status();
  if (st.network !== s.params.name || st.genesisId !== toHex(genesisId(s.params))) {
    throw new Error(`The node at ${s.nodeUrl} is not an LMEOW ${s.params.name} node. Nothing was started.`);
  }
  // The hold must leave room for a second hand over of a solved block after a submit that ran
  // into the node client's own timeout (15 s, NODE_TIMEOUT_MS in node.ts), plus one hold step.
  if (s.holdSeconds < MIN_HOLD_SECONDS) {
    throw new Error(`holdSeconds is ${s.holdSeconds}, and the bridge needs at least ${MIN_HOLD_SECONDS}: a solved block whose first hand over ran into the node's 15 s timeout must be handed over once more inside the hold. Nothing was started.`);
  }
  const file = readKeystore(s.keyFile);
  if (file.network !== s.params.name) throw new Error(`The key file ${s.keyFile} is for ${file.network}, and the settings say ${s.params.name}.`);
  // The password is read once, with hidden input on a terminal, and is not kept.
  const password = await ask(`Password for the bridge key file ${s.keyFile}: `, true);
  stopInput();
  let key;
  try {
    key = unlockKeystore(s.params, file, password);
  } catch (e) {
    if (e instanceof WrongPasswordError) throw new Error('That password does not open the key file. Nothing was started.');
    throw e;
  }
  const records = new Records(s.dataDir);
  const bridge = await startBridge({
    params: s.params,
    key,
    records,
    node,
    rpcUser: s.rpcUser,
    rpcPassword: s.rpcPassword,
    bindHost: s.bindHost,
    port: s.port,
    allowedHosts: s.allowedHosts,
    allowFrom: s.allowFrom,
    maxRecipients: s.maxRecipients,
    holdMs: s.holdSeconds * 1000,
    newJournal,
    log: (line) => stamp(line),
    zmq: s.zmqPort === null ? undefined : { host: s.zmqHost, port: s.zmqPort, maxPerAddress: s.zmqMaxPerAddress },
  });
  stamp(`bridge for ${s.params.name} on ${s.bindHost}:${bridge.port}, node ${s.nodeUrl}, payout address ${bridge.wallet.address}`);
  if (bridge.zmqPort !== null) stamp(`hashblock publisher on tcp://${s.zmqHost}:${bridge.zmqPort}`);
  const stop = () => {
    stamp('stopping');
    bridge.close().then(() => {
      records.close();
      lock.release();
      key.secretKey.fill(0);
      key.backupSecretKey.fill(0);
      process.exit(0);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(printable((e as Error).message));
  process.exit(1);
});
