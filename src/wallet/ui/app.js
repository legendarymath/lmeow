'use strict';

const $ = (id) => document.getElementById(id);
const views = ['loading', 'nokey', 'start', 'words', 'confirm', 'restore', 'unlock', 'main', 'review', 'sent'];
const Pay = globalThis.LmeowPay;
// Only to tell this tab's messages apart on the channel. It is no secret.
const TAB_ID = crypto.randomUUID();
const TITLE = 'LMEOW wallet';
let token = '';
let state = null;
let review = null;
let reviewFromPage = false;
// A pay request this tab shows, open until it is sent, refused or put aside.
let pay = null;
let payChecking = false;
// The text of a pay request this tab got from a link while it has no key. It goes to the wallet tab.
let outgoing = null;
let passing = null;
let lookWait = null;
// This tab was opened by a pay link, so it never had a key to lose.
let fromPayLink = false;
let holdOn = false;
let holdTimer = null;

function takeKeyHash(hash) {
  const m = /^#k=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!m) return false;
  token = m[1];
  sessionStorage.setItem('lmeow-k', token);
  history.replaceState(null, '', location.pathname);
  return true;
}

if (Pay.isPayHash(location.hash)) {
  fromPayLink = true;
  const raw = location.hash.replace(/^#/, '');
  history.replaceState(null, '', location.pathname);
  token = sessionStorage.getItem('lmeow-k') || '';
  const p = Pay.parse(raw);
  // A refused request fills in nothing, goes nowhere and leaves one sentence.
  if (!p.ok) say(p.reason);
  else if (token) pay = p.request;
  else outgoing = raw;
} else if (!takeKeyHash(location.hash)) {
  token = sessionStorage.getItem('lmeow-k') || '';
}

// Tabs of the wallet's own address and port pass pay requests here. The key never goes over it.
const chan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('lmeow-wallet') : null;

function post(msg) {
  if (chan) chan.postMessage(msg);
}

function isWalletTab() {
  return !!(token && state);
}

if (chan) {
  chan.onmessage = (ev) => {
    const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
    if (d.type === 'who' && isWalletTab()) post({ type: 'here', tab: TAB_ID });
    if (d.type === 'here' && typeof d.tab === 'string') passOn(d.tab);
    if (d.type === 'pay' && d.to === TAB_ID && typeof d.id === 'string' && typeof d.hash === 'string' && isWalletTab()) {
      post({ type: takeRequest(d.hash) ? 'have' : 'busy', id: d.id });
    }
    if ((d.type === 'have' || d.type === 'busy') && passing && d.id === passing.id) {
      clearTimeout(passing.timer);
      passing = null;
      outgoing = null;
      waitNote(d.type === 'have' ? NOTES.handed : NOTES.busy, false);
    }
  };
}

const NOTES = {
  make: 'A page asks for a payment. It will show here after you make or restore your wallet.',
  open: 'A page asks for a payment. It will show here after you open your wallet.',
  look: 'A page asks for a payment. Looking for your open wallet tab.',
  none: 'A page asks for a payment. Open the address the wallet printed in the terminal when it started. This tab passes the payment on as soon as that page is open.',
  handed: 'The payment is now in your wallet tab. Switch to that tab to check it and send it. You can close this tab.',
  busy: 'Your wallet tab already shows a payment. Finish that one first, then press the button on the door page again.',
};

function payNote(which) {
  const el = $('pay-wait');
  el.textContent = pay && which ? NOTES[which] : '';
  el.hidden = !el.textContent;
}

// The view of a tab with no key. A tab opened by a pay link lost nothing, so it does not say so.
function waitNote(text, where) {
  const el = $('pay-wait');
  el.textContent = text || '';
  el.hidden = !text;
  $('nokey-lost').hidden = fromPayLink;
  $('nokey-pay').hidden = !where;
  show('nokey');
}

function showNoKey() {
  if (outgoing) waitNote(NOTES.none, true);
  else waitNote('', false);
}

// Hands the waiting request to the first wallet tab that says it is there.
function passOn(tab) {
  if (!outgoing || passing || token) return;
  const id = TAB_ID + '-' + Date.now().toString(36);
  passing = { id, timer: setTimeout(() => { passing = null; showNoKey(); }, 1500) };
  post({ type: 'pay', to: tab, id, hash: outgoing });
}

function lookForWalletTab() {
  waitNote(NOTES.look, false);
  post({ type: 'who' });
  clearTimeout(lookWait);
  lookWait = setTimeout(() => { if (outgoing && !passing) showNoKey(); }, chan ? 800 : 0);
}

// A request from a link or from another tab of the wallet. False while one is open.
function takeRequest(raw) {
  if (pay || review || payChecking) return false;
  const p = Pay.parse(raw);
  if (!p.ok) {
    say(p.reason);
    return true;
  }
  pay = p.request;
  updateTitle();
  if (!state.hasWallet) payNote('make');
  else if (!state.unlocked) payNote('open');
  else if (document.body.dataset.view === 'main') runPay();
  return true;
}

function updateTitle() {
  const waiting = (pay || (review && reviewFromPage)) && document.visibilityState === 'hidden';
  document.title = waiting ? 'A payment is waiting. ' + TITLE : TITLE;
}

function show(name) {
  for (const v of views) $('v-' + v).hidden = v !== name;
  document.body.dataset.view = name;
  $('lock').hidden = !(state && state.unlocked);
  if (name !== 'review') {
    holdOn = false;
    clearTimeout(holdTimer);
  }
  updateTitle();
  window.scrollTo(0, 0);
}

function say(text, ok) {
  const el = $('msg');
  el.textContent = text || '';
  el.className = ok ? 'msg ok' : 'msg';
  el.hidden = !text;
}

async function api(path, body, quiet) {
  const headers = { 'x-wallet-token': token };
  if (quiet) headers['x-wallet-poll'] = '1';
  const init = { method: body ? 'POST' : 'GET', headers, cache: 'no-store' };
  if (body) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error('The wallet is not answering. Close this window and start the wallet again.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    token = '';
    state = null;
    sessionStorage.removeItem('lmeow-k');
    showNoKey();
    throw new Error(data.error || 'Session key missing.');
  }
  if (!res.ok) throw new Error(data.error || 'The wallet refused that.');
  return data;
}

// A button's words sit in a span beside its icon. Only the words change while it works.
async function busy(button, fn, waitText) {
  const words = button.querySelector('span') || button;
  const label = words.textContent;
  button.disabled = true;
  if (waitText) words.textContent = waitText;
  say('');
  try {
    await fn();
  } catch (e) {
    say(e.message);
  } finally {
    button.disabled = false;
    words.textContent = label;
  }
}

function applyState(s) {
  state = s;
  $('net').textContent = s.network + ' network';
  // The test note belongs to test networks only. On main the coins are real.
  $('test-note').hidden = s.network === 'main';
  $('node-line').textContent = 'Node: ' + s.node;
  $('unlock-addr').textContent = s.address || '';
  $('fee').placeholder = 'Leave empty for the lowest fee';
  $('to').placeholder = 'Starts with ' + s.prefix + '1';
  $('idle-note').textContent = 'The wallet locks itself after ' + s.idleMinutes + ' minutes without use.';
}

async function route() {
  if (!token) {
    if (outgoing) lookForWalletTab();
    else showNoKey();
    return;
  }
  applyState(await api('/api/state'));
  // Says it is there, so a waiting tab can pass its request. The key stays here.
  post({ type: 'here', tab: TAB_ID });
  if (!state.hasWallet) {
    payNote('make');
    return show('start');
  }
  if (!state.unlocked) {
    payNote('open');
    return show('unlock');
  }
  openMain();
}

function openMain() {
  $('addr').textContent = state.address;
  show('main');
  loadBalance();
  loadHistory();
  runPay();
}

// "Send now" of a review a web page filled in can be pressed only after 1.5 seconds in front of
// the holder without a break: the tab shown, the window focused, and no click or key press.
function holdRestart() {
  if (!holdOn) return;
  clearTimeout(holdTimer);
  $('r-send').disabled = true;
  if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
  holdTimer = setTimeout(() => { if (holdOn) $('r-send').disabled = false; }, 1500);
}

function onPress(ev) {
  if (!holdOn) return;
  const b = $('r-send');
  // The press on Send now itself, once it can be pressed, is the holder's answer.
  if (!b.disabled && (ev.target === b || b.contains(ev.target))) return;
  holdRestart();
}

for (const t of ['pointerdown', 'mousedown', 'click', 'keydown']) window.addEventListener(t, onPress, true);
window.addEventListener('blur', holdRestart);
window.addEventListener('focus', holdRestart);
document.addEventListener('visibilitychange', () => {
  holdRestart();
  updateTitle();
});

// Fills the review screen from a checked send. Nothing here sends.
function showReview(r, fromPage) {
  review = r;
  reviewFromPage = fromPage;
  $('r-to').textContent = r.to;
  $('r-amount').textContent = r.amount + ' LMEOW';
  $('r-fee').textContent = r.fee + ' LMEOW' + (r.firstTransfer ? '. A first transfer carries your public key, so it costs more than later ones.' : '') +
    (r.backupEra ? '. The backup signature is larger, so the fee is higher.' : '');
  $('r-slow').textContent = r.signingNote || '';
  $('r-slow').hidden = !r.signingNote;
  $('r-total').textContent = r.total + ' LMEOW';
  $('r-after').textContent = r.balanceAfter + ' LMEOW';
  $('r-memo').textContent = r.memo;
  $('r-memo').hidden = $('r-memo-t').hidden = !r.memo;
  $('r-self').hidden = !r.toSelf;
  $('r-self-box').checked = false;
  $('r-web').hidden = !fromPage;
  const lines = (r.doorLines || []).map((text) => {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = text;
    return p;
  });
  $('r-door').replaceChildren(...lines);
  $('r-door').hidden = !lines.length;
  show('review');
  holdOn = fromPage;
  $('r-send').disabled = fromPage;
  holdRestart();
}

// Runs the normal check on an open pay request and shows the review. It never sends.
async function runPay() {
  if (!pay || payChecking || review) return;
  payNote('');
  const q = pay;
  const j = Pay.judge(q, { network: state.network, now: Math.floor(Date.now() / 1000) });
  if (!j.ok) {
    pay = null;
    updateTitle();
    say(j.reason);
    return;
  }
  payChecking = true;
  try {
    const r = await api('/api/send/check', { to: q.to, amount: q.amount, memo: q.memo || '', network: q.network, expires: q.expires });
    if (pay === q) showReview(r, true);
  } catch (e) {
    pay = null;
    updateTitle();
    say(e.message);
  } finally {
    payChecking = false;
  }
}

window.addEventListener('hashchange', () => {
  const hash = location.hash;
  // The holder opened the printed address in this tab. It now has the key the normal way.
  if (!token && takeKeyHash(hash)) {
    fromPayLink = false;
    passing = null;
    if (outgoing) {
      const p = Pay.parse(outgoing);
      outgoing = null;
      if (p.ok) pay = p.request;
    }
    route().catch((e) => { say(e.message); });
    return;
  }
  if (!Pay.isPayHash(hash)) return;
  history.replaceState(null, '', location.pathname);
  const raw = hash.replace(/^#/, '');
  if (isWalletTab()) {
    takeRequest(raw);
    return;
  }
  if (outgoing || passing) return;
  const p = Pay.parse(raw);
  if (!p.ok) return say(p.reason);
  outgoing = raw;
  lookForWalletTab();
});

async function loadBalance(quiet) {
  try {
    const b = await api('/api/balance', null, quiet);
    $('bal').textContent = b.balance;
    $('bal').parentElement.dataset.size = b.balance.length > 15 ? 's' : b.balance.length > 10 ? 'm' : 'l';
    $('bal-when').textContent = 'Checked at ' + new Date().toLocaleTimeString();
  } catch (e) {
    $('bal-when').textContent = 'Not live. The node did not answer at ' + new Date().toLocaleTimeString() + '.';
    if (!quiet) {
      $('bal').textContent = '?';
      say(e.message);
    }
  }
}

function histItem(h) {
  const li = document.createElement('li');
  const row = document.createElement('div');
  row.className = 'row';
  const what = document.createElement('span');
  what.className = h.direction === 'in' ? 'in' : 'out';
  what.textContent = (h.direction === 'in' ? 'Received ' : h.direction === 'self' ? 'To yourself ' : 'Sent ') + h.amount + ' LMEOW';
  const where = document.createElement('span');
  where.className = 'where';
  where.textContent = h.height === null ? 'waiting for a block' : 'block ' + h.height;
  row.append(what, where);
  const other = document.createElement('div');
  other.className = 'mono';
  other.textContent = (h.direction === 'in' ? 'from ' : 'to ') + h.other;
  li.append(row, other);
  if (h.memo) {
    const note = document.createElement('div');
    note.className = 'where';
    note.textContent = 'Note: ' + h.memo;
    li.append(note);
  }
  return li;
}

async function loadHistory(quiet) {
  let items;
  try {
    items = (await api('/api/history', null, quiet)).items;
  } catch {
    return;
  }
  const ul = $('hist');
  if (!items.length) {
    const li = document.createElement('li');
    li.textContent = 'No transfers yet. Mining rewards add to the balance but are not listed here.';
    ul.replaceChildren(li);
    return;
  }
  ul.replaceChildren(...items.map(histItem));
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

$('go-create').addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
  const r = await api('/api/create/start', {});
  const ol = $('words');
  ol.textContent = '';
  for (const w of r.words) {
    const li = document.createElement('li');
    li.textContent = w;
    ol.append(li);
  }
  const box = $('confirm-fields');
  box.textContent = '';
  for (const n of r.ask) {
    const label = document.createElement('label');
    label.textContent = 'Word ' + n;
    const input = document.createElement('input');
    input.name = 'w' + n;
    input.dataset.n = String(n);
    input.required = true;
    input.autocapitalize = 'off';
    input.spellcheck = false;
    label.append(input);
    box.append(label);
  }
  show('words');
}));

$('words-done').addEventListener('click', () => {
  $('words').textContent = '';
  show('confirm');
});

$('f-confirm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form.querySelector('button[type=submit]'), async () => {
    const words = {};
    for (const input of form.querySelectorAll('input[data-n]')) words[input.dataset.n] = input.value;
    const d = formData(form);
    applyState(await api('/api/create/finish', { words, password: d.password, password2: d.password2 }));
    form.reset();
    say('Wallet saved. Your words are the only backup, so keep the paper safe.', true);
    openMain();
  }, 'Saving, this can take half a minute');
});

$('go-restore').addEventListener('click', () => { say(''); show('restore'); });
for (const b of document.querySelectorAll('[data-back]')) b.addEventListener('click', () => { say(''); show('start'); });

$('f-restore').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form.querySelector('button[type=submit]'), async () => {
    const d = formData(form);
    applyState(await api('/api/restore', d));
    form.reset();
    say('Wallet rebuilt from your words.', true);
    openMain();
  }, 'Rebuilding, this can take half a minute');
});

$('f-unlock').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form.querySelector('button[type=submit]'), async () => {
    applyState(await api('/api/unlock', formData(form)));
    form.reset();
    openMain();
  }, 'Opening, this can take half a minute');
});

$('lock').addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
  applyState(await api('/api/lock', {}));
  review = null;
  show('unlock');
  payNote('open');
  say('Wallet locked. Type your password to open it again.', true);
}));

$('refresh').addEventListener('click', () => { say(''); loadBalance(); loadHistory(); });

$('copy').addEventListener('click', async (ev) => {
  const text = $('addr').textContent;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const range = document.createRange();
    range.selectNodeContents($('addr'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.execCommand('copy');
  }
  ev.currentTarget.textContent = 'Copied';
  setTimeout(() => { $('copy').textContent = 'Copy address'; }, 1800);
});

$('f-send').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form.querySelector('button[type=submit]'), async () => {
    showReview(await api('/api/send/check', formData(form)), false);
  });
});

$('r-back').addEventListener('click', () => { review = null; pay = null; say(''); show('main'); });

$('r-send').addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
  if (!review) return show('main');
  const r = await api('/api/send/confirm', { checkId: review.checkId, confirmSelf: $('r-self-box').checked });
  review = null;
  pay = null;
  $('f-send').reset();
  $('sent-line').textContent = r.amount + ' LMEOW is on its way. It counts once a block includes it, usually within a minute.' +
    (r.fellBack ? ' It went as a first transfer, at the fee you set of ' + r.fee + ' LMEOW.' : '');
  $('sent-to').textContent = r.to;
  $('sent-id').textContent = r.txid;
  show('sent');
}, review && review.backupEra ? 'Signing, a few seconds' : 'Sending'));

$('sent-ok').addEventListener('click', () => { say(''); openMain(); });

// While this page is shown and has the key, it holds one request open. The desktop wallet stops
// when its last page is closed, and it learns that from this connection ending.
let aliveFor = '';
async function stayAlive() {
  if (!token || aliveFor === token) return;
  const mine = token;
  aliveFor = mine;
  try {
    const r = await fetch('/api/alive', { headers: { 'x-wallet-token': mine }, cache: 'no-store' });
    if (r.ok && r.body) {
      const reader = r.body.getReader();
      for (;;) if ((await reader.read()).done) break;
    }
  } catch (e) { /* the wallet stopped, or the page is closing */ }
  if (aliveFor === mine) aliveFor = '';
}
stayAlive();
setInterval(stayAlive, 5000);

let polls = 0;
setInterval(async () => {
  if (!state || !state.unlocked) return;
  polls++;
  try {
    if (polls % 2 === 0) {
      const s = await api('/api/state', null, true);
      if (!s.unlocked) {
        applyState(s);
        review = null;
        say('The wallet locked itself after ' + s.idleMinutes + ' minutes without use. Type your password to open it again.', true);
        show('unlock');
        payNote('open');
        return;
      }
    }
    if (!$('v-main').hidden) {
      await loadBalance(true);
      await loadHistory(true);
    }
  } catch {
    /* the next user action reports the problem */
  }
}, 10000);

route().catch((e) => { say(e.message); });
