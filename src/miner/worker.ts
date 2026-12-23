import { parentPort } from 'node:worker_threads';
import { getParams, powHashOfWorkHeader } from '../core/index.ts';
import type { Bytes, NetworkName, Params } from '../core/index.ts';
import { NONCE_OFFSET, TIME_OFFSET, WORK_BYTES, meetsTarget } from './work.ts';

export interface JobMessage {
  type: 'job';
  gen: number;
  network: NetworkName;
  work: Bytes;
  target: Bytes;
  start: number;
  end: number;
  // How far ahead of this computer's clock the time field may be moved.
  maxAhead: number;
}

export type ToWorker = JobMessage | { type: 'idle' };

export type FromWorker =
  | { type: 'found'; gen: number; nonce: number; time: number; hash: Bytes }
  | { type: 'exhausted'; gen: number }
  | { type: 'hashes'; count: number }
  | { type: 'error'; message: string };

interface Work {
  gen: number;
  params: Params;
  original: Bytes;
  work: Bytes;
  view: DataView;
  target: Bytes;
  nonce: number;
  start: number;
  end: number;
  maxAhead: number;
}

const port = parentPort;
if (!port) throw new Error('worker.ts must run inside a worker thread');

const SLICE_MS = 50;
const REPORT_MS = 1000;

let work: Work | null = null;
let scheduled = false;
let unreported = 0;
let lastReport = performance.now();

function sameWork(a: Bytes, b: Bytes): boolean {
  for (let i = 0; i < NONCE_OFFSET; i++) if (a[i] !== b[i]) return false;
  return true;
}

function report(force: boolean): void {
  const now = performance.now();
  if (unreported > 0 && (force || now - lastReport >= REPORT_MS)) {
    port!.postMessage({ type: 'hashes', count: unreported } satisfies FromWorker);
    unreported = 0;
    lastReport = now;
  }
}

// The nonce range is used up: move the time field one second forward if the
// clock allows it and go through the range again, otherwise ask for new work.
function rollTime(w: Work): boolean {
  const next = w.view.getUint32(TIME_OFFSET, true) + 1;
  if (next >= 2 ** 32 || next > Math.floor(Date.now() / 1000) + w.maxAhead) return false;
  w.view.setUint32(TIME_OFFSET, next, true);
  w.nonce = w.start;
  return true;
}

function step(): void {
  scheduled = false;
  const w = work;
  if (!w) return;
  const deadline = performance.now() + SLICE_MS;
  do {
    w.view.setUint32(NONCE_OFFSET, w.nonce, true);
    const hash = powHashOfWorkHeader(w.params, w.work);
    unreported++;
    if (meetsTarget(hash, w.target)) {
      port!.postMessage({ type: 'found', gen: w.gen, nonce: w.nonce, time: w.view.getUint32(TIME_OFFSET, true), hash } satisfies FromWorker);
    }
    w.nonce++;
    if (w.nonce >= w.end && !rollTime(w)) {
      work = null;
      port!.postMessage({ type: 'exhausted', gen: w.gen } satisfies FromWorker);
      break;
    }
  } while (performance.now() < deadline);
  report(work === null);
  if (work) {
    scheduled = true;
    setImmediate(step);
  }
}

port.on('message', (m: ToWorker) => {
  if (m.type === 'idle') {
    work = null;
    report(true);
    return;
  }
  if (m.work.length !== WORK_BYTES) {
    port.postMessage({ type: 'error', message: `work header is ${m.work.length} bytes` } satisfies FromWorker);
    return;
  }
  const prev = work;
  // A pool changes share difficulty by sending a new job over the same header. Keeping the
  // position, rolled time included, stops the thread from sending the same nonces again.
  const resume = prev !== null && prev.start === m.start && prev.end === m.end && sameWork(prev.original, m.work);
  const current = resume ? prev.work.slice() : m.work.slice();
  work = {
    gen: m.gen,
    params: getParams(m.network),
    original: m.work.slice(),
    work: current,
    view: new DataView(current.buffer, current.byteOffset, current.byteLength),
    target: m.target,
    nonce: resume ? prev.nonce : m.start,
    start: m.start,
    end: m.end,
    maxAhead: m.maxAhead,
  };
  if (!scheduled) {
    scheduled = true;
    setImmediate(step);
  }
});
