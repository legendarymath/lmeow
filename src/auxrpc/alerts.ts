// The bridge's own log: one line per event on standard output, and the lines an operator must act
// on also appended to alerts.log in the data folder. A closed or failing output never stops the
// bridge, and neither does a failing alerts.log.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { printable } from './quiet.ts';

export const ALERTS_FILE = 'alerts.log';
// The lines that start with one of these go to alerts.log too.
export const ALERT_PREFIXES = ['PAYMENT NEVER MADE', 'PAYMENTS BLOCKED', 'JOURNAL FAULT', 'PAYMENT LIST REFUSED', 'BLOCK STILL WAITING', 'BLOCK REWARD NOT SAVED', 'PAYOUT ADDRESS LIMIT', 'BLOCK REFUSED ON THE CURRENT TIP', 'NODE BEHIND THE JOURNAL', 'BLOCK OUTCOME UNKNOWN', 'ANSWER NOT DELIVERED', 'PAYOUT LEFT THE CHAIN', 'SEND QUEUE STOPPED', 'PRUNING NODE', 'ANSWER MAY NOT HAVE GONE OUT', 'WRONG NODE', 'PAYMENT WATCHED', 'BLOCK FOUND AFTER ITS ANSWER', 'PAYOUT MARK WITHOUT PLACE', 'PUBLISHER REFUSED A SUBSCRIBER', 'WRONG JOURNAL', 'BLOCK ANSWER NOT DELIVERED', 'PAYMENT WRITE UNKNOWN'];

export function operatorLog(dataDir: string, out: (text: string) => void = (t) => console.log(t), now: () => Date = () => new Date()): (line: string) => void {
  const file = join(dataDir, ALERTS_FILE);
  return (line: string) => {
    const text = `${now().toISOString()} ${printable(line)}`;
    try {
      out(text);
    } catch {
      // Standard output is gone. alerts.log still gets the lines that matter.
    }
    if (!ALERT_PREFIXES.some((p) => line.startsWith(p))) return;
    try {
      appendFileSync(file, `${text}\n`);
    } catch {
      // The file cannot be written. Standard output had the line.
    }
  };
}

// Errors of standard output and standard error, a closed pipe for example, are dropped instead
// of ending the process.
export function keepStreams(): void {
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);
}
