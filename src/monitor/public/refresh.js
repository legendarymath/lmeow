(() => {
  const live = document.getElementById('live');

  if (live && live.dataset.refresh) {
    let failedSince = null;
    const note = document.createElement('p');
    note.className = 'monitor-down';
    note.hidden = true;
    live.before(note);

    setInterval(async () => {
      try {
        const res = await fetch(live.dataset.refresh, { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        live.innerHTML = await res.text();
        live.classList.remove('stale');
        note.hidden = true;
        failedSince = null;
      } catch {
        if (!failedSince) failedSince = new Date();
        live.classList.add('stale');
        note.textContent = `The monitor itself stopped answering at ${failedSince.toLocaleTimeString()}. Everything below is from before then and is not live.`;
        note.hidden = false;
      }
    }, 5000);
  }

  // The latest blocks list on the explorer's first page refreshes itself. Only the summary,
  // the rows and the page links are replaced, and a part that holds the keyboard focus is left alone.
  const box = document.getElementById('ex-live');
  if (box && box.dataset.refresh) {
    const url = box.dataset.refresh;
    const EVERY = 5000;
    const LONGEST = 60000;
    let wait = EVERY;
    let timer = 0;
    let busy = false;
    const note = document.createElement('p');
    note.className = 'monitor-down';
    note.setAttribute('role', 'status');
    note.hidden = true;
    box.before(note);

    const topHeight = () => {
      let top = -1;
      for (const tr of document.querySelectorAll('#ex-rows tr[data-height]')) top = Math.max(top, Number(tr.dataset.height));
      return top;
    };

    const swap = (doc) => {
      const before = topHeight();
      const focused = document.activeElement;
      for (const id of ['ex-summary', 'ex-rows', 'ex-pager']) {
        const fresh = doc.getElementById(id);
        const old = document.getElementById(id);
        if (!fresh || !old || (focused && old.contains(focused))) continue;
        old.replaceChildren(...Array.from(fresh.childNodes, (n) => document.importNode(n, true)));
      }
      if (before < 0) return;
      for (const tr of document.querySelectorAll('#ex-rows tr[data-height]')) {
        if (Number(tr.dataset.height) > before) tr.classList.add('fresh');
      }
    };

    const later = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(run, ms);
    };

    async function run() {
      if (document.hidden || busy) return;
      busy = true;
      try {
        const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
        if (!res.ok) throw new Error(String(res.status));
        swap(new DOMParser().parseFromString(await res.text(), 'text/html'));
        wait = EVERY;
        note.hidden = true;
        box.classList.remove('stale');
      } catch {
        wait = Math.min(LONGEST, wait * 2);
        if (wait >= EVERY * 4) box.classList.add('stale');
        note.textContent = 'The newest blocks could not be loaded just now. The explorer keeps trying by itself.';
        note.hidden = false;
      } finally {
        busy = false;
        if (!document.hidden) later(wait);
      }
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) clearTimeout(timer);
      else later(500);
    });
    later(wait);
  }

  // The rows per page menu. A pick with the mouse or a finger opens that page at once.
  // A keyboard pick waits for Enter or the Show button, so arrow keys can move through the choices.
  // The last pick is remembered on this device and used when a link carries no choice.
  const select = document.querySelector('form.per select');
  if (select && select.form) {
    const KEY = 'lmeow-explorer-per';
    const allowed = Array.from(select.options, (o) => o.value);
    const form = select.form;
    let stored = null;
    try {
      stored = localStorage.getItem(KEY);
    } catch {
      stored = null;
    }
    const params = new URLSearchParams(location.search);
    if (!params.has('per') && stored && allowed.includes(stored) && stored !== select.value) {
      params.set('per', stored);
      params.delete('page');
      location.replace(`${location.pathname}?${params.toString()}`);
      return;
    }
    const remember = () => {
      try {
        localStorage.setItem(KEY, select.value);
      } catch {
        // Storage can be off. The choice still travels in the address.
      }
    };
    let byKey = false;
    form.addEventListener('submit', remember);
    select.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        remember();
        form.submit();
      } else {
        byKey = true;
      }
    });
    select.addEventListener('pointerdown', () => {
      byKey = false;
    });
    select.addEventListener('change', () => {
      if (byKey) return;
      remember();
      form.submit();
    });
  }
})();
