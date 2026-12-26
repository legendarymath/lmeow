// What a Mac does when the wallet page cannot be shown. The page is never given to the everyday browser, the person
// gets a notice, and the wallet ends. No browser, no message box and no wallet program is started here.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getParams } from '../core/index.ts';
import { MAC_WINDOW_WAIT_MS, NOTICE_FILE, OPEN_FILE, askReopen, noticePage, startDesktop } from './desktop.ts';
import { InputError } from './amount.ts';
import { CHECK_LIMIT_MS, UNPROVEN_BROWSER, browserProof } from './mac-codesign.ts';
import type { CheckResult } from './mac-codesign.ts';
import { privateFolder } from './mac-files.ts';
import { CHECKING, NOT_STARTED, OSASCRIPT, alertArgs, earlyNoticeHome, failureText } from './mac-notice.ts';
import { withoutFinderArgs } from './mac-start.ts';
import { CHECKING_AFTER_MS, NEEDS_BROWSER, NO_MAC_WINDOW, OPEN, SEARCH_STEP_MS, isPublicPage, macBrowserPaths, macScreen } from './mac-window.ts';
import type { MacScreenOptions } from './mac-window.ts';
import { ALIVE_PATH, REOPEN_GAP_MS } from './server.ts';
import { readStart } from './start-link.ts';
import { DOWNLOAD_PAGE } from './update.ts';
import { readSecret } from './proof.ts';

const [CHROME, EDGE] = macBrowserPaths('/Users/cat');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Kit {
  home: string;
  page: string;
  runs: { cmd: string; args: string[]; child: EventEmitter }[];
  ends: () => number;
  // The texts of the message boxes.
  boxes: () => string[];
  o: MacScreenOptions;
}

async function kit(more: Partial<MacScreenOptions>, f: (k: Kit) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-macscreen-'));
  const runs: Kit['runs'] = [];
  let ends = 0;
  const page = join(home, OPEN_FILE);
  const o: MacScreenOptions = {
    home,
    pageFile: page,
    noticeFile: join(home, NOTICE_FILE),
    noticePage,
    person: '/Users/cat',
    exists: (p) => p === CHROME,
    proof: browserProof(() => ({ status: 0, signal: null })),
    run: (cmd, args) => {
      const child = new EventEmitter();
      const kills: unknown[] = [];
      Object.assign(child, { pid: 5, kills, kill: (s: unknown) => kills.push(s) > 0 });
      runs.push({ cmd, args, child });
      return child as ChildProcess;
    },
    atExit: () => {},
    againMs: 20,
    end: () => ends++,
    ...more,
  };
  try {
    writeFileSync(page, 'key');
    await f({ home, page, runs, o, ends: () => ends, boxes: () => runs.filter((r) => r.cmd === OSASCRIPT).map((r) => r.args.at(-1)!) });
    // The rule of every path: /usr/bin/open gets web pages only, and only the wallet's own window gets a file.
    for (const r of runs) {
      if (r.cmd === OPEN) assert.deepEqual(r.args, [DOWNLOAD_PAGE]);
      if (![CHROME, EDGE].includes(r.cmd)) assert.ok(!/\.html|file:/.test(r.args.join(' ')), r.cmd);
      for (const a of [r.cmd, ...r.args.filter((x) => x.includes(home))]) assert.ok(!a.startsWith('-') || a.startsWith('--app=file:///') || a.startsWith('--user-data-dir='), a);
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('the two texts', () => {
  assert.equal(NEEDS_BROWSER, 'LMEOW Wallet needs Google Chrome, Microsoft Edge or Brave on this Mac. Install one of them, then open LMEOW Wallet again. The wallet does not open in Safari, because browser extensions there could read it.');
  assert.equal(NO_MAC_WINDOW, 'The LMEOW Wallet window did not open. Quit Google Chrome, Microsoft Edge or Brave if one of them is stuck, then open LMEOW Wallet again.');
});

test('no browser: the person is told which one is needed, and the wallet ends', () => kit({ exists: () => false }, (k) => {
  const s = macScreen(k.o);
  assert.equal(s.page(k.page), 'nowhere');
  assert.deepEqual(k.boxes(), [NEEDS_BROWSER]);
  assert.equal(k.ends(), 1);
  s.browser(k.page);
  assert.deepEqual([k.runs.length, k.ends()], [1, 1], 'nothing is said twice');
  assert.equal(s.page(k.page), 'nowhere');
  assert.equal(k.boxes().length, 2, 'the next double click gets its own answer');
}));

test('the start of the browser throws, or fails a moment later: a message box, and the wallet ends', async () => {
  await kit({}, (k) => {
    const run = k.o.run!;
    const s = macScreen({ ...k.o, run: (cmd, args) => {
      if (cmd === CHROME) throw new Error('no');
      return run(cmd, args);
    } });
    assert.equal(s.page(k.page), 'nowhere');
    assert.deepEqual([k.boxes(), k.ends()], [[NO_MAC_WINDOW], 1]);
  });
  await kit({}, async (k) => {
    const s = macScreen(k.o);
    assert.equal(s.page(k.page), 'window');
    k.runs[0].child.emit('error', new Error('EACCES'));
    await sleep(60);
    assert.deepEqual([k.runs.length, k.boxes(), k.ends()], [2, [NO_MAC_WINDOW], 1], 'no second try after the notice');
  });
  // The profile folder cannot be made.
  await kit({}, (k) => {
    writeFileSync(join(k.home, 'window'), 'x');
    assert.equal(macScreen(k.o).page(k.page), 'nowhere');
    assert.deepEqual([k.boxes(), k.ends()], [[NO_MAC_WINDOW], 1]);
  });
});

test('the second try: it uses the same browser again, and when it fails the person is told', () => kit({}, async (k) => {
  let starts = 0;
  const run = k.o.run!;
  const s = macScreen({ ...k.o, run: (cmd, args) => {
    if (cmd === CHROME && ++starts === 2) throw new Error('no');
    return run(cmd, args);
  } });
  assert.equal(s.page(k.page), 'window');
  k.runs[0].child.emit('exit', 0);
  await sleep(60);
  assert.equal(starts, 2);
  assert.deepEqual([k.boxes(), k.ends()], [[NO_MAC_WINDOW], 1]);
}));

test('the wait runs out: a message box and never the default browser', () => kit({}, (k) => {
  const s = macScreen(k.o);
  assert.equal(s.page(k.page), 'window');
  s.browser(k.page);
  assert.deepEqual(k.runs.map((r) => r.cmd), [CHROME, OSASCRIPT]);
  assert.deepEqual([k.boxes(), k.ends()], [[NO_MAC_WINDOW], 1]);
}));

test('the download page opens in the everyday browser, and nothing but a plain web page does', () => kit({}, (k) => {
  const s = macScreen(k.o);
  s.browser(DOWNLOAD_PAGE);
  assert.deepEqual(k.runs.map((r) => [r.cmd, r.args]), [[OPEN, [DOWNLOAD_PAGE]]]);
  assert.equal(k.ends(), 0);
  assert.equal(isPublicPage(DOWNLOAD_PAGE), true);
  for (const no of [k.page, '/Users/cat/https://lmeow.org/', 'https:/Users/cat/x.html', 'https:///Users/cat/x.html', 'file:///x.html', '-a', '-https://lmeow.org/', 'http://127.0.0.1:9339/#k=x', 'https://lmeow.org/#k=x', 'https://lmeow.org/?k=x', 'https://a:b@lmeow.org/', ' https://lmeow.org/', '']) {
    assert.equal(isPublicPage(no), false, no);
  }
}));

test('a notice: the window of the wallet when there is a browser, else a message box, and never /usr/bin/open', async () => {
  // The browser is proven already, because the wallet page was shown before.
  const proven = (o: MacScreenOptions) => {
    o.proof!.prove('/Applications/Google Chrome.app', 'x', 'y', () => {});
    return macScreen(o);
  };
  await kit({}, (k) => {
    writeFileSync(k.o.noticeFile, 'an old one that others may read');
    proven(k.o).notice('One <thing>.');
    assert.deepEqual(k.runs.map((r) => r.cmd), [CHROME]);
    assert.match(readFileSync(k.o.noticeFile, 'utf8'), /One &lt;thing&gt;\./);
    assert.equal(k.ends(), 0, 'a notice alone ends nothing');
    k.runs[0].child.emit('error', new Error('EACCES'));
    assert.deepEqual(k.boxes(), ['One <thing>.']);
  });
  await kit({ exists: () => false }, (k) => {
    macScreen(k.o).notice('One thing.');
    assert.deepEqual(k.boxes(), ['One thing.']);
    assert.equal(existsSync(k.o.noticeFile), false);
  });
  // The folder belongs to someone else, is no folder, or has no full path.
  await kit({ uid: 501 }, (k) => {
    proven(k.o).notice('One thing.');
    assert.deepEqual([k.runs.length, k.boxes(), existsSync(k.o.noticeFile)], [1, ['One thing.'], false]);
  });
  await kit({}, (k) => {
    for (const home of [join(k.page, 'x'), k.page, '', '-n', 'relative']) {
      k.runs.length = 0;
      proven({ ...k.o, home, noticeFile: join(home, NOTICE_FILE) }).notice('One thing.');
      assert.deepEqual([k.runs.length, k.boxes()], [1, ['One thing.']], home);
    }
    assert.equal(existsSync('-n') || existsSync('relative'), false);
  });
  await kit({ run: () => { throw new Error('no'); } }, (k) => macScreen(k.o).notice('nobody hears it, and nothing breaks'));
});

test('the message box: a full path, a list of arguments, and the text apart from the script', () => {
  const evil = '-e "\'; do shell script "id"';
  const args = alertArgs(evil);
  assert.equal(OSASCRIPT, '/usr/bin/osascript');
  assert.deepEqual(args.slice(-2), ['LMEOW Wallet', evil], 'the name comes first, so the text is never read as an option');
  assert.deepEqual(args.slice(0, -2), alertArgs('x').slice(0, -2), 'the script is the same for every text');
  const script = args.slice(0, -2).filter((_, i) => i % 2 === 1);
  assert.ok(args.slice(0, -2).every((a, i) => i % 2 === 1 || a === '-e'));
  assert.equal(script[0], 'on run argv');
  assert.ok(script.includes('display alert (item 1 of argv) message (item 2 of argv)'));
  const text = readFileSync(join(import.meta.dirname, 'mac-notice.ts'), 'utf8');
  assert.ok(!/Math\.random|randomBytes|shell|\/bin\/sh|child_process/.test(text));
});

test('a person folder without a full path adds no place to look for a browser', () => {
  for (const bad of ['', '-x', 'Users/cat']) assert.ok(macBrowserPaths(bad).length === 3 && macBrowserPaths(bad).every((p) => p.startsWith('/Applications/')), bad);
});

test('the folder of an early notice needs a full TMPDIR, and a private folder needs a full path and the right owner', () => {
  assert.equal(earlyNoticeHome({ TMPDIR: '/var/folders/ab/T/' }), '/var/folders/ab/T/lmeow-wallet');
  for (const TMPDIR of [undefined, '', 'tmp', '-n', '-/tmp', './x']) assert.equal(earlyNoticeHome({ TMPDIR, TMP: '/tmp', TEMP: '/tmp' }), '', String(TMPDIR));
  const root = mkdtempSync(join(tmpdir(), 'lmeow-macfolder-'));
  try {
    privateFolder(join(root, 'a', 'b'), undefined);
    assert.ok(existsSync(join(root, 'a', 'b')));
    const own = process.getuid?.() ?? 0;
    assert.throws(() => privateFolder(root, own + 1), /another user/);
    assert.throws(() => privateFolder('-n'), InputError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the argument of a double click is dropped in the packed program, and the rest stays', () => {
  assert.deepEqual(withoutFinderArgs(['-psn_0_12345'], true), []);
  assert.deepEqual(withoutFinderArgs(['-psn_0_1', '--wallet', '/x', '-psn', 'a-psn_1'], true), ['--wallet', '/x', '-psn', 'a-psn_1']);
  assert.deepEqual(withoutFinderArgs(['-psn_0_1'], false), ['-psn_0_1']);
  assert.deepEqual(readStart(withoutFinderArgs(['-psn_0_1'], true), true), { linked: false, offer: null, args: [] });
  assert.deepEqual(readStart(withoutFinderArgs(['-psn_0_1', 'lmeow:pay=1', '--wallet', '/x'], true), true), { linked: true, offer: 'pay=1', args: [] });
});

// The whole start with the screen of a Mac. The port is a free one.
const quiet = async <T>(f: () => Promise<T>): Promise<{ value: T; lines: string[] }> => {
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    return { value: await f(), lines };
  } finally {
    console.log = log;
  }
};
const start = (k: Kit, screen = macScreen(k.o), more: object = {}) =>
  quiet(() => startDesktop({ params: getParams('regtest'), walletFile: join(k.home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home: k.home, open: true, port: 0, screen, windowWaitMs: 60_000, closeMs: 100, ...more }));
const ended = (closed: Promise<void>, ms = 3000) => Promise.race([closed.then(() => true), sleep(ms).then(() => false)]);

test('the whole start without a browser: the notice, no key left on the disk, and the wallet ends', () => kit({ exists: () => false }, async (k) => {
  const { value: d, lines } = await start(k);
  try {
    assert.equal(await ended(d!.closed), true);
    assert.deepEqual(k.boxes(), [NEEDS_BROWSER]);
    assert.equal(existsSync(k.page), false);
    assert.equal(k.ends(), 0, 'the wallet ends in its own way once it has the port');
    assert.ok(!lines.some((l) => /in your browser/.test(l)), lines.join('\n'));
  } finally {
    await d?.close();
  }
}));

test('the whole start with a window that never asks: the wait, the notice, the end', () => kit({ againMs: 60_000 }, async (k) => {
  const { value: d } = await start(k, undefined, { windowWaitMs: 400 });
  try {
    assert.equal(await ended(d!.closed, 100), false, 'not before the wait is over');
    assert.equal(await ended(d!.closed), true);
    assert.deepEqual(k.runs.map((r) => r.cmd), [CHROME, OSASCRIPT]);
    assert.deepEqual(k.boxes(), [NO_MAC_WINDOW]);
  } finally {
    await d?.close();
  }
}));

// The waits with a clock of the test. The first browser start is runs[0].
const waits = (t: TestContext, f: (k: Kit, tick: (ms: number) => void, over: () => Promise<boolean>) => Promise<void>, more: Partial<MacScreenOptions> = {}) =>
  kit({ againMs: 10_000_000, ...more }, async (k) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { value: d } = await start(k, undefined, { windowWaitMs: undefined });
    let done = false;
    void d!.closed.then(() => (done = true));
    try {
      await f(k, (ms) => t.mock.timers.tick(ms), async () => {
        await new Promise((r) => setImmediate(r));
        return done;
      });
    } finally {
      t.mock.timers.reset();
      await d?.close();
    }
  });

test('a browser that still runs has 90 seconds, and its page file stays that long', (t) => waits(t, async (k, tick, over) => {
  assert.equal(MAC_WINDOW_WAIT_MS, 90_000);
  for (const ms of [20_000, 45_000, 24_999]) {
    tick(ms);
    assert.deepEqual([k.boxes(), await over(), existsSync(k.page)], [[], false, true]);
  }
  tick(1);
  assert.deepEqual([k.boxes(), await over(), existsSync(k.page)], [[NO_MAC_WINDOW], true, false]);
}));

// A signature check that ends when the test says so. `apps` are the browsers that were asked about.
function slowProof() {
  const apps: string[] = [];
  let kills = 0;
  let done: (r: CheckResult) => void = () => {};
  const proof = browserProof((_cmd, args, _ms, f) => {
    apps.push(args.at(-1)!);
    done = f;
    return () => kills++;
  });
  return { proof, apps, kills: () => kills, yes: () => done({ status: 0, signal: null }), no: () => done({ status: 3, signal: null }) };
}
// What the notice of the search looks like in the list of started programs, and how it was ended.
const checkings = (k: Kit) => k.runs.filter((r) => r.args.at(-1) === CHECKING);
const killsOf = (r: Kit['runs'][number] | undefined): string[] => (r?.child as unknown as { kills: string[] }).kills;

test('a slow check: the window is promised at once, and no browser gets the file before the yes', async () => {
  const c = slowProof();
  await kit({ proof: c.proof, exists: (p) => p === CHROME || p === EDGE }, (k) => {
    const s = macScreen(k.o);
    assert.equal(s.page(k.page), 'window');
    assert.deepEqual([c.apps, k.runs.length], [['/Applications/Google Chrome.app'], 0]);
    c.no();
    assert.deepEqual([c.apps.length, k.runs.length], [2, 0], 'the next browser is asked about');
    c.yes();
    assert.deepEqual(k.runs.map((r) => r.cmd), [EDGE]);
    assert.ok(k.runs[0].args[0].endsWith(OPEN_FILE));
    assert.equal(k.ends(), 0);
    s.page(k.page);
    assert.deepEqual([c.apps.length, k.runs.length], [2, 2], 'now it is proven');
  });
});

test('a slow check that ends with no: the notice, the end, and no browser', async () => {
  const c = slowProof();
  await kit({ proof: c.proof }, (k) => {
    const s = macScreen(k.o);
    assert.equal(s.page(k.page), 'window');
    c.no();
    assert.deepEqual([k.runs.map((r) => r.cmd), k.boxes(), k.ends()], [[OSASCRIPT], [UNPROVEN_BROWSER], 1]);
  });
});

test('a second page during the search: no second check, and only the page asked for last is opened', async () => {
  const c = slowProof();
  await kit({ proof: c.proof }, (k) => {
    const s = macScreen(k.o);
    const waiting = join(k.home, 'update-1.html');
    assert.deepEqual([s.page(waiting), s.page(k.page)], ['window', 'window']);
    // The wait of desktop.ts and an unknown target say nothing while the search runs. The download page still opens.
    s.browser(k.page);
    s.browser(DOWNLOAD_PAGE);
    assert.deepEqual([c.apps.length, k.runs.map((r) => r.cmd), k.ends()], [1, [OPEN], 0]);
    c.yes();
    assert.equal(k.runs.length, 2);
    assert.ok(k.runs[1].args[0].endsWith(OPEN_FILE), k.runs[1].args[0]);
  });
  // A page of the wallet came in the meantime and took the file away. There is nothing to open.
  const d = slowProof();
  await kit({ proof: d.proof }, (k) => {
    macScreen(k.o).page(k.page);
    rmSync(k.page);
    d.yes();
    assert.deepEqual([k.runs.length, k.ends()], [0, 0]);
  });
});

test('a notice waits for no check and starts none', async () => {
  const c = slowProof();
  await kit({ proof: c.proof }, (k) => {
    const s = macScreen(k.o);
    s.notice('One thing.');
    assert.deepEqual([c.apps, k.boxes()], [[], ['One thing.']]);
    s.page(k.page);
    s.notice('Another thing.');
    assert.deepEqual([c.apps.length, k.boxes()], [1, ['One thing.', 'Another thing.']]);
    c.yes();
    s.notice('A third thing.');
    assert.deepEqual([k.boxes().length, k.runs.at(-1)!.cmd], [2, CHROME], 'the proven browser shows it');
  });
});

test('the notice of the search: after 3 seconds, once, and gone when the search ends either way', async (t) => {
  assert.equal(CHECKING, 'LMEOW Wallet is checking that the browser on this Mac is the real one. On some Macs this takes a minute or two. The wallet opens by itself when the check is done.');
  assert.equal(CHECKING_AFTER_MS, 3000);
  for (const end of ['yes', 'no'] as const) {
    const c = slowProof();
    await kit({ proof: c.proof, exists: (p) => p === CHROME || p === EDGE }, (k) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const s = macScreen(k.o);
        s.page(k.page);
        t.mock.timers.tick(2999);
        assert.equal(k.runs.length, 0);
        t.mock.timers.tick(1);
        assert.deepEqual([k.runs.length, checkings(k).length], [1, 1]);
        s.page(k.page);
        // The same search goes on with the second browser.
        c.no();
        t.mock.timers.tick(100_000);
        assert.equal(checkings(k).length, 1, 'one for the whole search');
        assert.deepEqual(killsOf(checkings(k)[0]), []);
        c[end]();
        assert.deepEqual(killsOf(checkings(k)[0]), ['SIGKILL']);
        assert.equal(k.runs.at(-1)!.cmd, end === 'yes' ? EDGE : OSASCRIPT);
        const n = k.runs.length;
        t.mock.timers.tick(100);
        assert.equal(k.runs.length, n);
      } finally {
        t.mock.timers.reset();
      }
    });
    // A fast search shows none.
    const f = slowProof();
    await kit({ proof: f.proof, againMs: 10_000_000 }, (k) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        macScreen(k.o).page(k.page);
        t.mock.timers.tick(2999);
        f[end]();
        t.mock.timers.tick(60_000);
        assert.equal(checkings(k).length, 0);
      } finally {
        t.mock.timers.reset();
      }
    });
  }
});

test('the notice of the search cannot start: the search goes on', async (t) => {
  for (const how of ['throws', 'fails later'] as const) {
    const c = slowProof();
    await kit({ proof: c.proof }, (k) => {
      const run = k.o.run!;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const s = macScreen({ ...k.o, run: (cmd, args) => {
          if (cmd === OSASCRIPT && how === 'throws') throw new Error('no');
          return run(cmd, args);
        } });
        s.page(k.page);
        t.mock.timers.tick(3000);
        if (how === 'fails later') checkings(k)[0].child.emit('error', new Error('ENOENT'));
        c.yes();
        assert.deepEqual([k.runs.at(-1)!.cmd, k.ends()], [CHROME, 0]);
      } finally {
        t.mock.timers.reset();
      }
    });
  }
});

test('the end of the wallet ends the check and the notice of the search', async (t) => {
  const c = slowProof();
  const exits: (() => void)[] = [];
  await kit({ proof: c.proof, atExit: (f) => exits.push(f) }, (k) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      macScreen(k.o).page(k.page);
      t.mock.timers.tick(3000);
      assert.deepEqual([exits.length, c.kills()], [1, 0]);
      exits[0]();
      assert.deepEqual([c.kills(), killsOf(checkings(k)[0])], [1, ['SIGKILL']]);
      c.yes();
      assert.equal(k.runs.length, 1, 'no window after the end');
    } finally {
      t.mock.timers.reset();
    }
  });
});

test('the wait does not run out during a search of any length, and begins anew when the browser starts', async (t) => {
  assert.ok(SEARCH_STEP_MS * 2 < MAC_WINDOW_WAIT_MS);
  const c = slowProof();
  await waits(t, async (k, tick, over) => {
    // Two browsers that take the whole limit each.
    for (let ms = 0; ms < 2 * CHECK_LIMIT_MS; ms += 10_000) {
      tick(10_000);
      assert.deepEqual([k.boxes().filter((b) => b !== CHECKING), await over(), existsSync(k.page)], [[], false, true], String(ms));
    }
    // Close before the next step of the search, so only the start of the browser can begin the wait anew.
    tick(SEARCH_STEP_MS - 1);
    c.yes();
    assert.equal(k.runs.at(-1)!.cmd, CHROME);
    tick(MAC_WINDOW_WAIT_MS - 1);
    assert.deepEqual([k.boxes(), await over(), existsSync(k.page)], [[CHECKING], false, true]);
    tick(1);
    assert.deepEqual([k.boxes(), await over(), existsSync(k.page)], [[CHECKING, NO_MAC_WINDOW], true, false]);
  }, { proof: c.proof });
});

test('no browser is proven in the whole start: the notice, no key left on the disk, and the wallet ends', async () => {
  const c = slowProof();
  await kit({ proof: c.proof }, async (k) => {
    const { value: d } = await start(k);
    try {
      assert.equal(existsSync(k.page), true);
      c.no();
      assert.equal(await ended(d!.closed), true);
      assert.deepEqual([k.boxes(), existsSync(k.page), k.ends()], [[UNPROVEN_BROWSER], false, 0]);
    } finally {
      await d?.close();
    }
  });
});

test('a second start during the search: the wallet answers, no second check or notice, and one window at the end', async () => {
  const c = slowProof();
  await kit({ proof: c.proof, againMs: 10_000_000 }, async (k) => {
    const { value: d } = await start(k);
    try {
      const first = readFileSync(k.page, 'utf8');
      const port = Number(/127\.0\.0\.1:(\d+)/.exec(first)![1]);
      await sleep(CHECKING_AFTER_MS + 200);
      assert.equal(checkings(k).length, 1);
      // The question that takeOver asks for a second start on a Mac.
      assert.equal(await askReopen(port, 3000, readSecret(k.home)), true);
      await sleep(REOPEN_GAP_MS + 100);
      assert.equal(await askReopen(port, 3000, readSecret(k.home)), true);
      assert.deepEqual([c.apps.length, k.runs.length, existsSync(k.page)], [1, 1, true]);
      assert.equal(await ended(d!.closed, 100), false);
      c.yes();
      assert.deepEqual(k.runs.slice(1).map((r) => r.cmd), [CHROME]);
      assert.deepEqual([k.boxes(), killsOf(checkings(k)[0]), existsSync(k.page)], [[CHECKING], ['SIGKILL'], true]);
    } finally {
      await d?.close();
    }
  });
});

test('a browser that ends with a failure: the notice at once, and no second start', async (t) => {
  for (const how of [[1, null], [null, 'SIGKILL']]) {
    await waits(t, async (k, tick, over) => {
      tick(3000);
      k.runs[0].child.emit('exit', ...how);
      assert.deepEqual([k.boxes(), await over(), existsSync(k.page)], [[NO_MAC_WINDOW], true, false]);
      tick(60_000);
      assert.equal(k.runs.length, 2);
    }, { againMs: 5000 });
  }
});

test('a browser that gave the page on and ended well: 20 seconds from then', (t) => waits(t, async (k, tick, over) => {
  tick(75_000);
  k.runs[0].child.emit('exit', 0, null);
  tick(19_999);
  assert.deepEqual([k.boxes(), await over(), existsSync(k.page)], [[], false, true]);
  tick(1);
  assert.deepEqual([k.boxes(), await over()], [[NO_MAC_WINDOW], true]);
}));

test('a browser that ends in any way after the page came says nothing', () => kit({}, (k) => {
  assert.equal(macScreen(k.o).page(k.page), 'window');
  rmSync(k.page);
  k.runs[0].child.emit('exit', 1, null);
  assert.deepEqual([k.boxes(), k.ends()], [[], 0]);
}));

test('a failed start says a fixed sentence and at most a short code', () => {
  const e = (code: unknown) => Object.assign(new Error("EACCES: open '/Users/cat/secret'"), { code });
  assert.equal(failureText(e('EACCES')), `${NOT_STARTED} The error code is EACCES.`);
  for (const code of [undefined, 13, '', 'E /Users/cat', 'E/x', 'EACCES\nx', '/Users/cat', `E${'A'.repeat(50)}`]) assert.equal(failureText(e(code)), NOT_STARTED, String(code));
  for (const x of [new InputError('The settings file /Users/cat/s.json is not valid.'), '/Users/cat', null, undefined]) assert.equal(failureText(x), NOT_STARTED);
});

test('a second window that does not come leaves a wallet with an open page alone, and ends one without', () => kit({}, async (k) => {
  const screen = macScreen(k.o);
  const { value: d } = await start(k, screen);
  try {
    const url = new URL(/url=([^"]+)"/.exec(readFileSync(k.page, 'utf8'))![1]);
    const page = await new Promise<{ close: () => void }>((done, fail) => {
      const req = request({ host: url.hostname, port: url.port, path: ALIVE_PATH, headers: { 'x-wallet-token': url.hash.slice(3) } }, (res) => {
        res.on('error', () => {});
        res.resume();
        done({ close: () => req.destroy() });
      });
      req.on('error', fail);
      req.end();
    });
    assert.equal(screen.mac!.live, 1);
    screen.browser(k.page);
    assert.deepEqual(k.boxes(), [NO_MAC_WINDOW]);
    assert.equal(await ended(d!.closed, 300), false, 'the first window is still open');
    page.close();
    assert.equal(await ended(d!.closed), true);
  } finally {
    await d?.close();
  }
}));
