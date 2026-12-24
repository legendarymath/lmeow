// The host: runs lmeow-check (or the stand-in) as a child process, feeds it
// every block the node connects or takes off on its best chain, and compares
// the two verdicts. It changes no rule of the node. It opens no network
// connection: the child is started from the command it is given.
//
// States:
//   stopped    not started
//   starting   child started, INIT and replay of the best chain under way
//   live       in step with the node, comparing each block
//   halted     a disagreement was found; nothing more is compared until a restart
//   down       the child died, did not answer in time, wrote bytes that are no
//              answer, answered BAD to a request the host made, or answered OVERFLOW
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Block, Bytes, Params } from '../core/index.ts';
import { blockId, checkAuxSwitchHeight, equal, genesisId, parseAuxPow, parseBlock, powHashOfWorkHeader, serializeBlock, toHex, workHeader } from '../core/index.ts';
import type { PrepareEntry } from './protocol.ts';
import { KIND, PROTOCOL_V2, STATUS, U64_MAX, codeName, decodeApply, decodeHelloAnswer, decodePrepareAnswer, encodeApply, encodeFrame, encodeInit } from './protocol.ts';
import { blockDigest, initDigest } from './digest.ts';
import { Reference } from './reference.ts';
import { osslVerifyEntry } from './verify-openssl.ts';

// ---- what the node tells the host ----

export interface WatchRecord {
  address: Bytes;
  balance: bigint;
  nonce: number;
  key: Bytes | undefined;
}

export type WatchEvent =
  // The node applied this block to its best chain. now: the clock its header check used, or null.
  | { kind: 'apply'; block: Block; now: number | null; subsidy: bigint; fees: bigint; released: bigint; burns: number; records: WatchRecord[] }
  // The node took this block off its best chain.
  | { kind: 'undo'; block: Block; burns: number }
  // The node refused this block, judged on the parent the events before it reached.
  | { kind: 'refuse'; block: Block; now: number | null; code: string };

// What the host reads from the node to replay its best chain.
export interface ChainSource {
  tipHeight(): number;
  idAt(height: number): Bytes | undefined;
  blockById(id: Bytes): Block | undefined;
  lowestBlock(): number;
}

export type Verdict = { status: 'ok'; blockId: string; d: string; height: number } | { status: 'refuse'; code: string; place: number | null };

export interface Finding {
  time: string;
  // disagreement and work-header are disagreements: they set the flag and stop the host.
  // lesser: both refused with different codes. bad-answer: the checker answered BAD to a
  // well formed request (the host also goes down with reason bad).
  kind: 'disagreement' | 'work-header' | 'lesser' | 'bad-answer';
  // replay: found while replaying the best chain, where the node's side is the reference.
  phase: 'live' | 'replay' | 'undo';
  // null when the request carried no block (bad-answer to INIT, UNDO or STATUS).
  height: number | null;
  blockId: string | null;
  node: Verdict | null;
  checker: Verdict | null;
  what: string;
  // Empty when the request carried no block.
  blockBytes: Bytes;
  // work-header: the 80 bytes the node computes and the 80 bytes the checker gave, as hex
  // (the node's is null when the node cannot form one for this header).
  nodeWorkHeader?: string | null;
  checkerWorkHeader?: string;
  // bad-answer: the kind of the request the checker answered BAD to.
  requestKind?: number;
}

export function isDisagreement(f: Finding): boolean {
  return f.kind === 'disagreement' || f.kind === 'work-header';
}

export interface HostOptions {
  params: Params;
  // Program and arguments. Nothing else is started.
  command: string[];
  source: ChainSource;
  // Time limit for one answer.
  timeoutMs?: number;
  // Start again after a fall, with this delay doubling up to maxRestartDelayMs. 0 or unset: no restart.
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  // How many recent blocks the host keeps the node's D of, for UNDO checks.
  window?: number;
}

export interface HostStatus {
  state: 'stopped' | 'starting' | 'live' | 'halted' | 'down';
  down: string | null;
  compared: number;
  agreed: number;
  lesser: number;
  skipped: number;
  height: number | null;
  restarts: number;
}

class CheckerDown extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

class Resync extends Error {}

// The down reason when the network has a switch height and the program does not speak protocol 2.
export const OLD_PROTOCOL = 'old-protocol';
export const OLD_PROTOCOL_MESSAGE =
  'This node has a merged mining switch height. The checker program does not speak protocol 2, so it cannot judge blocks from that height. Update the checker program. The host stopped it and does not start it again';

interface Frame {
  status: number;
  payload: Bytes;
}

// One child process and the byte protocol. One request at a time.
class Child {
  private proc: ChildProcess;
  private buf: Buffer = Buffer.alloc(0);
  private waiting: { resolve: (f: Frame) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  private dead: CheckerDown | null = null;
  private byHost = false;
  private readonly onDead: (e: CheckerDown) => void;

  // onDead: called when the child falls while no request is waiting for it.
  constructor(command: string[], onDead: (e: CheckerDown) => void) {
    this.onDead = onDead;
    this.proc = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc.on('error', (e) => this.fail(new CheckerDown('exited', `the checker could not run: ${e.message}`)));
    this.proc.on('exit', (code, signal) => this.fail(new CheckerDown('exited', `the checker stopped (code ${code}, signal ${signal})`)));
    this.proc.stdin!.on('error', () => this.fail(new CheckerDown('exited', 'the checker closed its input')));
    this.proc.stdout!.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.take();
    });
  }

  private take(): void {
    if (this.buf.length < 5) return;
    const status = this.buf[0];
    const len = this.buf.readUInt32LE(1);
    if (status > 3 || len > 64 * 1024 * 1024) return this.fail(new CheckerDown('garbled', `the checker wrote bytes that are no answer (status ${status})`));
    if (this.buf.length < 5 + len) return;
    const frame = { status, payload: new Uint8Array(this.buf.subarray(5, 5 + len)) };
    this.buf = this.buf.subarray(5 + len);
    const w = this.waiting;
    if (!w) return this.fail(new CheckerDown('garbled', 'the checker wrote an answer nobody asked for'));
    this.waiting = null;
    clearTimeout(w.timer);
    w.resolve(frame);
    if (this.buf.length > 0) this.fail(new CheckerDown('garbled', 'the checker wrote more than one answer'));
  }

  private fail(e: CheckerDown): void {
    if (this.dead) return;
    this.dead = e;
    const w = this.waiting;
    this.waiting = null;
    if (w) {
      clearTimeout(w.timer);
      w.reject(e);
    } else if (!this.byHost) {
      this.onDead(e);
    }
    this.kill();
  }

  request(kind: number, payload: Bytes, timeoutMs: number): Promise<Frame> {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new CheckerDown('timeout', `the checker gave no answer within ${timeoutMs} ms`)), timeoutMs);
      this.waiting = { resolve, reject, timer };
      this.proc.stdin!.write(encodeFrame(kind, payload));
    });
  }

  kill(): void {
    this.byHost = true;
    try {
      this.proc.stdin?.destroy();
      this.proc.stdout?.destroy();
      if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }
}

interface Link {
  id: Bytes;
  height: number;
  d: Bytes;
}

const hex = toHex;

// The bytes of a block as the checker gets them. A proof read from the store as null is no
// proof. For a block without a proof these are the bytes of launch day.
function wireBytes(block: Block): Bytes {
  const proof = block.auxpow ?? null;
  return serializeBlock(proof ? block : { header: block.header, txs: block.txs });
}

function verdictOf(f: Frame): Verdict {
  if (f.status === STATUS.OK) {
    return { status: 'ok', blockId: hex(f.payload.subarray(0, 32)), d: hex(f.payload.subarray(32, 64)), height: Number(new DataView(f.payload.buffer, f.payload.byteOffset).getBigUint64(64, true)) };
  }
  const place = new DataView(f.payload.buffer, f.payload.byteOffset).getUint32(1, true);
  return { status: 'refuse', code: codeName(f.payload[0]) ?? `unknown-${f.payload[0]}`, place: place === 0xffffffff ? null : place };
}

export class CheckerHost extends EventEmitter {
  private readonly opts: Required<Omit<HostOptions, 'restartDelayMs' | 'maxRestartDelayMs'>> & { restartDelayMs: number; maxRestartDelayMs: number };
  private child: Child | null = null;
  private stateValue: HostStatus['state'] = 'stopped';
  private downReason: string | null = null;
  private chain: Link[] = [];
  private usedBurns = 0n;
  private work: Promise<void> = Promise.resolve();
  private counts = { compared: 0, agreed: 0, lesser: 0, skipped: 0, restarts: 0 };
  private restartTimer: NodeJS.Timeout | null = null;
  private restartDelay: number;
  private stopped = false;
  private generation = 0;

  constructor(opts: HostOptions) {
    super();
    if (!Array.isArray(opts.command) || opts.command.length === 0 || opts.command.some((c) => typeof c !== 'string')) {
      throw new Error('the checker command must be a list of strings: the program and its arguments');
    }
    // A bad switch height is a fault of the setup. The host refuses to be made, before any
    // program starts, so the fault never becomes a verdict on a block.
    checkAuxSwitchHeight(opts.params);
    this.opts = {
      params: opts.params,
      command: opts.command,
      source: opts.source,
      timeoutMs: opts.timeoutMs ?? 60_000,
      restartDelayMs: opts.restartDelayMs ?? 0,
      maxRestartDelayMs: opts.maxRestartDelayMs ?? 300_000,
      window: opts.window ?? 2000,
    };
    this.restartDelay = this.opts.restartDelayMs;
  }

  status(): HostStatus {
    const tip = this.chain[this.chain.length - 1];
    return { state: this.stateValue, down: this.downReason, ...this.counts, height: tip ? tip.height : null };
  }

  get state(): HostStatus['state'] {
    return this.stateValue;
  }

  // The pid of the running child, for tests that kill it.
  childPid(): number | undefined {
    return this.child?.pid;
  }

  // Starts the child, sends INIT and replays the node's best chain. Resolves when live (or down, or halted).
  start(): Promise<void> {
    this.stopped = false;
    return this.run(() => this.startNow());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.generation++;
    this.child?.kill();
    this.child = null;
    this.stateValue = 'stopped';
    await this.idle();
  }

  // Resolves when all queued work is done.
  async idle(): Promise<void> {
    let w: Promise<void>;
    do {
      w = this.work;
      await w;
    } while (w !== this.work);
  }

  // Called by the node, inside its own call. Only queues; never throws, never waits.
  batch(events: WatchEvent[], rolledBack: boolean): void {
    try {
      if (this.stateValue !== 'live' && this.stateValue !== 'starting') return;
      const gen = this.generation;
      void this.run(async () => {
        if (gen !== this.generation || this.stateValue !== 'live') return;
        await this.handleBatch(events, rolledBack);
      });
    } catch {
      // The node must never see an error from here.
    }
  }

  // All work runs one piece at a time, in the order it was queued.
  private run(fn: () => Promise<void>): Promise<void> {
    const p = this.work.then(fn).catch((e: unknown) => this.onError(e));
    this.work = p;
    return p;
  }

  private async onError(e: unknown): Promise<void> {
    if (e instanceof Resync) {
      // The host lost step with the node: start the child again and replay.
      await this.startNow();
      return;
    }
    if (e instanceof CheckerDown) {
      this.goDown(e.reason, e.message);
      return;
    }
    this.goDown('host-error', (e as Error).message);
  }

  private goDown(reason: string, message: string): void {
    this.child?.kill();
    this.child = null;
    this.generation++;
    this.stateValue = 'down';
    this.downReason = reason;
    this.emit('down', { reason, message });
    // A program of the wrong protocol stays wrong. Starting it again would not help.
    if (reason === OLD_PROTOCOL) return;
    if (this.opts.restartDelayMs > 0 && !this.stopped) {
      const delay = this.restartDelay;
      this.restartDelay = Math.min(this.restartDelay * 2, this.opts.maxRestartDelayMs);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.stopped) return;
        this.counts.restarts++;
        void this.run(() => this.startNow());
      }, delay);
    }
  }

  private async ask(kind: number, payload: Bytes = new Uint8Array(0)): Promise<Frame> {
    if (!this.child) throw new CheckerDown('exited', 'no checker is running');
    const f = await this.child.request(kind, payload, this.opts.timeoutMs);
    if (f.status === STATUS.BAD) {
      this.recordBad(kind, payload);
      throw new CheckerDown('bad', `the checker answered BAD to a ${kind} request the host made`);
    }
    if (f.status === STATUS.OVERFLOW) {
      if (kind !== KIND.APPLY) throw new CheckerDown('garbled', 'OVERFLOW to a request that is not APPLY');
      throw new CheckerDown('overflow', 'the checker answered OVERFLOW, so it cannot judge this block');
    }
    const want: Record<number, number[]> = {
      [KIND.INIT]: [64, -1],
      [KIND.PREPARE]: [-2, 5],
      [KIND.APPLY]: [72, 5],
      [KIND.UNDO]: [72, 5],
      [KIND.STATUS]: [96, -1],
      [KIND.HELLO]: [4, -1],
    };
    const [okLen, refuseLen] = want[kind];
    const len = f.status === STATUS.OK ? okLen : refuseLen;
    if (len === -1 || (len >= 0 && f.payload.length !== len) || (len === -2 && f.payload.length < 84)) {
      throw new CheckerDown('garbled', `the checker answered status ${f.status} with ${f.payload.length} bytes to a ${kind} request`);
    }
    return f;
  }

  private async startNow(): Promise<void> {
    const gen = ++this.generation;
    this.child?.kill();
    this.child = null;
    this.stateValue = 'starting';
    this.downReason = null;
    this.chain = [];
    try {
      // The best chain as it is now, read before anything waits, so batches
      // the node queues from here on come after it.
      const ids = this.snapshot();
      const child: Child = new Child(this.opts.command, (e) => {
        // The child fell between requests. Requests in flight report it themselves.
        if (this.child === child && this.stateValue === 'live') this.goDown(e.reason, e.message);
      });
      this.child = child;
      await this.replay(ids, gen);
      if (gen !== this.generation) return;
      if (this.stateValue === 'starting') {
        this.stateValue = 'live';
        this.restartDelay = this.opts.restartDelayMs;
        this.emit('ok', { height: this.tip().height });
      }
    } catch (e) {
      if (gen !== this.generation) return;
      if (e instanceof CheckerDown) this.goDown(e.reason, e.message);
      else this.goDown('host-error', (e as Error).message);
    }
  }

  private snapshot(): Bytes[] {
    const src = this.opts.source;
    const tip = src.tipHeight();
    if (tip >= 1 && src.lowestBlock() > 1) {
      throw new CheckerDown('pruned', `this node pruned its blocks below height ${src.lowestBlock()}, so the checker cannot replay the chain`);
    }
    const ids: Bytes[] = [];
    for (let h = 1; h <= tip; h++) ids.push(src.idAt(h)!);
    return ids;
  }

  // INIT, then every block of the node's best chain. The node's verdict here
  // comes from the reference, which runs the node's own functions in memory,
  // because the node's store only holds the ledger at its tip.
  private async replay(ids: Bytes[], gen: number): Promise<void> {
    const p = this.opts.params;
    // With a switch height the host speaks protocol 2 and asks first. Without one it sends
    // exactly the bytes of launch day, so the program of launch day stays in use.
    if (p.auxSwitchHeight !== null) await this.hello();
    const init = encodeInit(p);
    const f = await this.ask(KIND.INIT, init);
    if (f.status !== STATUS.OK || !equal(f.payload.subarray(0, 32), genesisId(p)) || !equal(f.payload.subarray(32, 64), initDigest(init))) {
      throw new CheckerDown('garbled', 'the checker gave another first block id or D0 for INIT');
    }
    this.chain = [{ id: genesisId(p), height: 0, d: initDigest(init) }];
    this.usedBurns = 0n;
    const src = this.opts.source;
    const ref = new Reference(p);
    ref.handle(KIND.INIT, init);
    for (const id of ids) {
      if (gen !== this.generation) return;
      const block = src.blockById(id);
      if (!block) throw new CheckerDown('pruned', `block ${hex(id)} is not in the node's store`);
      const bytes = wireBytes(block);
      const prep = await this.prepare(block, bytes, 'replay');
      if (!prep) return;
      const { answers, powHash, refused } = prep;
      const req = encodeApply(U64_MAX, powHash, answers, bytes);
      let expected;
      try {
        expected = ref.handle(KIND.APPLY, req);
      } catch (e) {
        // The OpenSSL answers differ from the node's own signature check.
        this.record('disagreement', 'replay', block, { status: 'ok', blockId: hex(id), d: '', height: block.header.height }, { status: 'refuse', code: 'none', place: null }, `the node's signature check and OpenSSL differ: ${(e as Error).message}`);
        this.halt();
        return;
      }
      if (expected.status !== STATUS.OK) throw new Error(`the node's best chain holds block ${hex(id)} that its own rules refuse`);
      const node = verdictOf(expected);
      const got = refused ?? verdictOf(await this.ask(KIND.APPLY, req));
      this.counts.compared++;
      if (!this.sameOk(node, got)) {
        this.record('disagreement', 'replay', block, node, got, got.status === 'ok' ? 'the checker gives another result for a block the node accepted' : 'the checker refuses a block the node accepted');
        this.halt();
        return;
      }
      this.counts.agreed++;
      this.push({ id, height: block.header.height, d: Buffer.from(node.status === 'ok' ? node.d : '', 'hex') });
    }
    const st = ref.handle(KIND.STATUS, new Uint8Array(0));
    this.usedBurns = new DataView(st.payload.buffer, st.payload.byteOffset).getBigUint64(8 + 32 + 32 + 16, true);
  }

  // HELLO. A program of protocol 1 answers BAD to it, as to any kind it does not know.
  private async hello(): Promise<void> {
    if (!this.child) throw new CheckerDown('exited', 'no checker is running');
    const f = await this.child.request(KIND.HELLO, new Uint8Array(0), this.opts.timeoutMs);
    if (f.status === STATUS.BAD) throw new CheckerDown(OLD_PROTOCOL, OLD_PROTOCOL_MESSAGE);
    const v = f.status === STATUS.OK ? decodeHelloAnswer(f.payload) : null;
    if (v === null) throw new CheckerDown('garbled', `the checker answered HELLO with status ${f.status} and ${f.payload.length} bytes`);
    if (v !== PROTOCOL_V2) throw new CheckerDown(OLD_PROTOCOL, `The checker program speaks protocol ${v} and this host speaks protocol ${PROTOCOL_V2}. The host stopped it and does not start it again`);
  }

  private halt(): void {
    this.stateValue = 'halted';
    this.generation++;
    this.child?.kill();
    this.child = null;
  }

  private push(l: Link): void {
    this.chain.push(l);
    if (this.chain.length > this.opts.window) this.chain.splice(0, this.chain.length - this.opts.window);
  }

  private sameOk(a: Verdict, b: Verdict): boolean {
    return a.status === 'ok' && b.status === 'ok' && a.blockId === b.blockId && a.d === b.d && a.height === b.height;
  }

  // PREPARE, the signature checks with OpenSSL, and the puzzle hash the node's way.
  // The work header the checker gives must be the one the node computes, else
  // that is a disagreement: the host records it, stops, and this returns null.
  private async prepare(block: Block, bytes: Bytes, phase: Finding['phase']): Promise<{ answers: number[]; powHash: Bytes; refused: Verdict | null } | null> {
    const f = await this.ask(KIND.PREPARE, bytes);
    if (f.status === STATUS.REFUSE) return { answers: [], powHash: new Uint8Array(32), refused: verdictOf(f) };
    let entries: PrepareEntry[];
    let wh: Bytes;
    try {
      const p = decodePrepareAnswer(f.payload);
      entries = p.entries;
      wh = p.workHeader;
    } catch {
      throw new CheckerDown('garbled', 'the checker wrote a PREPARE answer that cannot be read');
    }
    let own: Bytes | null = null;
    try {
      // A merge mined block: the work is in the parent header of its proof (protocol 2).
      // A store column without a proof may read as null. That is a block without a proof.
      const proof = block.auxpow ?? null;
      own = proof ? parseAuxPow(proof).parentHeader : workHeader(block.header);
    } catch {
      // The node cannot form a work header for this header (time or nonce over 2^32, difficulty 0),
      // or the proof does not parse.
    }
    if (!own || !equal(own, wh)) {
      this.emitFinding({
        time: new Date().toISOString(),
        kind: 'work-header',
        phase,
        height: block.header.height,
        blockId: hex(blockId(block.header)),
        node: null,
        checker: null,
        what: own ? 'the checker gives another work header than the node computes' : 'the checker gives a work header for a header the node cannot form one for',
        blockBytes: bytes,
        nodeWorkHeader: own ? hex(own) : null,
        checkerWorkHeader: hex(wh),
      });
      this.halt();
      return null;
    }
    const answers = entries.map((e) => (osslVerifyEntry(e.scheme, e.key, e.message, e.signature) ? 1 : 0));
    const powHash: Bytes = this.opts.params.pow === 'scrypt' ? powHashOfWorkHeader(this.opts.params, own) : new Uint8Array(32);
    return { answers, powHash, refused: null };
  }

  private tip(): Link {
    return this.chain[this.chain.length - 1];
  }

  private async handleBatch(events: WatchEvent[], rolledBack: boolean): Promise<void> {
    // What to restore when the node rolled the batch back: blocks applied here and blocks undone here.
    const applied: Link[] = [];
    const undone: { link: Link; block: Block; burns: number }[] = [];
    for (const ev of events) {
      if (this.stateValue !== 'live') return;
      if (ev.kind === 'apply') {
        const link = await this.applyLive(ev);
        if (!link) return;
        applied.push(link);
      } else if (ev.kind === 'undo') {
        const link = this.tip();
        await this.undoOne(ev.block, ev.burns);
        undone.push({ link, block: ev.block, burns: ev.burns });
      } else {
        await this.refuseLive(ev);
      }
    }
    if (!rolledBack || this.stateValue !== 'live') return;
    // The node rolled back: take our applied blocks off and put the undone ones back.
    for (let i = applied.length - 1; i >= 0; i--) {
      const b = events.find((e): e is Extract<WatchEvent, { kind: 'apply' }> => e.kind === 'apply' && equal(blockId(e.block.header), applied[i].id))!;
      await this.undoOne(b.block, b.burns);
    }
    for (let i = undone.length - 1; i >= 0; i--) {
      const u = undone[i];
      const bytes = wireBytes(u.block);
      const prep = await this.prepare(u.block, bytes, 'undo');
      if (!prep) return;
      const { answers, powHash, refused } = prep;
      const got = refused ?? verdictOf(await this.ask(KIND.APPLY, encodeApply(U64_MAX, powHash, answers, bytes)));
      const node: Verdict = { status: 'ok', blockId: hex(u.link.id), d: hex(u.link.d), height: u.link.height };
      if (!this.sameOk(node, got)) {
        this.record('disagreement', 'undo', u.block, node, got, 'putting a block back after the node rolled back gave another result');
        this.halt();
        return;
      }
      this.push(u.link);
      this.usedBurns += BigInt(u.burns);
    }
  }

  private async applyLive(ev: Extract<WatchEvent, { kind: 'apply' }>): Promise<Link | null> {
    const block = ev.block;
    const parent = this.tip();
    if (!equal(block.header.prevId, parent.id)) throw new Resync();
    const usedBurns = this.usedBurns + BigInt(ev.burns);
    const recs = new Map(ev.records.map((r) => [hex(r.address), r]));
    const view = (a: Bytes) => {
      const r = recs.get(hex(a));
      if (!r) throw new Error(`the node gave no record for ${hex(a)}`);
      return r;
    };
    const d = blockDigest(parent.d, block, { subsidy: ev.subsidy, fees: ev.fees, released: ev.released, usedBurns }, {
      balance: (a) => view(a).balance,
      number: (a) => BigInt(view(a).nonce),
      storedKey: (a) => view(a).key,
    });
    const id = blockId(block.header);
    const node: Verdict = { status: 'ok', blockId: hex(id), d: hex(d), height: block.header.height };
    const bytes = wireBytes(block);
    const prep = await this.prepare(block, bytes, 'live');
    if (!prep) return null;
    const { answers, powHash, refused } = prep;
    const now = ev.now === null ? U64_MAX : BigInt(ev.now);
    const got = refused ?? verdictOf(await this.ask(KIND.APPLY, encodeApply(now, powHash, answers, bytes)));
    this.counts.compared++;
    if (!this.sameOk(node, got)) {
      const what =
        got.status === 'refuse'
          ? `the node accepted the block and the checker refused it with ${got.code}`
          : got.d !== node.d
            ? 'both accepted the block but the ledgers after it differ (D)'
            : 'both accepted the block but the block id or height differ';
      this.record('disagreement', 'live', block, node, got, what);
      this.halt();
      return null;
    }
    this.counts.agreed++;
    const link = { id, height: block.header.height, d };
    this.push(link);
    this.usedBurns = usedBurns;
    this.emit('agree', { height: link.height });
    return link;
  }

  private async undoOne(block: Block, burns: number): Promise<void> {
    const id = blockId(block.header);
    const tip = this.tip();
    if (!equal(tip.id, id) || this.chain.length < 2) throw new Resync();
    const parent = this.chain[this.chain.length - 2];
    const f = await this.ask(KIND.UNDO);
    const got = verdictOf(f);
    const node: Verdict = { status: 'ok', blockId: hex(parent.id), d: hex(parent.d), height: parent.height };
    if (!this.sameOk(node, got)) {
      this.record('disagreement', 'undo', block, node, got, 'after UNDO the checker names another tip or D than the node had before the block');
      this.halt();
      return;
    }
    this.chain.pop();
    this.usedBurns -= BigInt(burns);
  }

  private async refuseLive(ev: Extract<WatchEvent, { kind: 'refuse' }>): Promise<void> {
    const block = ev.block;
    if (!equal(block.header.prevId, this.tip().id)) {
      this.counts.skipped++;
      return;
    }
    const bytes = wireBytes(block);
    const node: Verdict = { status: 'refuse', code: ev.code, place: null };
    const prep = await this.prepare(block, bytes, 'live');
    if (!prep) return;
    const { answers, powHash, refused } = prep;
    const now = ev.now === null ? U64_MAX : BigInt(ev.now);
    const got = refused ?? verdictOf(await this.ask(KIND.APPLY, encodeApply(now, powHash, answers, bytes)));
    this.counts.compared++;
    if (got.status === 'ok') {
      this.record('disagreement', 'live', block, node, got, `the node refused the block with ${ev.code} and the checker accepted it`);
      this.halt();
      return;
    }
    if (got.code !== ev.code) {
      this.counts.lesser++;
      this.record('lesser', 'live', block, node, got, `both refused the block, the node with ${ev.code}, the checker with ${got.code}`);
      return;
    }
    this.counts.agreed++;
    this.emit('agree', { height: block.header.height });
  }

  private record(kind: 'disagreement' | 'lesser', phase: Finding['phase'], block: Block, node: Verdict, checker: Verdict, what: string): void {
    this.emitFinding({
      time: new Date().toISOString(),
      kind,
      phase,
      height: block.header.height,
      blockId: hex(blockId(block.header)),
      node,
      checker,
      what,
      blockBytes: wireBytes(block),
    });
  }

  // A BAD answer to a request the host made: the two sides read the protocol's bytes differently.
  private recordBad(kind: number, payload: Bytes): void {
    let bytes: Bytes = new Uint8Array(0);
    if (kind === KIND.PREPARE) bytes = payload;
    else if (kind === KIND.APPLY) bytes = decodeApply(payload)?.block ?? new Uint8Array(0);
    let height: number | null = null;
    let id: string | null = null;
    try {
      if (bytes.length) {
        const b = parseBlock(bytes);
        height = b.header.height;
        id = hex(blockId(b.header));
      }
    } catch {
      // Not a block the node can read; keep the bytes anyway.
    }
    this.emitFinding({
      time: new Date().toISOString(),
      kind: 'bad-answer',
      phase: this.stateValue === 'starting' ? 'replay' : 'live',
      height,
      blockId: id,
      node: null,
      checker: null,
      what: `the checker answered BAD to a well formed request of kind ${kind}`,
      blockBytes: bytes,
      requestKind: kind,
    });
  }

  private emitFinding(f: Finding): void {
    this.emit(f.kind === 'lesser' ? 'lesser' : f.kind === 'bad-answer' ? 'bad-answer' : 'disagreement', f);
  }
}
