// A stand-in for lmeow-check: the same bytes on stdin and stdout, answered by
// the reference (the node's own rules). It is the test double for the rattle
// program, so the host can be tested on this computer.
//
// node src/checker/stand-in.ts [--network regtest] [--backup-switch N] [--aux-switch N] [test switches]
//
// --set name=value: any other setting of the network, for the test chains that change one
// (a number, a bigint or a text, as the setting is; null for a height that may be null).
// --sigs none|mldsa|both: the signatures inside mode of the reference.
// --aux-switch N: the merged mining switch height. With it the stand-in speaks protocol 2
// (src/checker/NOTES.md). Without it the stand-in speaks protocol 1, as on launch day, and so
// also stands in for a program that knows nothing of merged mining.
//
// Test switches, each makes the stand-in wrong on purpose:
//   --refuse-height N    refuse the block at height N with bad-signature, as if its rule were wrong
//   --wrong-d-height N   flip one bit of D in the answer for the block at height N
//   --accept-refused     answer OK to a block the reference refuses (with a made up D)
//   --wrong-work-header-height N   flip one bit of the work header in the PREPARE answer for height N
//   --bad-after N        answer BAD to every request after the first N
//   --refuse-code C      give code C instead of the true one whenever the reference refuses
//   --die-after N        exit with code 3 after answering N requests
//   --hang-after N       stop answering after N requests (but stay alive)
//   --garble-after N     after N requests, write bytes that are no answer
//
// Each answer is written before the next request is read. At the end of the
// input it exits with code 0. A request cut short by the end gets one BAD.
import type { Bytes, NetworkName, Params } from '../core/index.ts';
import { Writer, getParams } from '../core/index.ts';
import { KIND, STATUS, codeByte, decodeApply, encodeFrame } from './protocol.ts';
import type { Answer, SigsInside } from './reference.ts';
import { MAX_PAYLOAD, Reference, encodeAnswer } from './reference.ts';

interface Switches {
  refuseHeight?: number;
  wrongDHeight?: number;
  acceptRefused: boolean;
  wrongWorkHeaderHeight?: number;
  badAfter?: number;
  refuseCode?: string;
  dieAfter?: number;
  hangAfter?: number;
  garbleAfter?: number;
}

function parse(argv: string[]): { params: Params; sw: Switches; sigs: SigsInside } {
  let network: NetworkName = 'regtest';
  let sigs: SigsInside = 'none';
  const sets: [string, string][] = [];
  let backupSwitch: number | null | undefined;
  let auxSwitch: number | undefined;
  const sw: Switches = { acceptRefused: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--network') network = next() as NetworkName;
    else if (a === '--backup-switch') backupSwitch = Number(next());
    else if (a === '--aux-switch') auxSwitch = Number(next());
    else if (a === '--sigs') sigs = next() as SigsInside;
    else if (a === '--set') {
      const kv = next();
      const at = kv.indexOf('=');
      if (at < 1) throw new Error(`--set takes name=value, not ${kv}`);
      sets.push([kv.slice(0, at), kv.slice(at + 1)]);
    }
    else if (a === '--refuse-height') sw.refuseHeight = Number(next());
    else if (a === '--wrong-d-height') sw.wrongDHeight = Number(next());
    else if (a === '--accept-refused') sw.acceptRefused = true;
    else if (a === '--wrong-work-header-height') sw.wrongWorkHeaderHeight = Number(next());
    else if (a === '--bad-after') sw.badAfter = Number(next());
    else if (a === '--refuse-code') sw.refuseCode = next();
    else if (a === '--die-after') sw.dieAfter = Number(next());
    else if (a === '--hang-after') sw.hangAfter = Number(next());
    else if (a === '--garble-after') sw.garbleAfter = Number(next());
    else throw new Error(`unknown option ${a}`);
  }
  const base: Params = { ...getParams(network) };
  const fields = base as unknown as Record<string, unknown>;
  for (const [k, v] of sets) {
    if (!(k in fields)) throw new Error(`--set: no setting ${k}`);
    const old = fields[k];
    fields[k] = v === 'null' ? null : typeof old === 'bigint' ? BigInt(v) : typeof old === 'string' ? v : Number(v);
  }
  const withBackup = backupSwitch === undefined ? base : { ...base, backupSwitchHeight: backupSwitch };
  const params = auxSwitch === undefined ? withBackup : { ...withBackup, auxSwitchHeight: auxSwitch };
  return { params, sw, sigs };
}

function heightOf(ref: Reference, kind: number, payload: Bytes): number | undefined {
  if (kind === KIND.PREPARE) {
    try {
      return ref.parse(payload).header.height;
    } catch {
      return undefined;
    }
  }
  if (kind !== KIND.APPLY) return undefined;
  const req = decodeApply(payload);
  if (!req) return undefined;
  try {
    return ref.parse(req.block).header.height;
  } catch {
    return undefined;
  }
}

// The answer the stand-in gives: the reference's, changed by the test switches.
function answerFor(ref: Reference, sw: Switches, kind: number, payload: Bytes): Answer {
  const h = heightOf(ref, kind, payload);
  if (kind === KIND.PREPARE && h !== undefined && h === sw.wrongWorkHeaderHeight) {
    const a = ref.handle(kind, payload);
    if (a.status === STATUS.OK) {
      const p = a.payload.slice();
      p[50] ^= 1;
      return { status: a.status, payload: p };
    }
    return a;
  }
  if (kind === KIND.APPLY && h !== undefined && h === sw.refuseHeight) {
    return { status: STATUS.REFUSE, payload: new Writer().u8(codeByte('bad-signature')).u32(0).finish() };
  }
  const a = ref.handle(kind, payload);
  if (kind === KIND.APPLY && h !== undefined && h === sw.wrongDHeight && a.status === STATUS.OK) {
    const p = a.payload.slice();
    p[40] ^= 1;
    return { status: a.status, payload: p };
  }
  if (kind === KIND.APPLY && a.status === STATUS.REFUSE) {
    if (sw.acceptRefused) return { status: STATUS.OK, payload: new Writer().bytes(new Uint8Array(32)).bytes(new Uint8Array(32)).u64(h ?? 0).finish() };
    if (sw.refuseCode) {
      const p = a.payload.slice();
      p[0] = codeByte(sw.refuseCode);
      return { status: a.status, payload: p };
    }
  }
  return a;
}

function main(): void {
  const { params, sw, sigs } = parse(process.argv.slice(2));
  const ref = new Reference(params, { sigsInside: sigs });
  let buf: Buffer = Buffer.alloc(0);
  let answered = 0;
  let hung = false;
  // A payload over the limit is skipped: these many bytes are still to be thrown away.
  let skipping = 0;

  const out = (b: Bytes) => process.stdout.write(b);
  const step = (): void => {
    for (;;) {
      if (hung) return;
      if (skipping > 0) {
        const n = Math.min(skipping, buf.length);
        buf = buf.subarray(n);
        skipping -= n;
        if (skipping > 0) return;
        out(encodeFrame(STATUS.BAD));
        answered++;
        continue;
      }
      if (buf.length < 5) return;
      const kind = buf[0];
      const len = buf.readUInt32LE(1);
      if (len > MAX_PAYLOAD) {
        buf = buf.subarray(5);
        skipping = len;
        continue;
      }
      if (buf.length < 5 + len) return;
      const payload = new Uint8Array(buf.subarray(5, 5 + len));
      buf = buf.subarray(5 + len);
      if (sw.garbleAfter !== undefined && answered >= sw.garbleAfter) {
        out(new Uint8Array([9, 1, 0, 0, 0, 0]));
        answered++;
        continue;
      }
      if (sw.badAfter !== undefined && answered >= sw.badAfter) {
        out(encodeFrame(STATUS.BAD));
        answered++;
        continue;
      }
      if (sw.hangAfter !== undefined && answered >= sw.hangAfter) {
        hung = true;
        return;
      }
      let a: Answer;
      try {
        a = answerFor(ref, sw, kind, payload);
      } catch (e) {
        process.stderr.write(`stand-in: the reference failed: ${(e as Error).message}\n`);
        process.exit(3);
      }
      out(encodeAnswer(a));
      answered++;
      if (sw.dieAfter !== undefined && answered >= sw.dieAfter) process.exit(3);
    }
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    step();
  });
  process.stdin.on('end', () => {
    if (hung) return;
    // Bytes left over are a request the end of the input cut short.
    if (buf.length > 0 || skipping > 0) out(encodeFrame(STATUS.BAD));
    process.stdout.end(() => process.exit(0));
  });
}

main();
