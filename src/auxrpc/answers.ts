// node src/auxrpc/answers.ts --settings <file.json> [--ack <id>]
// The operator's command for payment calls whose answer the pool may not have: ANSWER NOT
// DELIVERED and ANSWER MAY NOT HAVE GONE OUT. It prints each such call's addresses and amounts as
// text and as JSON, so the pool's books can be lowered by them. --ack ends the hourly line for
// one call once that is done, or once the operator accepts that the pool pays it twice.
// Run it while the bridge is stopped: it takes the same folder lock. It never signs.
import { lockFolder } from './lock.ts';
import { Records, needJournal } from './records.ts';
import { loadSettings } from './settings.ts';
import { coin } from './wallet.ts';
import { ascii, printable } from './quiet.ts';

//
// stopped: the bridge does not run, which the folder lock of main() shows. An answer still open
// then was cut off by a kill, so it is listed too. Beside a running bridge an open answer is one
// that is on its way.
export function answersCommand(records: Records, ack: string | undefined, print: (line: string) => void, stopped = false): boolean {
  const open = records.answersToAct(stopped);
  if (ack !== undefined) {
    if (!open.some((q) => q.id === ack)) {
      print(`No payment call ${ack} waits for an acknowledgement. Nothing changed.`);
      return false;
    }
    records.setAnswer(ack, 'acknowledged');
    print(`Payment call ${ack} is acknowledged. Its line ends.`);
    return true;
  }
  if (open.length === 0) {
    print('No payment call waits for an acknowledgement.');
    return true;
  }
  for (const q of open) {
    const rows = records.requestPayments(q.id);
    const total = rows.reduce((a, p) => a + BigInt(p.amount), 0n);
    print(`${q.answer === 'unsure' || q.answer === 'open' ? 'May not have gone out' : 'Not delivered'}: ${q.method} ${q.id}, ${rows.length} addresses, ${coin(total)} LMEOW in all.`);
    for (const p of rows) print(`  ${coin(BigInt(p.amount))} LMEOW to ${p.address}, transfer ${p.txid}`);
    print(JSON.stringify({ id: q.id, method: q.method, answer: q.answer, payments: rows.map((p) => ({ address: p.address, amount: coin(BigInt(p.amount)), txid: p.txid })) }));
  }
  return true;
}

function main(argv: string[]): void {
  const si = argv.indexOf('--settings');
  const ai = argv.indexOf('--ack');
  const ack = ai >= 0 ? argv[ai + 1] : undefined;
  if (si < 0 || !argv[si + 1] || (ai >= 0 && (!ack || !/^[0-9a-fA-F]{64}$/.test(ack))) || argv.length !== (ai >= 0 ? 4 : 2)) {
    console.log('Usage: node src/auxrpc/answers.ts --settings <file.json> [--ack <id>]\nStop the bridge first. See src/auxrpc/README.md.');
    process.exitCode = 2;
    return;
  }
  const s = loadSettings(argv[si + 1]);
  needJournal(s.dataDir);
  const lock = lockFolder(s.dataDir);
  const records = new Records(s.dataDir);
  try {
    if (records.empty()) throw new Error(`The journal in the data folder ${s.dataDir} is empty: no payment was ever made with it. Check dataDir in the settings file.`);
    answersCommand(records, ack?.toLowerCase(), (l) => console.log(ascii(l)), true);
  } finally {
    records.close();
    lock.release();
  }
}

if (process.argv[1] && /answers\.ts$/.test(process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(printable((e as Error).message));
    process.exit(1);
  }
}
