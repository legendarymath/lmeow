'use strict';
// The pay request reader (docs/SPEC.md 13.8). The wallet page loads it as a plain
// script and the node tests import it. It only reads and judges. It never sends.
(() => {
  const MAX_LENGTH = 1024;
  const MAX_AHEAD = 3600;
  const PREFIX = { main: 'lmeow', testnet: 'tlmeow', regtest: 'rlmeow' };
  const ONCE = ['pay', 'network', 'to', 'amount', 'expires'];
  const KEYS = ONCE.concat(['memo']);
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const BECH32M = 0x2bc830a3;
  // 33 bytes of payload, a version byte and the 32 byte hash, are 53 characters, then 6 of checksum.
  const ADDRESS_DATA = 59;

  const no = (why) => ({ ok: false, reason: 'The wallet refused this payment link because ' + why + '.' });

  function polymod(values) {
    const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
    }
    return chk >>> 0;
  }

  function isAddress(text, prefix) {
    if (!text.startsWith(prefix + '1')) return false;
    const data = text.slice(prefix.length + 1);
    if (data.length !== ADDRESS_DATA) return false;
    const words = [];
    for (const c of data) {
      const w = CHARSET.indexOf(c);
      if (w < 0) return false;
      words.push(w);
    }
    // Version 0 in the first five bits, and the one bit of padding at the end is zero.
    if (words[0] !== 0 || (words[52] & 1) !== 0) return false;
    const hrp = [];
    for (const c of prefix) hrp.push(c.charCodeAt(0) >> 5);
    hrp.push(0);
    for (const c of prefix) hrp.push(c.charCodeAt(0) & 31);
    return polymod(hrp.concat(words)) === BECH32M;
  }

  function isMemo(text) {
    if (text.length < 1 || text.length > 80) return false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 0x21 || c > 0x7e) return false;
    }
    return true;
  }

  // The part after # as the browser's form rule reads it. Checks the shape of every value.
  function parse(hash) {
    const raw = String(hash).replace(/^#/, '');
    if (raw.length > MAX_LENGTH) return no('it is too long');
    const seen = Object.create(null);
    for (const [key, value] of new URLSearchParams(raw)) {
      if (!KEYS.includes(key)) return no('it has a part the wallet does not know');
      if (key in seen) return no('a part of it appears twice');
      seen[key] = value;
    }
    for (const key of ONCE) if (!(key in seen)) return no('a part of it is missing');
    if (seen.pay !== '1') return no('it is of a version this wallet cannot read');
    if (!Object.prototype.hasOwnProperty.call(PREFIX, seen.network)) return no('it names no LMEOW network');
    if (!isAddress(seen.to, PREFIX[seen.network])) return no('its address is not a valid LMEOW address of its network');
    if (!/^\d+(\.\d{1,8})?$/.test(seen.amount) || !/[1-9]/.test(seen.amount)) return no('its amount is not a plain LMEOW amount above zero');
    if ('memo' in seen && !isMemo(seen.memo)) return no('its note is not 1 to 80 printable characters without spaces');
    if (!/^\d+$/.test(seen.expires) || !Number.isSafeInteger(Number(seen.expires))) return no('its time limit is not a whole number of seconds');
    return { ok: true, request: Object.assign({}, seen) };
  }

  // The checks that need the wallet: its network and its clock, in unix seconds.
  function judge(request, wallet) {
    if (request.network !== wallet.network) {
      return no('it is for the ' + request.network + ' network and this wallet is on ' + wallet.network);
    }
    const expires = Number(request.expires);
    if (expires < wallet.now) return { ok: false, reason: 'This payment link has run out, so go back to the door page and press the button again.' };
    if (expires - wallet.now > MAX_AHEAD) return no('it stays open for more than an hour');
    return { ok: true };
  }

  // False for a hash that holds no part of a pay request, for example the session key.
  function isPayHash(hash) {
    const raw = String(hash).replace(/^#/, '');
    if (raw === '') return false;
    for (const key of new URLSearchParams(raw).keys()) if (KEYS.includes(key)) return true;
    return false;
  }

  // null when the hash is no pay request at all.
  function read(hash, wallet) {
    if (!isPayHash(hash)) return null;
    const p = parse(hash);
    if (!p.ok) return p;
    const j = judge(p.request, wallet);
    return j.ok ? p : j;
  }

  globalThis.LmeowPay = Object.freeze({ MAX_LENGTH, PREFIX, isPayHash, parse, judge, read });
})();
