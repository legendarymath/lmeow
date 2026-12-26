import { minedSupplyAt, maxSupply } from '../core/index.ts';
import type { MonitorConfig } from './config.ts';
import { AlertStore } from './alerts.ts';
import { EventStream, getJson } from './client.ts';
import type { SseEvent } from './client.ts';
import { readBlock, readStatus } from './shapes.ts';
import type { BlockInfo, NodeStatus } from './shapes.ts';

export interface NodeView {
  name: string;
  url: string;
  status: NodeStatus | null;
  lastOk: number | null;
  failures: number;
  error: string | null;
  polledAt: number;
  alarmEventAt: number | null;
  stream: EventStream | null;
}

export interface Snapshot {
  now: number;
  network: string;
  targetBlockTime: number;
  nodes: NodeView[];
  primary: NodeView | null;
  tip: BlockInfo | null;
  avgBlockTime: number | null;
  lastCheckpointHeight: number | null;
  checkpointsEnd: number;
}

export interface WatcherOptions {
  store: AlertStore;
  now?: () => number;
  events?: boolean;
}

// How many blocks the explorer's own node may trail the best node before the explorer leaves it.
const EXPLORER_LAG = 2;

export class Watcher {
  readonly cfg: MonitorConfig;
  readonly store: AlertStore;
  readonly now: () => number;
  readonly nodes: NodeView[];
  private readonly useEvents: boolean;
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;

  private headers = new Map<number, BlockInfo>();
  private headerNode: string | null = null;
  private primaryName: string | null = null;
  private hashSamples: { t: number; v: number }[] = [];
  private reorgMarks = new Map<string, number | null>();
  private lastTipHeight: number | null = null;

  constructor(cfg: MonitorConfig, opts: WatcherOptions) {
    this.cfg = cfg;
    this.store = opts.store;
    this.now = opts.now ?? (() => Date.now() / 1000);
    this.useEvents = opts.events ?? true;
    this.nodes = cfg.nodes.map((n) => ({
      name: n.name,
      url: n.url,
      status: null,
      lastOk: null,
      failures: 0,
      error: null,
      polledAt: 0,
      alarmEventAt: null,
      stream: null,
    }));
  }

  start(): void {
    if (this.useEvents) this.startEvents();
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.cfg.thresholds.pollSeconds * 1000);
  }

  startEvents(retryMs = 5000): void {
    for (const n of this.nodes) {
      n.stream = new EventStream(`${n.url}/events`, (e) => this.onEvent(n, e), retryMs);
      n.stream.start();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const n of this.nodes) n.stream?.stop();
    if (this.ticking) await this.ticking;
  }

  tick(): Promise<void> {
    if (!this.ticking) {
      this.ticking = this.runTick().finally(() => {
        this.ticking = null;
      });
    }
    return this.ticking;
  }

  primary(): NodeView | null {
    return this.nodes.find((n) => n.name === this.primaryName && n.status) ?? null;
  }

  // The node the explorer asks. The primary is the node with the highest block, and that can be
  // a far node behind a doorway that answers status and blocks only. Asked for a transaction or
  // an address, such a doorway says 404 and the explorer showed "Not found" for real payments.
  // The first node of the settings is the one next to the monitor, with every answer. The
  // explorer keeps to it while it is up and at most EXPLORER_LAG blocks behind the best node.
  explorerNode(): NodeView | null {
    const primary = this.primary();
    const first = this.nodes[0];
    if (!primary?.status) return primary;
    if (first?.status && first.status.height + EXPLORER_LAG >= primary.status.height) return first;
    return primary;
  }

  snapshot(): Snapshot {
    const primary = this.primary();
    const tipHeight = primary?.status?.height;
    const tip = tipHeight !== undefined ? this.headers.get(tipHeight) ?? null : null;
    return {
      now: this.now(),
      network: this.cfg.network,
      targetBlockTime: this.cfg.params.targetBlockTime,
      nodes: this.nodes,
      primary,
      tip: tip && tip.id === primary?.status?.tipId ? tip : null,
      avgBlockTime: this.avgBlockTime(),
      lastCheckpointHeight: this.bestCheckpointHeight(),
      checkpointsEnd: this.cfg.params.checkpointEndHeight,
    };
  }

  onEvent(node: NodeView, e: SseEvent): void {
    const data = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>;
    if (e.event === 'reorg') {
      const depth = Number(data.depth);
      if (Number.isFinite(depth)) this.noteReorg(depth, node.name);
    } else if (e.event === 'reorg-refused') {
      this.noteRefused(Number(data.depth), String(data.reason ?? ''), node.name);
    } else if (e.event === 'alarm') {
      node.alarmEventAt = this.now();
      this.raiseAlarm(node, String(data.reason ?? 'conflicting checkpoints'));
    } else if (e.event === 'checker-disagreement') {
      this.raiseCheckerDisagreement(node, `at height ${String(data.height ?? '?')}: ${String(data.what ?? 'the two checkers gave different verdicts')}`);
    } else if (e.event === 'checker-down') {
      this.raiseCheckerDown(node, String(data.reason ?? 'unknown'));
    }
  }

  private async runTick(): Promise<void> {
    const t = this.cfg.thresholds;
    const startedAt = this.now();
    await Promise.all(
      this.nodes.map(async (n) => {
        try {
          n.status = readStatus(await getJson(`${n.url}/status`, t.requestTimeoutMs));
          n.lastOk = this.now();
          n.failures = 0;
          n.error = null;
        } catch (err) {
          n.status = null;
          n.failures++;
          n.error = (err as Error).message;
        }
        n.polledAt = startedAt;
      }),
    );

    for (const n of this.nodes) this.checkNode(n);

    const up = this.nodes.filter((n) => n.status);
    if (up.length === 0) {
      this.primaryName = null;
      return;
    }
    const best = up.reduce((a, b) => (b.status!.height > a.status!.height ? b : a));
    const current = up.find((n) => n.name === this.primaryName);
    this.primaryName = current && current.status!.height >= best.status!.height ? current.name : best.name;
    const primary = this.primary()!;
    const status = primary.status!;

    let headersOk = false;
    try {
      await this.updateHeaders(primary);
      headersOk = true;
    } catch (err) {
      primary.error = `could not read blocks: ${(err as Error).message}`;
    }

    if (this.lastTipHeight === null || status.height !== this.lastTipHeight) {
      for (const [k, v] of this.reorgMarks) if (v === null) this.reorgMarks.set(k, status.height);
    }
    this.lastTipHeight = status.height;

    this.checkCheckpoints(status.height);
    this.checkReorgQuiet(status.height);
    await this.checkFork(up);
    this.checkHashrate(status);
    if (headersOk) {
      this.checkBlockTime();
      this.checkStall();
    }
    this.checkSupply(primary);
  }

  private checkNode(n: NodeView): void {
    const t = this.cfg.thresholds;
    if (!n.status) {
      if (n.failures >= t.unreachableAfterFailures) {
        this.store.raise(`down:${n.name}`, {
          severity: 'critical',
          title: `${n.name} at ${n.url} cannot be reached.`,
          action: 'Check that the node program is still running on that computer and restart it if it stopped.',
        });
      }
      return;
    }
    this.store.resolve(`down:${n.name}`, `${n.name} answers again.`);
    if (n.status.alarm) {
      this.raiseAlarm(n, n.status.alarm);
    } else if (n.alarmEventAt === null || n.polledAt > n.alarmEventAt) {
      n.alarmEventAt = null;
      this.store.resolve(`alarm:${n.name}`, `${n.name} no longer reports conflicting checkpoints.`);
    }
    const c = n.status.checker;
    if (c?.disagreement) this.raiseCheckerDisagreement(n, c.disagreement);
    else this.store.resolve(`checker-disagreement:${n.name}`, `${n.name} no longer reports a checker disagreement.`);
    if (c && c.state === 'down') this.raiseCheckerDown(n, c.down ?? 'unknown');
    else this.store.resolve(`checker-down:${n.name}`, `The second checker of ${n.name} runs again.`);
  }

  private raiseCheckerDisagreement(n: NodeView, what: string): void {
    this.store.raise(`checker-disagreement:${n.name}`, {
      severity: 'critical',
      title: `The second checker of ${n.name} disagrees with the node ${what}. The node goes on with its own rules.`,
      action:
        'Do not trust new blocks blindly. Send the record in checker-findings.jsonl and the saved block from the node\'s data folder to the developers. ' +
        'Clear the flag with --clear-checker only after the case is understood.',
    });
  }

  private raiseCheckerDown(n: NodeView, reason: string): void {
    this.store.raise(`checker-down:${n.name}`, {
      severity: 'warning',
      title: `The second checker of ${n.name} is not running (${reason}). The node works as before, but no second opinion is taken.`,
      action: 'Look at the node log for the checker lines. The node starts the checker again by itself. If it keeps falling, check the checker program.',
    });
  }

  private raiseAlarm(n: NodeView, reason: string): void {
    this.store.raise(`alarm:${n.name}`, {
      severity: 'critical',
      title: `${n.name} has seen two signed checkpoints for the same height and has stopped accepting reorgs. The node says: ${reason}`,
      action: 'The checkpoint key may be leaked or misused. Stop the checkpoint signer and check which checkpoint is the real one before doing anything else.',
    });
  }

  private noteReorg(depth: number, nodeName: string): void {
    if (depth <= this.cfg.thresholds.reorgDepthAlert) return;
    this.reorgMarks.set('reorg-deep', this.lastTipHeight);
    this.store.raise('reorg-deep', {
      severity: 'warning',
      title: `${nodeName} replaced its last ${depth} blocks with a different chain.`,
      action: 'Someone may be trying to rewrite recent history. Ask anyone who received coins in those blocks to wait for more confirmations, and watch the mining power line.',
    });
  }

  private noteRefused(depth: number, reason: string, nodeName: string): void {
    this.reorgMarks.set('reorg-refused', this.lastTipHeight);
    const size = Number.isFinite(depth) ? `${depth} blocks` : 'too many blocks';
    this.store.raise('reorg-refused', {
      severity: 'critical',
      title: `${nodeName} refused a competing chain that would have rewritten ${size}.${reason ? ` The node says: ${reason}` : ''}`,
      action: 'This looks like an attempt to rewrite history. Keep the checkpoint signer running and check that every node still agrees on the latest block.',
    });
  }

  private checkReorgQuiet(height: number): void {
    const quiet = this.cfg.thresholds.reorgQuietBlocks;
    for (const [key, mark] of this.reorgMarks) {
      if (mark !== null && height - mark >= quiet) {
        this.reorgMarks.delete(key);
        this.store.resolve(key, key === 'reorg-deep' ? `No deep reorg in the last ${quiet} blocks.` : `No refused chain in the last ${quiet} blocks.`);
      }
    }
  }

  private async updateHeaders(node: NodeView): Promise<void> {
    const status = node.status!;
    const t = this.cfg.thresholds;
    if (this.headerNode !== node.name) {
      this.headers.clear();
      this.headerNode = node.name;
    }
    const tipH = status.height;
    const fetchBlock = async (h: number) => readBlock(await getJson(`${node.url}/block/${h}`, t.requestTimeoutMs));

    let child = this.headers.get(tipH);
    let replaced = 0;
    if (!child || child.id !== status.tipId) {
      if (child) replaced++;
      child = await fetchBlock(tipH);
      this.headers.set(tipH, child);
    }
    for (const h of [...this.headers.keys()]) if (h > tipH) this.headers.delete(h);
    const floor = Math.max(0, tipH - t.blockTimeWindow);
    for (let h = tipH - 1; h >= floor; h--) {
      const cached = this.headers.get(h);
      if (cached && cached.id === child.prevId) break;
      if (cached) replaced++;
      child = await fetchBlock(h);
      this.headers.set(h, child);
    }
    for (const h of [...this.headers.keys()]) if (h < floor) this.headers.delete(h);
    if (replaced > 0) this.noteReorg(replaced, node.name);
  }

  private avgBlockTime(): number | null {
    const tipH = this.primary()?.status?.height;
    if (tipH === undefined) return null;
    const w = this.cfg.thresholds.blockTimeWindow;
    const top = this.headers.get(tipH);
    const bottom = this.headers.get(tipH - w);
    if (!top || !bottom || tipH - w < 1) return null;
    return (top.timestamp - bottom.timestamp) / w;
  }

  private bestCheckpointHeight(): number | null {
    let best: number | null = null;
    for (const n of this.nodes) {
      const h = n.status?.lastCheckpoint?.height;
      if (h !== undefined && (best === null || h > best)) best = h;
    }
    return best;
  }

  private checkCheckpoints(tipH: number): void {
    const p = this.cfg.params;
    const lag = this.cfg.thresholds.checkpointLagBlocks;
    const last = this.bestCheckpointHeight() ?? 0;
    const active = last + p.checkpointInterval <= p.checkpointEndHeight && tipH - last > lag;
    this.store.set(
      'checkpoint-stall',
      active,
      {
        severity: 'critical',
        title: last > 0 ? `No new checkpoint for ${tipH - last} blocks. The last one is at block ${last}.` : `No checkpoint has been signed yet and the chain is at block ${tipH}.`,
        action: 'Check that the checkpoint signer is running and can reach a node. Until it signs again, history is only protected by the 10 block rewrite limit.',
      },
      'Checkpoints are being signed again.',
    );
  }

  private async checkFork(up: NodeView[]): Promise<void> {
    const t = this.cfg.thresholds;
    if (up.length < 2) return;
    const minH = Math.min(...up.map((n) => n.status!.height));
    const h = minH - t.forkDepthBlocks;
    if (h < 1) return;
    const ids = new Map<string, string[]>();
    await Promise.all(
      up.map(async (n) => {
        try {
          const b = readBlock(await getJson(`${n.url}/block/${h}`, t.requestTimeoutMs));
          ids.set(b.id, [...(ids.get(b.id) ?? []), n.name]);
        } catch {
          // A node that cannot serve the block is left out of this comparison.
        }
      }),
    );
    if (ids.size === 0) return;
    const groups = [...ids.values()].map((names) => names.join(', '));
    this.store.set(
      'fork',
      ids.size > 1,
      {
        severity: 'critical',
        title: `Nodes disagree about block ${h} and every block after it: ${groups.join(' versus ')}.`,
        action: 'The network has split for more than ' + t.forkDepthBlocks + ' blocks. Check that the nodes are connected to each other, and treat payments in recent blocks as unsettled.',
      },
      'All nodes agree on the chain again.',
    );
  }

  private checkHashrate(status: NodeStatus): void {
    const t = this.cfg.thresholds;
    const v = status.hashrateEstimate;
    const now = this.now();
    if (v === null || v <= 0 || status.height <= this.cfg.params.difficultyWindow) return;
    this.hashSamples = this.hashSamples.filter((s) => now - s.t <= t.hashrateWindowMinutes * 60);
    this.hashSamples.push({ t: now, v });
    const min = Math.min(...this.hashSamples.map((s) => s.v));
    const max = Math.max(...this.hashSamples.map((s) => s.v));
    const rose = v > t.hashrateFactor * min;
    const fell = v * t.hashrateFactor < max;
    const minutes = t.hashrateWindowMinutes;
    this.store.set(
      'hashrate',
      rose || fell,
      rose
        ? {
            severity: 'warning',
            title: `Mining power went from about ${fmtRate(min)} to ${fmtRate(v)} within ${minutes} minutes.`,
            action: 'A large new miner joined. That is fine if you know who it is. If not, watch for refused or deep reorgs and keep the checkpoint signer running.',
          }
        : {
            severity: 'warning',
            title: `Mining power fell from about ${fmtRate(max)} to ${fmtRate(v)} within ${minutes} minutes.`,
            action: 'A large miner or pool stopped. Check your own miners and the pool. Blocks will be slow until difficulty adjusts.',
          },
      'Mining power is steady again.',
    );
  }

  private checkBlockTime(): void {
    const t = this.cfg.thresholds;
    const avg = this.avgBlockTime();
    if (avg === null) return;
    const target = this.cfg.params.targetBlockTime;
    // Once raised, the average must come a quarter of the way back before the
    // alert resolves, so a value sitting on the line does not flap.
    const margin = this.store.isOpen('block-time') ? 1.25 : 1;
    const fast = avg < (target / t.blockTimeFactor) * margin;
    const slow = avg > (target * t.blockTimeFactor) / margin;
    this.store.set(
      'block-time',
      fast || slow,
      {
        severity: 'warning',
        title: `Blocks over the last ${t.blockTimeWindow} took ${fmtSeconds(avg)} on average. The target is ${fmtSeconds(target)}.`,
        action: fast
          ? 'Mining power arrived faster than difficulty can follow, or block times are being faked. Watch the mining power line and the reorg alerts.'
          : 'Miners have left or are struggling. Check your miners and the pool. Difficulty adjusts every block, so this should recover.',
      },
      'Average block time is back near the target.',
    );
  }

  private checkStall(): void {
    const status = this.primary()?.status;
    if (!status) return;
    const tip = this.headers.get(status.height);
    if (!tip) return;
    const target = this.cfg.params.targetBlockTime;
    const limit = target * this.cfg.thresholds.stallFactor;
    const gap = this.now() - tip.timestamp;
    this.store.set(
      'stall',
      gap > limit,
      {
        severity: 'critical',
        title: `No new block for ${fmtSeconds(gap)}. The last one is block ${status.height}.`,
        action: 'Check that miners or the pool are running and connected to a node, and that the node is not stuck syncing.',
      },
      'New blocks are arriving again.',
    );
  }

  private checkSupply(primary: NodeView): void {
    const s = primary.status!;
    if (!s.supply) return;
    const p = this.cfg.params;
    const expectedMined = minedSupplyAt(p, s.height);
    const problems: string[] = [];
    if (s.supply.mined !== expectedMined) {
      problems.push(`mined coins are ${fmtCoins(s.supply.mined)} but the reward schedule allows exactly ${fmtCoins(expectedMined)} by block ${s.height}`);
    }
    if (s.supply.reserveRemaining + s.supply.released !== p.premine) {
      problems.push(`reserve left (${fmtCoins(s.supply.reserveRemaining)}) plus released (${fmtCoins(s.supply.released)}) is not the premine of ${fmtCoins(p.premine)}`);
    }
    if (s.supply.max !== maxSupply(p)) {
      problems.push(`the node reports a cap of ${fmtCoins(s.supply.max)} instead of ${fmtCoins(maxSupply(p))}`);
    }
    this.store.set(
      'supply',
      problems.length > 0,
      {
        severity: 'critical',
        title: `Supply does not add up on ${primary.name}: ${problems.join(', and ')}.`,
        action: 'This points to a bug or a tampered node. Stop trusting this node, compare with another node, and do not release reserve coins until it is explained.',
      },
      'Supply adds up again.',
    );
  }
}

export function fmtCoins(paws: bigint): string {
  const neg = paws < 0n;
  const a = neg ? -paws : paws;
  const whole = (a / 100_000_000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (a % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''} LMEOW`;
}

export function fmtSeconds(s: number): string {
  if (s < 120) {
    const v = Math.round(s * 10) / 10;
    return v === 1 ? '1 second' : `${v} seconds`;
  }
  if (s < 7200) return `${Math.round(s / 60)} minutes`;
  const h = Math.round(s / 360) / 10;
  return h === 1 ? '1 hour' : `${h} hours`;
}

export function fmtRate(h: number): string {
  if (h >= 1e9) return `${(h / 1e9).toFixed(2)} GH/s`;
  if (h >= 1e6) return `${(h / 1e6).toFixed(2)} MH/s`;
  if (h >= 1e3) return `${(h / 1e3).toFixed(2)} kH/s`;
  return `${h.toFixed(1)} H/s`;
}
