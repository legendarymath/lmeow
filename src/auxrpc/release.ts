// node src/auxrpc/release.ts --settings <file.json> --txid <txid>
// The operator's command for a transfer the node refuses for good, for example because the key
// lacks the funds or the fee rule changed. Run it while the bridge is stopped: it takes the same
// folder lock, so it cannot start beside a running bridge. It never signs and never reads the key.
//
// The pool was told the transfer is paid. Releasing it does not pay it. The operator settles it by
// hand. The released transfer is never sent again, so its nonce goes to the next payment. Every
// waiting transfer after it needs that nonce first, so they are released together with it.
//
// Only a transfer the node never took can be released. Its bytes never left this computer, so
// no node anywhere can apply it later, and its nonce is spent at most once.
import { lockFolder } from './lock.ts';
import { Records, needJournal } from './records.ts';
import type { OpenRow } from './records.ts';
import { loadSettings } from './settings.ts';
import { coin } from './wallet.ts';
import { printable } from './quiet.ts';

export interface ReleaseIo {
  print(line: string): void;
  ask(question: string): Promise<string>;
}

// What a release of txid takes with it, or why it cannot be released.
export function releasePlan(records: Records, txid: string): { rows: OpenRow[] } | { refused: string } {
  const target = records.payment(txid);
  if (!target) return { refused: `No transfer ${txid} is in this journal.` };
  if (target.status !== 'signed') return { refused: `Transfer ${txid} is ${target.status}. Only a transfer that waits and was never taken by the node can be released.` };
  if (target.accepted !== 0) {
    return {
      refused: `The node took transfer ${txid} at some point, so it may still sit with peers and be applied. It cannot be released. If the node now refuses it, only this bridge can use its nonce, so it does not end on its own: the bridge sends it again every round and writes PAYMENTS BLOCKED while it waits. Read "A transfer the node took and now refuses" in the bridge README.`,
    };
  }
  const open = records.open();
  const below = open.find((p) => p.nonce < target.nonce && p.status !== 'sent');
  if (below) return { refused: `Transfer ${below.txid} at the lower nonce ${below.nonce} waits too. Release that one first.` };
  // Every one of them is checked again, as signed and never taken, when records.release marks them.
  return { rows: open.filter((p) => p.nonce >= target.nonce) };
}

export async function releaseCommand(records: Records, txid: string, io: ReleaseIo): Promise<boolean> {
  const plan = releasePlan(records, txid);
  if ('refused' in plan) {
    io.print(plan.refused);
    return false;
  }
  io.print('These transfers will be released:');
  for (const p of plan.rows) io.print(`  ${coin(BigInt(p.amount))} LMEOW to ${p.address}, nonce ${p.nonce}, transfer ${p.txid}`);
  io.print('The outside pool counts each of them as paid. The bridge will not pay them. Settle each one by hand.');
  const again = (await io.ask('Type the txid again to release them: ')).trim().toLowerCase();
  if (again !== txid.toLowerCase()) {
    io.print('That is not the same txid. Nothing was released.');
    return false;
  }
  if (!records.release(plan.rows.map((p) => p.txid))) {
    io.print('The journal changed meanwhile. Nothing was released.');
    return false;
  }
  // The journal changed. A print that fails now does not turn that into an error.
  try {
    io.print(`Released ${plan.rows.length}. The next payment uses nonce ${plan.rows[0].nonce}.`);
  } catch {
    // The line is lost. The release stands.
  }
  return true;
}

async function main(argv: string[]): Promise<void> {
  const si = argv.indexOf('--settings');
  const ti = argv.indexOf('--txid');
  const txid = ti >= 0 ? argv[ti + 1] : undefined;
  if (si < 0 || !argv[si + 1] || !txid || !/^[0-9a-fA-F]{64}$/.test(txid) || argv.length !== 4) {
    console.log('Usage: node src/auxrpc/release.ts --settings <file.json> --txid <txid>\nStop the bridge first. See src/auxrpc/README.md.');
    process.exitCode = 2;
    return;
  }
  const s = loadSettings(argv[si + 1]);
  needJournal(s.dataDir);
  const lock = lockFolder(s.dataDir);
  const records = new Records(s.dataDir);
  const { ask, stopInput } = await import('../wallet/prompt.ts');
  try {
    await releaseCommand(records, txid.toLowerCase(), { print: (l) => console.log(printable(l)), ask: (q) => ask(printable(q)) });
  } finally {
    stopInput();
    records.close();
    lock.release();
  }
}

if (process.argv[1] && /release\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(printable((e as Error).message));
    process.exit(1);
  });
}
