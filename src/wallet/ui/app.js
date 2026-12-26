'use strict';

const $ = (id) => document.getElementById(id);
const views = ['loading', 'nokey', 'start', 'words', 'confirm', 'restore', 'unlock', 'main', 'review', 'sent'];
const Pay = globalThis.LmeowPay;
const TITLE = 'LMEOW wallet';
let token = '';
let state = null;
let review = null;
let reviewFromPage = false;
// A pay request this tab shows, open until it is sent, refused or put aside.
let pay = null;
// True while a check of a send, typed by hand or from a request, is on its way to the program.
let checking = false;
// A request fetched from the program. It shows as one line and waits for the holder's press
// (docs/SPEC.md 13.8, key section point 7). Nothing in it is checked with the wallet before that.
let waitingReq = null;
// The open request came from that line, so a lock puts it back there.
let payViaLine = false;
// Moves on with every change of view. A check whose answer comes after that is dropped.
let viewSeq = 0;
// Point 12: two requests put aside within a minute stop the asking for 5 minutes.
let asides = [];
let quietUntil = 0;
// The review whose Send now is on its way to the program.
let sendingReview = null;
// The review of which a Send now was refused or failed. Going back from it turns nothing down.
let triedReview = null;
// The request of the open review, as text, so that Go back can turn it down.
let reviewRequest = '';
// Holds the asking until the program knows what the holder turned down.
let turningDown = 0;
// What became of a send the holder moved on from. It stays in front of every later message
// until the holder starts another check or send (point 17).
let sendNote = '';
let sendNoteOk = false;
// What became of the last send, until the holder saw it: { text, clear }. It counts as seen when it was clear and this
// window had the focus, or when the holder went on from it. A window that ends keeps the text of one that was not seen.
let lastSend = null;
// The views at rest in which the page asks for a request and shows the waiting line.
// The first screen, the unlock view and the main view look the same from outside (points 10, 13, 20).
const ASK_VIEWS = ['main', 'unlock', 'start'];
// The text of a pay request this tab got from a link while it has no key. It goes to the wallet
// program, and the page with the key fetches it there (docs/SPEC.md 13.8). The key never leaves that page.
let outgoing = null;
// The number the program gave this tab's offer, while it holds it.
let offerNo = null;
let offerWait = 0;
let offerBusy = false;
// This tab was opened by a pay link, so it never had a key to lose.
let fromPayLink = false;
let holdOn = false;
let holdTimer = null;

// The wallet program can end while its window stays open, and then another program can take its address.
// From the first sign of that on, this page is dead for good: it asks nothing, reads nothing and shows no form.
let dead = false;
// Every timer of the page. A browser keeps one list for both kinds, so clearTimeout stops them all.
const timers = [];
const cutter = globalThis.AbortController ? new AbortController() : null;
// What a call of a dead page gets. It never settles, so nothing goes on after it.
const NEVER = new Promise(() => {});
// The one stream that shows that the wallet is still there: 'none', 'asked' or 'open'. It is never opened twice.
let stream = 'none';
// The wallet said that a newer window opened. This page asks nothing more and ends as soon as nothing is on its way.
// Only the desktop wallet says so, and not on a Mac.
let aside = false;
// The paths of the calls that change something in the wallet and have no answer yet.
const onTheWay = [];
// What such a page shows while it waits, and what it says in the end when a save of a new wallet ended after that.
let asideLine = '';
let lastWord = '';
const SAVES = ['/api/create/finish', '/api/restore'];
// Some window of this wallet is sending a transfer, and whether a request waits for that.
let otherSend = false;
let requestWaits = false;
let looking = false;
// A reload cuts the stream too. The key stays in the tab then, because the reloaded page needs it.
let leaving = false;

// The one place through which every call of this page goes out.
function ask(path, init) {
  // A lock only takes power away, so it goes out of every page that still lives.
  if (dead || (aside && path !== '/api/lock')) return NEVER;
  return fetch(path, { cache: 'no-store', signal: cutter ? cutter.signal : undefined, ...init });
}

// One call and its whole answer. There is no time limit, so a slow wallet is waited for.
// With the key, a connection that fails or breaks off ends the page. An error status does not.
async function call(path, init) {
  const withKey = !!token;
  let res = null;
  let data = {};
  try {
    res = await ask(path, init);
    if (dead) return NEVER;
    data = await res.json();
  } catch (e) {
    // A whole answer that is no JSON came from a connection that works.
    if (!res || e.name !== 'SyntaxError') {
      if (!withKey && !dead) throw e;
      die('closed');
    }
  }
  return dead ? NEVER : { res, data };
}

// The end of this page. rest is the one element that stays. keep leaves the window open for its text.
function die(rest, keep) {
  if (dead) return;
  dead = true;
  if (cutter) cutter.abort();
  for (const t of [...timers, holdTimer]) clearTimeout(t);
  token = '';
  if (!leaving) sessionStorage.removeItem('lmeow-k');
  for (const field of document.querySelectorAll('input, textarea')) field.value = '';
  $('words').textContent = '';
  $('confirm-fields').textContent = '';
  state = review = pay = waitingReq = outgoing = offerNo = sendingReview = triedReview = lastSend = null;
  reviewRequest = sendNote = '';
  holdOn = false;
  $('lock').hidden = true;
  $('node-line').textContent = '';
  $('update').hidden = true;
  document.title = TITLE;
  document.body.dataset.view = 'nokey';
  $(rest).hidden = false;
  $('app').replaceChildren($(rest));
  if (keep) return;
  try {
    window.close();
  } catch { /* the text stays */ }
}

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

function isWalletTab() {
  return !!(token && state);
}

const NOTES = {
  make: 'A page asks for a payment. It will show here after you make or restore your wallet.',
  open: 'A page asks for a payment. It will show here after you open your wallet.',
  passing: 'A page asks for a payment. Passing it to your LMEOW wallet.',
  waiting: 'A page asks for a payment. The wallet has it and waits for its window to pick it up.',
  handed: 'Your LMEOW Wallet window has picked this up. Switch to that window. It shows the payment, or it says why it cannot take it. You can close this tab.',
  busy: 'Your wallet already holds another payment. This tab tries again every few seconds.',
  none: 'The LMEOW wallet is not running. Start it from its shortcut. This tab passes the payment on as soon as the wallet runs.',
  ranOut: 'This payment link has run out. Go back to the door page and press the button again.',
  quiet: 'A page keeps sending payment requests. They are not shown for a few minutes. You can still send by hand.',
  locked: 'Open your wallet first. The payment request waits here.',
  noWallet: 'Make or restore your wallet first. The payment request waits here.',
  other: 'Another payment request came while one is open. The wallet did not take the new one. Finish or leave the open one first. Then go back to the door page and press the button again.',
  newer: 'This window has stopped. A newer LMEOW Wallet is starting. If it does not open, start the wallet again from its icon.',
  older: 'This window has stopped. Your wallet is still open in the newest LMEOW Wallet window. If you see none, start the wallet again from its icon.',
  asideSend: 'A newer window is open. This window finishes its transfer and then closes.',
  asideSave: 'A newer window is open. This window finishes saving your wallet and then closes.',
  asideWork: 'A newer window is open. This window finishes its work and then closes.',
  saved: 'Your wallet is saved. Go on in the newest LMEOW Wallet window.',
  sending: 'A transfer is still being sent.',
  requestWaits: 'The payment request waits until it is done.',
  wasLocked: 'The wallet was locked. Type your password to open it again.',
  lineRanOut: 'A payment request ran out before you looked at it. Nothing was sent.',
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
  if (outgoing) waitNote(NOTES.passing, true);
  else waitNote('', false);
}

// The time limit of the request this tab carries, in unix seconds.
function outgoingExpires() {
  const p = outgoing ? Pay.parse(outgoing) : null;
  return p && p.ok ? Number(p.request.expires) : 0;
}

// One step of a tab without the key, about once a second: offer the request to the program,
// or ask what became of the offer. Nothing here can read a request back.
async function offerTick() {
  if (!outgoing || token || offerBusy) return;
  if (offerWait > 0) {
    offerWait--;
    return;
  }
  if (Math.floor(Date.now() / 1000) > outgoingExpires()) {
    outgoing = null;
    offerNo = null;
    waitNote(NOTES.ranOut, false);
    return;
  }
  offerBusy = true;
  try {
    if (offerNo === null) {
      const { res, data } = await call('/pay/offer', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: outgoing });
      if (!outgoing || token) return;
      if (res.status === 409) {
        offerWait = 2;
        waitNote(NOTES.busy, true);
      } else if (res.ok && Number.isSafeInteger(data.offer)) {
        offerNo = data.offer;
        waitNote(NOTES.waiting, true);
      } else {
        outgoing = null;
        waitNote('', false);
        say(data.error || 'The wallet refused this payment request.');
      }
      return;
    }
    const { data } = await call('/pay/state?offer=' + offerNo);
    if (!outgoing || token) return;
    if (data.state === 'taken') {
      outgoing = null;
      offerNo = null;
      waitNote(NOTES.handed, false);
    } else if (data.state === 'gone') {
      // The program dropped it, or it is a new start of the wallet. Offer it again.
      offerNo = null;
    } else if (data.state === 'waiting') {
      waitNote(NOTES.waiting, true);
    }
  } catch {
    // No answer at all: the wallet is not running. A new start has none of the old offers.
    offerNo = null;
    offerWait = 2;
    if (outgoing && !token) waitNote(NOTES.none, false);
  } finally {
    offerBusy = false;
  }
}

// The page with the key asks the program for a waiting request about once a second, only while
// it can show the waiting line and nothing else goes on (point 7). The unlock view counts as the
// main view, so a page without the key cannot tell a locked wallet from an open one (point 10).
let nextBusy = false;
function canAsk() {
  if (!ASK_VIEWS.includes(document.body.dataset.view)) return false;
  return isWalletTab() && !waitingReq && !pay && !review && !checking && !nextBusy && !turningDown && Date.now() >= quietUntil;
}

async function askNext() {
  if (!canAsk()) return;
  nextBusy = true;
  try {
    const r = await api('/api/pay/next', null, true);
    if (oneWindow()) showSending(r.sending === true, r.waits === true);
    if (typeof r.request === 'string' && isWalletTab()) holdRequest(r.request);
  } catch {
    /* the next user action reports the problem */
  } finally {
    nextBusy = false;
  }
}

// A request on the line whose time has run out leaves it, locked or open alike (point 22).
function expireLine() {
  if (!waitingReq || Number(waitingReq.expires) >= Math.floor(Date.now() / 1000)) return;
  waitingReq = null;
  showAsk();
  say(NOTES.lineRanOut);
}

timers.push(setInterval(() => {
  offerTick();
  expireLine();
  askNext();
}, 1000));

// A fetched request: read with the reader, dropped when it refuses, held as one line when it takes.
// The same for a locked and an open wallet (point 10).
function holdRequest(raw) {
  const p = Pay.parse(raw);
  const j = p.ok ? Pay.judge(p.request, { network: state.network, now: Math.floor(Date.now() / 1000) }) : p;
  if (!j.ok) {
    say(j.reason);
    return;
  }
  waitingReq = p.request;
  showAsk();
}

// The notice shows only in the views at rest, never beside the 24 words or a send.
function showUpdate() {
  $('update').hidden = !(state && state.update === true && ASK_VIEWS.includes(document.body.dataset.view));
}

// Only the desktop wallet that keeps one window, so not a Mac, says whether a transfer is being sent.
function oneWindow() {
  return !!state && typeof state.sending === 'boolean';
}

function showSending(on, waits) {
  otherSend = on;
  requestWaits = on && waits;
  $('sending').textContent = !on ? '' : waits ? NOTES.sending + ' ' + NOTES.requestWaits : NOTES.sending;
  $('sending').hidden = !(on && ASK_VIEWS.includes(document.body.dataset.view));
}

function showAsk() {
  $('pay-ask').hidden = !(waitingReq && ASK_VIEWS.includes(document.body.dataset.view));
  updateTitle();
}

// The holder put a request aside. Two within a minute and the page stops asking for a while.
function putAside() {
  const now = Date.now();
  asides = asides.filter((t) => now - t < 60_000);
  asides.push(now);
  if (asides.length >= 2) {
    asides = [];
    quietUntil = now + 5 * 60_000;
    say(NOTES.quiet, true);
  }
}

// The program remembers a request the holder turned down, so it does not come back while it is valid.
async function turnDown(text) {
  turningDown++;
  try {
    await api('/api/pay/aside', { request: text });
  } catch {
    /* the request can come again, and it still waits for a press */
  } finally {
    turningDown--;
  }
}

function requestText(q) {
  return new URLSearchParams(q).toString();
}

// A lock puts a request that came through the line back on the line.
function backToLine() {
  if (pay && payViaLine) {
    waitingReq = pay;
    pay = null;
  }
  payViaLine = false;
}

// A request from a link in this tab. While one is open the new one is not taken, and the page says so.
function takeRequest(raw) {
  if (pay || review || waitingReq || checking) {
    say(NOTES.other);
    return;
  }
  const p = Pay.parse(raw);
  if (!p.ok) {
    say(p.reason);
    return;
  }
  pay = p.request;
  updateTitle();
  // Before the first answer about the wallet the request waits here, and route() goes on with it.
  if (!state) return;
  if (!state.hasWallet) payNote('make');
  else if (!state.unlocked) payNote('open');
  else if (document.body.dataset.view === 'main') runPay();
}

// The desktop window can sit behind another window and still count as shown, so a window
// without the focus is not in front either (13.8, the key stays in its window, rule 6).
function updateTitle() {
  if (dead) return;
  const behind = document.visibilityState === 'hidden' || !document.hasFocus();
  const waiting = (pay || waitingReq || (review && reviewFromPage)) && behind;
  document.title = waiting ? 'A payment is waiting. ' + TITLE : TITLE;
}

function show(name) {
  if (dead) return;
  for (const v of views) $('v-' + v).hidden = v !== name;
  document.body.dataset.view = name;
  viewSeq++;
  showAsk();
  showUpdate();
  showSending(otherSend, requestWaits);
  $('lock').hidden = !(state && state.unlocked);
  if (name !== 'review') {
    holdOn = false;
    clearTimeout(holdTimer);
  }
  updateTitle();
  window.scrollTo(0, 0);
}

function say(text, ok) {
  if (dead) return;
  const el = $('msg');
  const all = [asideLine, sendNote, text || ''].filter(Boolean).join(' ');
  el.textContent = all;
  el.className = (text ? ok : sendNoteOk) ? 'msg ok' : 'msg';
  el.hidden = !all;
}

function tellSend(text, ok) {
  sendNote = text;
  sendNoteOk = ok;
  say('');
}

async function api(path, body, quiet) {
  const headers = { 'x-wallet-token': token };
  if (quiet) headers['x-wallet-poll'] = '1';
  const init = { method: body ? 'POST' : 'GET', headers };
  if (body) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
    // The program cuts the connection of a request over its limit, and that would end this page. Nothing real is this long.
    if (init.body.length > 5000) throw new Error('That text is too long.');
  }
  // A check sends nothing new, so a page that ends does not wait for one.
  const counts = !!body && path !== '/api/send/check' && (!aside || path === '/api/lock');
  if (counts) onTheWay.push(path);
  let answer;
  try {
    answer = await call(path, init);
  } finally {
    if (counts) onTheWay.splice(onTheWay.indexOf(path), 1);
    // The answer is worked on first, so the end comes one step later.
    if (aside) setTimeout(endAside, 0);
  }
  const { res, data } = answer;
  if (res.status === 401) {
    lostKey();
    throw new Error(data.error || 'Session key missing.');
  }
  if (!res.ok) {
    const err = new Error(data.error || 'The wallet refused that.');
    // The node gave no clear answer about a signed transfer. It may have gone out.
    err.unclear = data.unclear === true;
    throw err;
  }
  return data;
}

// The key this tab kept is of an earlier start of the wallet. A pay link it holds goes the way without a key.
function lostKey() {
  if (!state && pay) {
    outgoing = requestText(pay);
    pay = null;
    fromPayLink = true;
  }
  token = '';
  state = null;
  if (stream === 'asked') stream = 'none';
  sessionStorage.removeItem('lmeow-k');
  showNoKey();
}

// A button's words sit in a span beside its icon. Only the words change while it works.
async function busy(button, fn, waitText) {
  // In a page that only finishes its work, Lock is the one button that still does something.
  if (dead || (aside && button !== $('lock'))) return;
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
    words.textContent = label;
    // Send now of a review a web page filled in comes on only through the hold (point 9).
    if (button === $('r-send') && holdOn && !aside) holdRestart();
    else button.disabled = aside && button !== $('lock');
  }
}

function applyState(s) {
  if (dead) return;
  state = s;
  $('net').textContent = s.network + ' network';
  // The test note belongs to test networks only. On main the coins are real.
  $('test-note').hidden = s.network === 'main';
  if (oneWindow()) showSending(s.sending, requestWaits);
  $('node-line').textContent = 'Node: ' + s.node;
  $('build-line').textContent = s.build ? 'Wallet build ' + s.build : '';
  showUpdate();
  $('unlock-addr').textContent = s.address || '';
  $('fee').placeholder = 'Leave empty for the lowest fee';
  $('to').placeholder = 'Starts with ' + s.prefix + '1';
  $('idle-note').textContent = 'The wallet locks itself after ' + s.idleMinutes + ' minutes without use.';
}

async function route() {
  if (dead) return;
  if (!token) {
    showNoKey();
    offerTick();
    return;
  }
  applyState(await api('/api/state'));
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
window.addEventListener('blur', () => {
  holdRestart();
  updateTitle();
});
window.addEventListener('focus', () => {
  if (!aside && lastSend && lastSend.clear) lastSend = null;
  lookAgain();
  holdRestart();
  updateTitle();
});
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
  // In groups of four, so two wallets are easy to compare. The gaps are drawn, not part of the text.
  const sol = r.door ? r.door.wallet : '';
  $('r-sol').replaceChildren(...(sol.match(/.{1,4}/g) || []).map((part) => {
    const s = document.createElement('span');
    s.textContent = part;
    return s;
  }));
  $('r-sol-t').hidden = $('r-sol-d').hidden = !sol;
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
  const lines = (r.doorLines || []).filter((text) => !sol || !text.includes(sol)).map((text) => {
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
  if (!pay || checking || review || document.body.dataset.view !== 'main') return;
  payNote('');
  const q = pay;
  const j = Pay.judge(q, { network: state.network, now: Math.floor(Date.now() / 1000) });
  // A request the wallet refuses after "Look at it" counts like one put aside (point 22).
  const viaLine = payViaLine;
  if (!j.ok) {
    pay = null;
    payViaLine = false;
    updateTitle();
    say(j.reason);
    if (viaLine) putAside();
    return;
  }
  checking = true;
  const seq = viewSeq;
  try {
    const r = await api('/api/send/check', { to: q.to, amount: q.amount, memo: q.memo || '', network: q.network, expires: q.expires });
    // Drawn only when nothing else is open and the holder is still where they asked (point 8).
    if (pay === q && seq === viewSeq && !review) {
      reviewRequest = requestText(q);
      showReview(r, true);
    }
    else if (pay === q) pay = null;
  } catch (e) {
    if (pay === q) {
      pay = null;
      payViaLine = false;
    }
    updateTitle();
    say(e.message);
    if (viaLine) putAside();
  } finally {
    checking = false;
  }
}

$('pay-look').addEventListener('click', () => {
  if (!waitingReq || pay || review || checking) return;
  if (!state || !state.hasWallet) return say(NOTES.noWallet, true);
  if (!state.unlocked) return say(NOTES.locked, true);
  sendNote = '';
  lastSend = null;
  say('');
  pay = waitingReq;
  waitingReq = null;
  payViaLine = true;
  showAsk();
  runPay();
});

$('pay-aside').addEventListener('click', () => {
  if (!waitingReq) return;
  turnDown(requestText(waitingReq));
  waitingReq = null;
  say('');
  showAsk();
  putAside();
});

window.addEventListener('beforeunload', () => { leaving = true; });

window.addEventListener('hashchange', () => {
  if (dead) return;
  const hash = location.hash;
  // The holder opened the printed address in this tab. It now has the key the normal way.
  if (!token && takeKeyHash(hash)) {
    fromPayLink = false;
    if (outgoing) {
      const p = Pay.parse(outgoing);
      // A request the program already holds comes back to this page through it, once.
      if (p.ok && offerNo === null) pay = p.request;
      outgoing = null;
      offerNo = null;
    }
    stayAlive();
    route().catch((e) => { say(e.message); });
    return;
  }
  if (!Pay.isPayHash(hash)) return;
  history.replaceState(null, '', location.pathname);
  const raw = hash.replace(/^#/, '');
  if (token) {
    takeRequest(raw);
    return;
  }
  if (outgoing) {
    if (raw !== outgoing) say(NOTES.other);
    return;
  }
  const p = Pay.parse(raw);
  if (!p.ok) return say(p.reason);
  outgoing = raw;
  showNoKey();
  offerTick();
});

// Another window of this wallet may have made, opened or locked it. True when this page went on to the right view.
// Without one window (a Mac, a wallet page in a browser tab) it does nothing.
async function lookAgain() {
  if (!oneWindow() || aside || looking || onTheWay.length) return false;
  looking = true;
  try {
    const s = await api('/api/state', null, true);
    if (!state || onTheWay.length) return false;
    showSending(s.sending === true, requestWaits);
    if (state.unlocked && !s.unlocked) {
      applyState(s);
      review = null;
      backToLine();
      say(NOTES.wasLocked, true);
      show('unlock');
      payNote('open');
      return true;
    }
    const changed = s.unlocked !== state.unlocked || s.hasWallet !== state.hasWallet;
    if (!changed || !['start', 'restore', 'unlock'].includes(document.body.dataset.view)) return false;
    say('');
    await route();
    return true;
  } catch {
    /* the next user action reports the problem */
    return false;
  } finally {
    looking = false;
  }
}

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
  if (await lookAgain()) return;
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

// Nothing is copied or dragged out of the page while it shows the words.
for (const type of ['copy', 'cut', 'dragstart']) {
  document.addEventListener(type, (ev) => { if (!dead && !$('v-words').hidden) ev.preventDefault(); });
}

$('words-done').addEventListener('click', () => {
  $('words').textContent = '';
  show('confirm');
});

// Saves a new wallet. When a newer window opened meanwhile, this one stays and says what became of the save.
async function save(path, body) {
  try {
    const s = await api(path, body);
    if (aside) lastWord = NOTES.saved;
    return s;
  } catch (e) {
    if (aside) lastWord = 'Your wallet was not saved. ' + NOTES.older;
    throw e;
  }
}

$('f-confirm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form.querySelector('button[type=submit]'), async () => {
    const words = {};
    for (const input of form.querySelectorAll('input[data-n]')) words[input.dataset.n] = input.value;
    const d = formData(form);
    applyState(await save('/api/create/finish', { words, password: d.password, password2: d.password2 }));
    form.reset();
    if (aside) return;
    say('Wallet saved. Your words are the only backup, so keep the paper safe.', true);
    openMain();
  }, 'Saving, this can take half a minute');
});

$('go-restore').addEventListener('click', () => {
  say('');
  show('restore');
  lookAgain();
});
for (const b of document.querySelectorAll('[data-back]')) b.addEventListener('click', () => { say(''); show('start'); });

$('f-restore').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form.querySelector('button[type=submit]'), async () => {
    const d = formData(form);
    if (await lookAgain()) return;
    applyState(await save('/api/restore', d));
    form.reset();
    if (aside) return;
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
  const s = await api('/api/lock', {});
  if (aside) return;
  applyState(s);
  review = null;
  backToLine();
  show('unlock');
  payNote('open');
  say('Wallet locked. Type your password to open it again.', true);
}));

// The program opens the page in the person's own browser. This window stays with the wallet.
$('update-open').addEventListener('click', (ev) => busy(ev.currentTarget, () => api('/api/update/open', {})));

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
  timers.push(setTimeout(() => { $('copy').textContent = 'Copy address'; }, 1800));
});

$('f-send').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  if (aside || checking || review) return;
  sendNote = '';
  lastSend = null;
  busy(form.querySelector('button[type=submit]'), async () => {
    checking = true;
    const seq = viewSeq;
    try {
      const r = await api('/api/send/check', formData(form));
      // An answer that comes after the holder moved on is dropped (point 8).
      if (seq === viewSeq && !review && document.body.dataset.view === 'main') showReview(r, false);
    } finally {
      checking = false;
    }
  });
});

// The main view is shown only for an open wallet. A wallet that locked itself in the program
// while this page showed a review goes to its unlock view (point 16).
async function confirmOpen() {
  try {
    const s = await api('/api/state', null, true);
    if (s.unlocked || document.body.dataset.view !== 'main') return;
    applyState(s);
    review = null;
    backToLine();
    say('The wallet locked itself. Type your password to open it again.', true);
    show(s.hasWallet ? 'unlock' : 'start');
    payNote('open');
  } catch {
    /* the next user action reports the problem */
  }
}

$('r-back').addEventListener('click', () => {
  // A review whose Send now is on its way was not put aside.
  const fromRequest = !!(review && reviewFromPage) && review !== sendingReview;
  if (fromRequest && review !== triedReview) turnDown(reviewRequest);
  review = null;
  pay = null;
  payViaLine = false;
  if (!aside) lastSend = null;
  say('');
  show('main');
  if (fromRequest) putAside();
  confirmOpen();
});

// Keeps what became of a send for a window that ends before the holder saw it.
function sendEnded(text, clear) {
  lastSend = clear && !aside && document.hasFocus() ? null : { text, clear };
  return text;
}

$('r-send').addEventListener('click', (ev) => {
  // Nothing new goes out of a window that a newer one replaced.
  if (aside) return;
  if (!review) return void route().catch((e) => { say(e.message); });
  const pressed = review;
  // From the press on, the page no longer holds the request of this review (point 16).
  if (reviewFromPage) {
    pay = null;
    payViaLine = false;
  }
  sendNote = '';
  lastSend = null;
  sendingReview = pressed;
  busy(ev.currentTarget, async () => {
    let r;
    try {
      r = await api('/api/send/confirm', { checkId: pressed.checkId, confirmSelf: $('r-self-box').checked });
    } catch (e) {
      triedReview = pressed;
      const what = 'The transfer of ' + pressed.amount + ' LMEOW to ' + pressed.to;
      const text = sendEnded(e.unclear ? what + ' may have gone out. ' + e.message : what + ' did not go out. ' + e.message, !e.unclear);
      // The holder still reads this review: the refusal shows there as before.
      if (review === pressed && document.body.dataset.view === 'review') throw e;
      // The holder moved on, or the wallet was locked. One line in the open view says what became of it (point 17).
      tellSend(text, false);
      return;
    } finally {
      if (sendingReview === pressed) sendingReview = null;
    }
    const text = sendEnded('Your transfer of ' + r.amount + ' LMEOW to ' + r.to + ' went out. Its id is ' + r.txid + '.', true);
    if (review !== pressed || document.body.dataset.view !== 'review') {
      tellSend(text, true);
      return;
    }
    review = null;
    pay = null;
    payViaLine = false;
    $('f-send').reset();
    $('sent-line').textContent = r.amount + ' LMEOW is on its way. It counts once a block includes it, usually within a minute.' +
      (r.fellBack ? ' It went as a first transfer, at the fee you set of ' + r.fee + ' LMEOW.' : '');
    $('sent-to').textContent = r.to;
    $('sent-fee').textContent = r.fee + ' LMEOW';
    $('sent-id').textContent = r.txid;
    show('sent');
  }, pressed.backupEra ? 'Signing, a few seconds' : 'Sending');
});

// The way back from the Sent screen goes by the state the program reports (point 16).
$('sent-ok').addEventListener('click', () => {
  if (!aside) lastSend = null;
  say('');
  route().catch((e) => { say(e.message); });
});

// While this page is shown and has the key, it holds one request open. The desktop wallet stops
// when its last page is closed, and it learns that from this connection ending. The page learns from the
// same connection that the wallet ended. A page that cannot have this connection does not work at all.
async function stayAlive() {
  if (!token || stream !== 'none') return;
  const mine = token;
  stream = 'asked';
  try {
    const r = await ask('/api/alive', { headers: { 'x-wallet-token': mine } });
    if (r.status === 401) {
      if (token === mine) lostKey();
      return;
    }
    if (r.ok && r.body) {
      stream = 'open';
      const reader = r.body.getReader();
      // An event can come in two parts.
      let last = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done || dead) break;
        last = (last + String.fromCharCode(...value)).slice(-100);
        if (last.includes('event: newer')) makeWay();
        if (last.includes('event: older')) stepAside();
      }
    }
  } catch { /* the wallet ended */ }
  die('closed');
}

// The program ends because a newer wallet starts. That one does not have the address yet, so the text promises nothing.
function makeWay() {
  if (dead) return;
  fromPayLink = true;
  waitNote(NOTES.newer, false);
  die('pay-wait');
}

// A newer window of this wallet is open. The key goes from the tab at once, so a reload cannot bring this page back.
// A send is never cut off: the page waits for its answer and keeps the text of it.
function stepAside() {
  if (dead || aside) return;
  aside = true;
  sessionStorage.removeItem('lmeow-k');
  endAside();
  if (dead) return;
  for (const b of document.querySelectorAll('button')) b.disabled = b.id !== 'lock';
  asideLine = sendingReview ? NOTES.asideSend : onTheWay.some((p) => SAVES.includes(p)) ? NOTES.asideSave : NOTES.asideWork;
  say('');
}

function endAside() {
  if (dead || onTheWay.length) return;
  const text = lastWord || (lastSend ? lastSend.text + ' ' + NOTES.older : '');
  asideLine = '';
  fromPayLink = true;
  waitNote(text || NOTES.older, false);
  die('pay-wait', !!text);
}
stayAlive();

let polls = 0;
timers.push(setInterval(async () => {
  if (!state) return;
  if (oneWindow() && (await lookAgain())) return;
  if (!state || !state.unlocked) return;
  polls++;
  try {
    if (!oneWindow() && polls % 2 === 0) {
      const s = await api('/api/state', null, true);
      if (!s.unlocked) {
        applyState(s);
        review = null;
        backToLine();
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
}, 10000));

route().catch((e) => { say(e.message); });
