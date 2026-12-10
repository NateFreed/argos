/* Settings (owned by the shell): #/settings and #/settings/<page>.
   Pages: device (Add to Home Screen, notifications, devices, test), and the rest. */
import * as push from '/core/push.js';
import { chime } from '/core/audio.js';
import { pages } from '/sectors/settings-pages.js';

export default {
  id: 'settings',
  section: false,
  nav: ctx => [{ path: 'settings', label: 'Settings', icon: 'gear' }],
  tab: { path: 'settings', label: 'Settings', icon: 'gear' },
  render(el, path, ctx) {
    const page = path[0] || '';
    const p = pages[page];
    if (page && p) return p(el, ctx, path.slice(1));
    if (page === 'device') return device(el, ctx);
    return root(el, ctx);
  },
  talk: () => null,
};

/* ---------- the root list ---------- */
const ROWS = [
  ['notifications', 'bell', 'Notifications', 'Per sector and kind, quiet hours'],
  ['device', 'phone', 'This device', 'Add to Home Screen, notifications, test'],
  ['calendar', 'cal', 'Calendar', 'Sources, school options, reminders'],
  ['time', 'clock', 'Time zone', 'Automatic, or one you pick'],
  ['places', 'pin', 'Where you usually are', 'Your typical week, for planning'],
  ['layout', 'list', 'Layout', 'Tiles, with Remove and Undo'],
  ['app', 'gear', 'Sectors and names', 'Your name, the box, sectors, Claude'],
  ['engines', 'cpu', 'On the box vs. Claude', 'What was handled where'],
  ['schedules', 'clock', 'Schedules', 'Briefs and checks, and what runs them'],
  ['accounts', 'mail', 'Accounts', 'Mail accounts the box watches'],
];

function root(el, ctx) {
  const { h, ic } = ctx;
  const results = h('div', { class: 'srch-r' });
  const input = h('input', { type: 'search', placeholder: 'Every conversation, brief, board item and email', autocomplete: 'off', enterkeyhint: 'search', 'aria-label': 'Search everything said' });
  let t = null, seq = 0;
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => search(input.value, results, ctx, ++seq, () => seq), 250); });
  el.append(
    h('div', { class: 'hdr' }, h('div', null, h('h1', { class: 'large' }, 'Settings'))),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Search everything said'),
      h('label', { class: 'srch' }, ic('search', 18, 2), input), results),
    h('section', { class: 'sec' }, h('div', { class: 'group set' }, ROWS.map(([id, icn, name, sub]) =>
      h('button', { class: 'li', type: 'button', on: { click: () => ctx.go('#/settings/' + id) } },
        ic(icn, 20, 1.8, 'm'), h('div', { class: 'li-b' }, h('div', null, name), h('div', { class: 'sub' }, sub)), ic('right', 16, 2, 'm'))))),
    h('p', { class: 'proto' }, `Version `, h('span', { id: 'set-version' }, '…')));
  import('/core/updates.js').then(u => u.ready.then(v => { const s = el.querySelector('#set-version'); if (s) s.textContent = v || 'unknown'; }));
}

const KIND_WORD = { message: 'Said', messages: 'Said', brief: 'Brief', briefs: 'Brief', board: 'Board', task: 'To-do', tasks: 'To-do', mail: 'Email' };
async function search(q, out, ctx, mine, cur) {
  const { h, ic } = ctx;
  q = q.trim();
  if (q.length < 2) { out.replaceChildren(); return; }
  let r = null, failed = false;
  try { r = await ctx.api('/api/search?q=' + encodeURIComponent(q)); } catch (e) { failed = e.status === 404 ? 'missing' : 'error'; }
  if (mine !== cur()) return;
  if (failed) { out.replaceChildren(h('div', { class: 'group set' }, h('div', { class: 'empty' }, failed === 'missing' ? 'Search isn’t on the box yet.' : 'Search didn’t answer. Try again.'))); return; }
  const list = Array.isArray(r) ? r : r && Array.isArray(r.results) ? r.results : [];
  if (!list.length) { out.replaceChildren(h('div', { class: 'group set' }, h('div', { class: 'empty' }, `Nothing found for “${q}”.`))); return; }
  out.replaceChildren(h('div', { class: 'group set sr' }, list.slice(0, 30).map(x => {
    const text = x.snippet || x.text || x.title || '';
    const where = [KIND_WORD[x.kind] || x.kind, x.thread || x.who || x.author, x.created_at || x.ts ? ctx.fmt.ago(x.created_at || x.ts) : ''].filter(Boolean).join(' · ');
    return h('button', { class: 'li', type: 'button', on: { click: () => openResult(x, ctx) } },
      h('div', { class: 'li-b' }, h('div', null, ctx.marked ? ctx.marked(text, q) : markedText(h, text, q)), h('div', { class: 'sub' }, where)), ic('right', 16, 2, 'm'));
  })), h('p', { class: 'foot' }, ctx.mark('nuc', { verb: 'Searched' })));
}
function markedText(h, text, q) {
  const words = q.toLowerCase().split(/\s+/).filter(w => w.length > 1);
  const s = String(text); const low = s.toLowerCase(); const out = []; let i = 0;
  while (i < s.length) {
    let best = -1, len = 0;
    for (const w of words) { const j = low.indexOf(w, i); if (j >= 0 && (best < 0 || j < best)) { best = j; len = w.length; } }
    if (best < 0) { out.push(s.slice(i)); break; }
    out.push(s.slice(i, best), h('mark', null, s.slice(best, best + len))); i = best + len;
  }
  return out;
}
function openResult(x, ctx) {
  const k = x.kind;
  if ((k === 'message' || k === 'messages') && x.thread) ctx.talk({ thread: x.thread, name: x.thread_title || x.thread });
  else if (k === 'brief' || k === 'briefs') ctx.go('#/secretary/briefs/' + (x.id ?? 'latest'));
  else if (k === 'task' || k === 'tasks') ctx.go('#/secretary/task/' + x.id);
  else if (k === 'mail') ctx.go('#/secretary/mail/' + x.id);
  else if (k === 'board') ctx.go('#/secretary/sector');
}

/* ---------- This device: the step-1 onboarding, kept ---------- */
export function back(ctx, label = 'Settings', hash = '#/settings') {
  const { h, ic } = ctx;
  return h('div', { class: 'navbar' }, h('button', { class: 'back', type: 'button', on: { click: () => ctx.go(hash) } }, ic('left', 22, 2.2), label));
}

function device(el, ctx) {
  const { h, ic, fmt } = ctx;
  const label = push.deviceLabel();
  let reg = null, key = null, mySub = null, alive = true;
  const installHow = h('div', { class: 'sub' });
  const installState = h('span', { class: 'v' });
  const notifyDetail = h('div', { class: 'sub' }, 'Checking…');
  const notifyState = h('span', { class: 'v' });
  const notifyOn = h('button', { class: 'mini-btn', type: 'button', hidden: true }, 'Turn on');
  const notifyOff = h('button', { class: 'txt-btn danger', type: 'button', hidden: true }, 'Turn off notifications on this device');
  const sendNow = h('button', { class: 'btn fill', type: 'button', disabled: true }, 'Send test notification');
  const sendLater = h('button', { class: 'btn gray', type: 'button', disabled: true }, 'Send in 10 seconds');
  const result = h('p', { class: 'foot', role: 'status', 'aria-live': 'polite' });
  const devices = h('div', { class: 'group set' }, h('div', { class: 'empty' }, 'No devices yet.'));
  const awake = h('button', { class: 'mini-btn', type: 'button', 'aria-pressed': 'false' }, 'Off');

  el.append(back(ctx),
    h('div', { class: 'hdr' }, h('div', null, h('h1', { class: 'large' }, 'This device'))),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Set up this device'),
      h('div', { class: 'group set' },
        h('div', { class: 'li' }, h('span', { class: 'onb-n' }, '1'), h('div', { class: 'li-b' }, h('div', null, 'Add to Home Screen'), installHow), installState),
        h('div', { class: 'li' }, h('span', { class: 'onb-n' }, '2'), h('div', { class: 'li-b' }, h('div', null, 'Turn on notifications'), notifyDetail), notifyOn, notifyState))),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Test'),
      h('div', { class: 'card pad-card' }, h('div', { class: 'd-acts' }, sendNow, sendLater),
        h('p', { class: 'foot' }, 'After “Send in 10 seconds”, lock your phone. The notification should show on the Lock Screen and on your Watch.'), result)),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Devices'), devices, notifyOff),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'App checks'),
      h('div', { class: 'group set' },
        h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, 'Play a sound'), h('div', { class: 'sub' }, 'Should play even with the Silent switch on.')),
          h('button', { class: 'mini-btn', type: 'button', on: { click: e => { if (!chime()) e.currentTarget.textContent = 'No audio'; } } }, 'Play')),
        h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, 'Keep the screen awake'), h('div', { class: 'sub' }, 'Used during voice conversations.')), awake))));

  const renderInstall = s => {
    const ua = navigator.userAgent;
    const macSafari = !s.ios && /Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome\/|Edg\//.test(ua);
    installState.textContent = s.standalone ? 'Done' : '';
    installHow.textContent = s.standalone ? 'Running as an installed app.'
      : s.ios ? 'In Safari, tap Share, then “Add to Home Screen”. Then open the app from the Home Screen and come back to step 2.'
      : macSafari ? 'In Safari: File › Add to Dock, then open it from the Dock. (Optional on a Mac: Safari can show notifications too.)'
      : 'Optional on a computer. In Chrome: the install icon in the address bar.';
  };
  const renderNotify = () => {
    const s = push.support(), on = !!mySub;
    notifyState.textContent = on ? 'On' : '';
    notifyOn.hidden = true; notifyOff.hidden = !on;
    notifyDetail.classList.remove('err');
    if (on) notifyDetail.textContent = `This device (${label}) gets notifications.`;
    else if (!s.push) notifyDetail.textContent = s.ios && !s.standalone ? 'Do step 1 first: on iPhone and iPad, notifications work only in the Home Screen app.' : 'This browser can’t receive notifications.';
    else if (s.permission === 'denied') { notifyDetail.classList.add('err'); notifyDetail.textContent = s.ios ? `Notifications are blocked. Turn them on in Settings › Notifications › ${ctx.boxName}.` : 'Notifications are blocked for this site. Allow them in the browser’s site settings, then reload.'; }
    else if (!reg || !key) notifyDetail.textContent = 'Connecting to the box…';
    else { notifyDetail.textContent = 'Tap Turn on, then Allow.'; notifyOn.hidden = false; }
    sendNow.disabled = sendLater.disabled = !on;
  };
  notifyOn.addEventListener('click', () => {
    // No await before subscribe(): iOS ties the permission prompt to this tap.
    push.turnOn(reg, key, label).then(sub => { mySub = sub; }).catch(err => {
      notifyDetail.classList.add('err');
      notifyDetail.textContent = Notification.permission === 'denied' ? 'You chose Don’t Allow. ' + (push.support().ios ? `Turn it on in Settings › Notifications › ${ctx.boxName}.` : 'Allow it in the site settings.') : `Couldn’t turn on: ${err.message || err}`;
    }).finally(() => { if (mySub) renderNotify(); loadDevices(); });
  });
  notifyOff.addEventListener('click', async () => { await push.turnOff(reg).catch(() => {}); mySub = null; renderNotify(); loadDevices(); });
  const showResults = results => {
    result.replaceChildren(...(results.length ? results.flatMap((r, i) => [i ? h('br') : null, h('span', { class: r.ok ? 'good' : 'bad' },
      `${r.label || 'Device ' + r.id}: ${r.ok ? `accepted by ${r.service} (${r.status})` : r.removed ? 'subscription gone, removed' : `failed (${r.status || 'network'}${r.error ? ', ' + r.error.slice(0, 80) : ''})`}`)]) : ['No devices to send to.']));
  };
  sendNow.addEventListener('click', async () => { result.textContent = 'Sending…'; try { showResults((await push.sendTest(0)).results); } catch (e) { result.textContent = `Couldn’t send: ${e.message}`; } loadDevices(); });
  sendLater.addEventListener('click', async () => {
    try {
      await push.sendTest(10);
      let n = 10; result.textContent = `Sending in ${n} s. Lock your phone now.`;
      const t = setInterval(() => { n--; if (!alive) return clearInterval(t); if (n > 0) result.textContent = `Sending in ${n} s. Lock your phone now.`; else { clearInterval(t); result.textContent = 'Sent. The results are under Devices.'; setTimeout(loadDevices, 3000); } }, 1000);
    } catch (e) { result.textContent = `Couldn’t schedule: ${e.message}`; }
  });
  async function loadDevices() {
    let list;
    try { list = (await ctx.api('/api/push/devices')).devices; } catch { return; }
    if (!alive) return;
    if (!list.length) { devices.replaceChildren(h('div', { class: 'empty' }, 'No devices yet.')); return; }
    const time = v => new Date(v).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    devices.replaceChildren(...list.map(d => {
      const ok = d.lastStatus >= 200 && d.lastStatus < 300;
      const dot = h('span', { class: 'dot' }); dot.style.background = d.lastStatus == null ? 'var(--later)' : ok ? 'var(--done)' : 'var(--urgent)';
      return h('div', { class: 'li' }, dot, h('div', { class: 'li-b' },
        h('div', null, d.label || `Device ${d.id}`, mySub && mySub.endpoint.endsWith(d.tail) ? h('span', { class: 'you' }, '  This device') : null),
        h('div', { class: 'sub' }, `${d.service} · added ${time(d.createdAt)}` + (d.lastSentAt ? ` · last ${time(d.lastSentAt)}: ${ok ? `accepted (${d.lastStatus})` : `failed (${d.lastStatus || 'network'}${d.lastError ? ', ' + d.lastError.slice(0, 60) : ''})`}` : ''))));
    }));
  }
  import('/core/wakelock.js').then(w => {
    if (!w.wakeLockSupported()) { awake.disabled = true; return; }
    awake.addEventListener('click', async () => {
      const on = awake.getAttribute('aria-pressed') !== 'true';
      const got = on ? await w.keepAwake() : (await w.letSleep(), false);
      awake.setAttribute('aria-pressed', String(got)); awake.textContent = got ? 'On' : 'Off';
    });
  });

  (async () => {
    const s = push.support();
    renderInstall(s); renderNotify(); loadDevices();
    if (!('serviceWorker' in navigator)) return;
    try {
      reg = await navigator.serviceWorker.ready;
      key = (await ctx.api('/api/push/key')).publicKey;
      if (s.push) mySub = await push.sync(reg, key, label);
    } catch (e) { notifyDetail.textContent = `Couldn’t reach the box: ${e.message || e}`; return; }
    if (alive) { renderNotify(); loadDevices(); }
  })();
  return () => { alive = false; };
}
