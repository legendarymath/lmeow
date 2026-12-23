import type { AlertRecord } from './alerts.ts';
import type { Snapshot } from './watcher.ts';
import { fmtCoins, fmtRate, fmtSeconds } from './watcher.ts';
import { esc, fmtAge, fmtInt, fmtTime, shortId } from './html.ts';

export function renderStatusFragment(snap: Snapshot, open: AlertRecord[], recent: AlertRecord[]): string {
  const p = snap.primary;
  const s = p?.status ?? null;
  const polled = snap.nodes.some((n) => n.polledAt > 0);
  const critical = open.filter((a) => a.severity === 'critical').length;

  let verdict: string;
  let tone: string;
  if (!polled) {
    verdict = 'Starting up. The first check is running.';
    tone = 'wait';
  } else if (!s) {
    verdict = 'No node answers. Nothing on this page is live.';
    tone = 'bad';
  } else if (critical > 0) {
    verdict = critical === 1 ? 'Something is wrong. One alert needs you.' : `Something is wrong. ${critical} alerts need you.`;
    tone = 'bad';
  } else if (open.length > 0) {
    verdict = open.length === 1 ? 'Running, with one warning.' : `Running, with ${open.length} warnings.`;
    tone = 'warn';
  } else {
    verdict = 'The network looks healthy.';
    tone = 'ok';
  }

  const facts: string[] = [];
  if (s) {
    const tip = snap.tip;
    facts.push(fact('Height', fmtInt(s.height), tip ? `block ${esc(shortId(tip.id))}` : ''));
    facts.push(
      tip
        ? fact('Last block', fmtAge(snap.now - tip.timestamp).replace(' ago', ''), `ago, at ${esc(fmtTime(tip.timestamp))}`)
        : fact('Last block', 'not read yet', ''),
    );
    const cp = snap.lastCheckpointHeight;
    if (cp === null) {
      facts.push(fact('Last checkpoint', 'none yet', `checkpoints run until block ${fmtInt(snap.checkpointsEnd)}`));
    } else {
      const behind = s.height - cp;
      const note = cp + 10 > snap.checkpointsEnd ? 'checkpoints have ended' : `${fmtInt(behind)} ${behind === 1 ? 'block' : 'blocks'} behind the tip`;
      facts.push(fact('Last checkpoint', fmtInt(cp), note));
    }
    facts.push(fact('Mining power', s.hashrateEstimate !== null ? fmtRate(s.hashrateEstimate) : 'not reported', 'estimate from the node'));
    facts.push(
      fact(
        'Block time',
        snap.avgBlockTime !== null ? fmtSeconds(snap.avgBlockTime) : 'not enough blocks',
        `average of the last 30, target ${fmtSeconds(snap.targetBlockTime)}`,
      ),
    );
  }

  const rows = snap.nodes
    .map((n) => {
      if (!n.status) {
        const since = n.lastOk ? `no answer since ${esc(fmtTime(n.lastOk))}` : n.polledAt ? 'no answer yet' : 'not checked yet';
        return `<tr class="down"><th scope="row">${esc(n.name)}<small>${esc(n.url)}</small></th><td>cannot be reached</td><td>${since}</td></tr>`;
      }
      const st = n.status;
      const checker = st.checker?.disagreement ? 'checker disagrees' : st.checker?.state === 'down' ? 'checker down' : '';
      const flags = [st.syncing ? 'syncing' : '', st.alarm ? 'alarm' : '', checker, n === p ? 'source for this page' : ''].filter(Boolean).join(', ');
      return `<tr><th scope="row">${esc(n.name)}<small>${esc(n.url)}</small></th><td class="num">${fmtInt(st.height)}</td><td>${esc(flags || 'ok')}${st.peers !== null ? `, ${st.peers} peers` : ''}</td></tr>`;
    })
    .join('');

  const supply = s?.supply
    ? `<section class="supply"><h2>Supply</h2><dl class="rows">
<div><dt>Mined so far</dt><dd>${fmtCoins(s.supply.mined)}</dd></div>
<div><dt>Left in the reserve</dt><dd>${fmtCoins(s.supply.reserveRemaining)}</dd></div>
<div><dt>Released for burned tickets</dt><dd>${fmtCoins(s.supply.released)}</dd></div>
<div><dt>Cap</dt><dd>${fmtCoins(s.supply.max)}</dd></div>
</dl></section>`
    : '';

  const openHtml = open.length
    ? `<ol class="open">${open.map((a) => alertItem(a, true)).join('')}</ol>`
    : '<p class="quiet">No open alerts.</p>';
  const recentHtml = recent.length
    ? `<ol class="log">${recent.map((a) => alertItem(a, false)).join('')}</ol>`
    : '<p class="quiet">Nothing has happened yet.</p>';

  return `<section class="band band-city"><div class="wrap band-inner">
<div class="tag">${esc(snap.network)} network</div>
<p class="verdict ${tone}">${esc(verdict)}</p>
<p class="checked status-line ${tone}"><i></i><span>${polled ? `Checked at ${esc(fmtTime(snap.now))}.` : ''}${p ? ` Numbers come from ${esc(p.name)}.` : ''} This page updates every few seconds.</span></p>
</div></section>
${facts.length ? `<section class="metrics"><div class="wrap meters">${facts.join('')}</div></section>` : ''}
<section class="part"><div class="wrap cols">
<section class="alerts"><h2>Open alerts</h2>${openHtml}<h2>Recent</h2>${recentHtml}</section>
<div>
<section class="nodes"><h2>Nodes</h2><table><thead><tr><th scope="col">Node</th><th scope="col">Height</th><th scope="col">State</th></tr></thead><tbody>${rows}</tbody></table></section>
${supply}
</div>
</div></section>`;
}

function fact(label: string, value: string, note: string): string {
  return `<div class="fact"><span class="label">${esc(label)}</span><span class="value">${esc(value)}</span><span class="note">${note}</span></div>`;
}

function alertItem(a: AlertRecord, withAction: boolean): string {
  const t = Date.parse(a.time) / 1000;
  return `<li class="${a.severity}"><span class="when">${esc(fmtTime(t))}</span><span class="sev">${a.severity}</span><p>${esc(a.title)}</p>${withAction || a.severity !== 'resolved' ? `<p class="todo">${esc(a.action)}</p>` : ''}</li>`;
}
