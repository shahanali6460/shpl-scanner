// Phone scanner: camera / likh kar CN scan -> Apps Script bridge -> Stock Out / Return In. Is page mein koi secret nahi;
// link + key sirf is phone ke localStorage mein rehte hain (aap ke apne daale hue).
const $ = (id) => document.getElementById(id);
const BRIDGE = /^https:\/\/script\.google\.com\/(a\/[A-Za-z0-9.-]+\/)?macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/;
const MODES = { hand: 'Hand Deliver', return: 'Return' }, COLORS = { hand: '#2a6df4', return: '#e0572f' };
const CFG_KEY = 'shpl_cfg', QUEUE_KEY = 'shpl_queue';

// ---------- helpers ----------
const cfg = { get() { try { return JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch { return {}; } }, set(o) { localStorage.setItem(CFG_KEY, JSON.stringify(o)); }, clear() { localStorage.removeItem(CFG_KEY); } };
const queue = { get() { try { return JSON.parse(localStorage.getItem(QUEUE_KEY)) || []; } catch { return []; } }, set(q) { localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-500))); } };
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (v == null || v === false) continue; if (k === 'class') n.className = v; else if (k === 'style') n.setAttribute('style', v); else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? '' : v); }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
  return n;
}
const fill = (n, ...kids) => { n.replaceChildren(...kids.flat().filter((c) => c != null && c !== false)); return n; };
const timeOf = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); };
const dateOf = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''; };

/** Scanner / QR text -> saaf tracking code (extension jaisa hi logic). */
export function normalizeCode(raw) {
  let t = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) {
    let u; try { u = new URL(t); } catch { return null; }
    const parts = [...u.searchParams.values(), ...u.pathname.split('/')].map((x) => x.trim()).filter((x) => /^[A-Za-z0-9-]{6,}$/.test(x));
    if (!parts.length) return null;
    t = parts.sort((a, b) => (/\d/.test(b) ? 1 : 0) - (/\d/.test(a) ? 1 : 0) || b.length - a.length)[0];
  }
  t = t.replace(/\s+/g, '');
  return t.length < 4 || t.length > 64 || !/^[A-Za-z0-9#\-_/.]+$/.test(t) ? null : t;
}

let audio = null;
function feedback(kind) {
  try { navigator.vibrate?.(kind === 'tick' ? 25 : kind === 'ok' ? 60 : kind === 'warn' ? [80, 60, 80] : [300]); } catch { /* vibrate nahi */ }
  try {
    audio = audio || new AudioContext(); let t = audio.currentTime;
    for (const [f, ms] of { tick: [[1200, 35]], ok: [[880, 90]], warn: [[600, 110], [600, 110]], error: [[220, 350]] }[kind] || []) { const o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = f; g.gain.value = 0.15; o.connect(g); g.connect(audio.destination); o.start(t); o.stop(t + ms / 1000); t += ms / 1000 + 0.06; }
  } catch { /* audio nahi */ }
}
/** Scan ka nateeja sirf scanner (camera) ke border par: green = save, red = duplicate / error, yellow = order nahi mila. */
let flashTimer = null;
const RED = new Set(['duplicate', 'error', 'invalid']), YELLOW = new Set(['unmatched', 'offline', 'notfound']);
function flash(statuses) {
  const list = [].concat(statuses).filter((x) => x && x !== 'wait'); if (!list.length) return;
  const kind = list.some((x) => RED.has(x)) ? 'bad' : list.some((x) => YELLOW.has(x)) ? 'mid' : 'good';
  const r = $('reader'); if (!r) return;
  r.classList.remove('good', 'bad', 'mid'); r.classList.add(kind);
  clearTimeout(flashTimer); flashTimer = setTimeout(() => r.classList.remove('good', 'bad', 'mid'), 1600);
}
/** Return "hamara nahi" (Shopify me order nahi mila) = yellow; Shopify check na ho saka = red. */
const flashKey = (c) => (c.status === 'rejected' ? (c.reason === 'not_ours' ? 'notfound' : 'error') : c.status);

// ---------- bridge ----------
let apiChain = Promise.resolve();
const isBusy = (j) => j && (j.error === 'busy' || /lock timeout|another process/i.test(String(j.message || '')));
/** Saari requests ek ke baad ek (phone khud server par bheed nahi lagata); server "masroof" kahe to chupke se dobara koshish. */
const DIRECT = { remove: 1, assign: 1 }; // hatana / product chunna scans ki line ke peeche intezar nahi karte (server ka lock phir bhi sheet ko mehfooz rakhta hai)
export function api(action, body = {}) {
  if (DIRECT[action]) return apiOnce(action, body);
  const run = () => apiOnce(action, body), p = apiChain.then(run, run);
  apiChain = p.catch(() => {}); return p;
}
async function apiOnce(action, body) {
  const c = cfg.get(); if (!c.url || !c.key) throw Object.assign(new Error('Pehle setup karein.'), { kind: 'config' });
  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 50000);
    let res;
    try { res = await fetch(c.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, action, key: c.key }), redirect: 'follow', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: ctl.signal }); }
    catch { throw Object.assign(new Error('Internet / server tak nahi pahunch saka.'), { kind: 'network' }); } finally { clearTimeout(timer); }
    let j; try { j = await res.json(); } catch { throw Object.assign(new Error('Script ne sahi jawab nahi diya (deploy mein "Anyone" chunna tha?).'), { kind: 'deploy' }); }
    if (isBusy(j)) { if (attempt < 5) { await new Promise((r) => setTimeout(r, 1200 * (attempt + 1))); continue; } throw Object.assign(new Error('Server abhi masroof hai, scan queue mein rakh liya — khud dobara jayega.'), { kind: 'network' }); } // queue + auto-retry
    if (!j || j.ok === false) throw Object.assign(new Error(j?.message || 'Script error.'), { kind: j?.error || 'script' });
    return j;
  }
}

// ---------- state ----------
const normKey = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
let mode = 'hand', products = [], todayDate = '', camera = null, delArm = null, sending = false, listTimer = null;
const known = new Map();      // "mode:KEY" -> ledger row (pehle scan ho chuke parcels; server se + is session ke) — foran duplicate dikhane ke liye
const removing = new Set();  // "mode:KEY" jo hataye ja rahe hain (list dobara na dikhaye)
const inflight = new Set();   // "mode:KEY" jo bheje ja rahe hain
const seenAt = new Map();     // KEY -> camera ne aakhri baar kab dekha (jab tak barcode screen par hai dobara nahi gina jata)
let pending = [], cards = [];

const money = (t) => String(t || '');
const when = (s) => `${s.day && s.day === todayDate ? 'aaj' : dateOf(s.day)} ${timeOf(s.at)}`.trim();
function paintMode() { $('mHand').classList.toggle('on', mode === 'hand'); $('mReturn').classList.toggle('on', mode === 'return'); }
function paintTotals(t) { $('totals').textContent = t ? `Aaj: 🚚 ${t.hand} · ↩ ${t.ret}` : ''; }
let retryTimer = null;
function paintQueue() { const n = queue.get().length; $('queueMsg').hidden = !n; $('queueMsg').textContent = n ? `⏳ ${n} scan queue mein hain — khud dobara bheje ja rahe hain.` : ''; if (n && !retryTimer) retryTimer = setTimeout(() => { retryTimer = null; pump(); }, 12000); }

function productPicker(scan, after) {
  if (!products.length) return null;
  const sel = el('select', {}, el('option', { value: '' }, 'Product chunein…'), products.map((p) => el('option', { value: p }, p))), qty = el('input', { type: 'number', min: '1', value: '1', 'aria-label': 'Quantity' });
  return el('div', { class: 'assign' }, sel, qty, el('button', { class: 'btn sm', onclick: async (e) => {
    if (!sel.value || !(Number(qty.value) > 0)) return; e.target.disabled = true;
    try { const r = await api('assign', { code: scan.code, mode: scan.mode, lines: [{ product: sel.value, qty: Math.round(Number(qty.value)) }] }); paintTotals(r.today); known.set(scan.mode + ':' + normKey(scan.code), r.scan); after?.(r.scan); renderHistory(); flash('saved'); } catch (err) { $('listMsg').textContent = err.message; e.target.disabled = false; }
  } }, 'Save'));
}

// ---------- result cards (har scan ka apna card, naye upar) ----------
const LOOKUP_NOTE = {
  off: 'Script mein Shopify ka token nahi laga, is liye order khud nahi dhoonda ja saka. (Guide ka "Shopify token" step karein.)',
  miss: 'Shopify mein is tracking wala order nahi mila. Check karein ke order ki fulfillment mein ye CN / tracking number likha hai.',
  skipped: 'Abhi thori der pehle dhoonda tha, nahi mila. "Dobara dhoondein" dabayein.',
  error: 'Shopify se jawab nahi aaya.',
};
function lineEls(c, s) {
  const warn = new Set((c.warnings || []).filter((x) => x.startsWith('product_not_found:')).map((x) => x.slice(18)));
  return s.lines?.length ? el('ul', { class: 'lines' }, s.lines.map((l) => el('li', {}, el('b', {}, `${l.qty} ×`), ' ', l.product, warn.has(l.product) ? el('span', { class: 'tag' }, ' ⚠ sheet mein nahi') : null))) : null;
}
function renderCard(c) {
  const s = c.scan, st = c.status, color = { saved: '#0aac23', duplicate: '#dc3c3d', unmatched: '#f2a600', wait: '#2a6df4', offline: '#f2a600', error: '#dc3c3d', invalid: '#dc3c3d', rejected: '#dc3c3d' }[st];
  const title = { saved: c.mode === 'hand' ? '✓ SAVE — Stock Out me likha gaya' : '✓ SAVE — Return In me likha gaya', duplicate: '⛔ DUPLICATE — ye parcel pehle scan ho chuka hai', unmatched: '⚠ Order nahi mila (scan save hai)', wait: '⏳ Order dhoond raha hun…', offline: '⏳ Internet nahi — queue mein rakh liya', error: '✕ Error', invalid: '✕ Ye tracking code sahi nahi lagta', rejected: c.reason === 'not_ours' ? '⛔ Ye parcel hamara nahi — Return enter NAHI hua' : '⛔ Return enter nahi hua — Shopify se check nahi ho saka' }[st];
  c.el.style.setProperty('--c', color);
  fill(c.el,
    el('div', { class: 'row between' }, el('span', { class: 'code' }, c.code), el('span', { class: 'pill', style: `--c:${COLORS[c.mode] || COLORS.hand}` }, MODES[c.mode])),
    el('p', { class: 'strong big' }, title),
    st === 'duplicate' && s ? el('p', { class: 'dupwhen' }, `Pehla scan: ${when(s)} ${s.source === 'pc' ? '💻' : '📱'}. Dobara nahi gina.`) : null,
    st === 'error' || st === 'invalid' ? el('p', { class: 'muted' }, c.message || '') : null,
    st === 'rejected' ? el('p', { class: 'muted' }, c.reason === 'not_ours' ? 'Shopify me is tracking ka koi order nahi mila, is liye ye parcel Return me nahi likha gaya.' : c.reason === 'shopify_off' ? 'Script me Shopify ka token nahi laga, is liye parcel check nahi ho sakta. (Guide ka "Shopify token" step karein.)' : 'Shopify ne jawab nahi diya' + (c.lookupMessage ? ' (' + c.lookupMessage + ')' : '') + '. Thori der baad dobara scan karein.') : null,
    st === 'rejected' ? el('div', { class: 'row' }, el('button', { class: 'btn sm', onclick: (e) => retry(c, e.target) }, '🔄 Dobara check karein')) : null,
    st === 'unmatched' ? el('p', { class: 'muted' }, (LOOKUP_NOTE[c.lookup] || '') + (c.lookup === 'error' && c.lookupMessage ? ' ' + c.lookupMessage : '')) : null,
    s && (s.order || s.customer || s.city || s.total || s.worker) ? el('dl', {}, el('dt', {}, 'Dispatch worker'), el('dd', {}, s.worker || '— (dispatch tag nahi mila)'), s.order ? [el('dt', {}, 'Order'), el('dd', {}, s.order)] : null,
      s.order ? [el('dt', {}, 'Order date'), el('dd', {}, dateOf(s.orderDay) || '—')] : null,
      s.order && c.mode !== 'return' ? [el('dt', {}, 'Dispatch date'), el('dd', {}, dateOf(s.dispatchDay) || '—')] : null,
      s.order && c.mode === 'return' ? [el('dt', {}, 'Deliver date'), el('dd', {}, dateOf(s.handDay || s.dispatchDay) || '—')] : null,
      s.order && c.mode === 'return' ? [el('dt', {}, 'Return date'), el('dd', {}, dateOf(s.day) || '—')] : null, s.customer ? [el('dt', {}, 'Customer'), el('dd', {}, s.customer)] : null, s.city ? [el('dt', {}, 'City'), el('dd', {}, s.city)] : null, s.total ? [el('dt', {}, 'Amount'), el('dd', {}, money(s.total))] : null) : null,
    s ? lineEls(c, s) : null,
    s ? el('p', { class: 'muted small' }, `Scan: ${when(s)}`) : null,
    st === 'unmatched' ? el('div', { class: 'row' }, el('button', { class: 'btn sm', onclick: (e) => retry(c, e.target) }, '🔄 Dobara dhoondein')) : null,
    st === 'unmatched' && s ? productPicker(s, (s2) => { c.scan = s2; c.status = 'saved'; renderCard(c); }) : null);
}
function addCard(c) {
  c.el = el('section', { class: 'card result', role: 'status' }); cards.unshift(c); renderCard(c);
  $('cards').prepend(c.el); while (cards.length > 30) cards.pop().el.remove();
  return c;
}
function settle(c, r) { // r = { status, scan, lookup, lookupMessage }
  c.status = { ok: 'saved', resolved: 'saved', duplicate: 'duplicate', unmatched: 'unmatched', invalid: 'invalid', rejected: 'rejected' }[r.status] || 'error'; c.reason = r.reason;
  c.scan = r.scan || c.scan; c.lookup = r.lookup; c.lookupMessage = r.lookupMessage; c.warnings = r.warnings || c.warnings;
  if (r.scan && r.status !== 'invalid') known.set(c.mode + ':' + normKey(c.code), r.scan);
  renderCard(c); return c.status;
}
async function retry(c, btn) {
  btn.disabled = true; btn.textContent = 'Dhoond raha hun…';
  try { const r = await api('scan', { code: c.code, mode: c.mode, source: 'phone', at: new Date().toISOString(), force: true }); todayDate = r.todayDate || todayDate; paintTotals(r.today); settle(c, r); renderHistory(); flash(flashKey(c)); feedback(c.status === 'saved' ? 'ok' : c.status === 'rejected' ? 'error' : 'warn'); }
  catch (e) { btn.disabled = false; btn.textContent = c.status === 'rejected' ? '🔄 Dobara check karein' : '🔄 Dobara dhoondein'; c.lookup = 'error'; c.lookupMessage = e.message; renderCard(c); }
}

// ---------- scan flow: pehchan -> foran card -> batch mein server ----------
/** quiet = camera (koi bhi anjaan QR chup chap chhor do). */
function enqueue(raw, { quiet = false } = {}) {
  const code = normalizeCode(raw);
  if (!code) { if (!quiet) { addCard({ code: String(raw).slice(0, 30), mode, status: 'invalid', message: 'Ye tracking code nahi lagta.' }); flash('invalid'); feedback('error'); } return; }
  const key = normKey(code), tag = mode + ':' + key;
  if (inflight.has(tag)) return;
  const k = known.get(tag);
  if (k && k.status === 'ok') { addCard({ code, mode, status: 'duplicate', scan: k }); flash('duplicate'); feedback('warn'); return; } // server ko poochne ki zaroorat nahi
  const c = addCard({ code, mode, status: 'wait', scan: null }); inflight.add(tag); feedback('tick');
  pending.push({ c, code, mode, tag, at: new Date().toISOString() }); pump();
}
const handle = (raw) => enqueue(raw);
async function pump() {
  if (sending) return; sending = true;
  try {
    await flushQueue();
    while (pending.length) {
      const batch = pending.splice(0, 40); let worst = 'ok';
      try {
        const r = await api('apply', { scans: batch.map((b) => ({ code: b.code, mode: b.mode, source: 'phone', at: b.at })) });
        todayDate = r.todayDate || todayDate; paintTotals(r.today);
        batch.forEach((b, i) => { const res = r.results?.[i] || { status: 'error' }; const st = settle(b.c, { ...res, warnings: r.warnings, lookupMessage: res.lookup === 'error' ? r.lookupMessage : '' }); if (st === 'invalid' || st === 'error' || st === 'rejected') worst = 'error'; else if (st !== 'saved' && worst === 'ok') worst = 'warn'; inflight.delete(b.tag); });
      } catch (e) {
        batch.forEach((b) => inflight.delete(b.tag));
        if (e.kind === 'network') { queue.set([...queue.get(), ...batch.map((b) => ({ code: b.code, mode: b.mode, at: b.at }))]); batch.forEach((b) => { b.c.status = 'offline'; renderCard(b.c); }); paintQueue(); worst = 'warn'; }
        else { batch.forEach((b) => { b.c.status = 'error'; b.c.message = e.message; renderCard(b.c); }); worst = 'error'; }
      }
      flash(batch.map((b) => flashKey(b.c))); feedback(worst);
    }
  } finally { sending = false; if (pending.length) pump(); }
  renderHistory();
}
async function flushQueue() {
  const q = queue.get(); if (!q.length) return;
  try {
    const r = await api('apply', { scans: q.slice(0, 100).map((x) => ({ code: x.code, mode: x.mode, source: 'phone', at: x.at })) });
    (r.results || []).forEach((res, i) => { if (res.scan && res.status !== 'invalid') known.set(q[i].mode + ':' + normKey(q[i].code), res.scan); });
    queue.set(q.slice(100)); todayDate = r.todayDate || todayDate; paintTotals(r.today);
  } catch (e) { if (e.kind !== 'network') queue.set(q.slice(100)); } // network nahi to wahin rahe; baqi errors par ye batch chhor do
  paintQueue();
}

// ---------- history ----------
async function loadList() {
  try {
    const r = await api('list', { day: 'all', limit: 500 }); products = r.products || []; todayDate = r.today || todayDate;
    known.clear(); for (const s of r.scans) { const t = s.mode + ':' + (s.key || normKey(s.code)); if (!removing.has(t)) known.set(t, s); }
    paintTotals(r.todayTotals || r.totals); renderHistory();
  } catch (e) { $('listMsg').textContent = e.message; }
}
function renderHistory() {
  const rows = [...known.values()].filter((s) => s.day === todayDate).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 100);
  $('listMsg').textContent = rows.length ? `Aaj ${rows.length} scans. Server ki date Pakistan ki na ho to Apps Script ka time zone theek karein.` : 'Aaj abhi koi scan nahi.';
  fill($('history'), rows.map((s) => el('li', {},
    el('div', { class: 'h1' }, el('span', { class: 'code' }, s.code), el('span', { class: 'pill', style: `--c:${COLORS[s.mode]}` }, MODES[s.mode]), s.source === 'pc' ? '💻' : '📱', el('span', { class: 't' }, timeOf(s.at))),
    s.order || s.lines.length ? el('div', { class: 'small' }, [s.order, s.orderDay ? dateOf(s.orderDay) : '', s.customer, s.city, s.total, s.worker ? '👤 ' + s.worker : ''].filter(Boolean).join(' · ')) : null,
    s.lines.length ? el('div', { class: 'small muted' }, s.lines.map((l) => `${l.qty}× ${l.product}`).join(', ')) : productPicker(s, null) || el('div', { class: 'small muted' }, 'Order nahi mila'),
    el('div', {}, el('button', { class: 'btn ghost sm', onclick: async (e) => {
      const id = s.code + s.mode; if (delArm !== id) { delArm = id; e.target.textContent = 'Pakka hatayen?'; setTimeout(() => { if (delArm === id) { delArm = null; e.target.textContent = '✕ Hatayein'; } }, 4000); return; }
      delArm = null; const tag = s.mode + ':' + s.key; removing.add(tag); known.delete(tag); renderHistory(); $('listMsg').textContent = `${s.code} hat raha hai…`; // foran list se hata do, server peeche
      try { const d = await api('remove', { items: [{ key: s.key, mode: s.mode }] }); paintTotals(d.today); $('listMsg').textContent = `✓ ${s.code} hata diya.`; } catch (err) { known.set(tag, s); renderHistory(); $('listMsg').textContent = `${s.code} nahi hata: ${err.message}`; } finally { removing.delete(tag); }
    } }, '✕ Hatayein')))));
}

// ---------- camera ----------
// Hum khud getUserMedia chalate hain (har step ka saaf message screen par). Frame mein JITNE barcode / QR hon sab ek saath parhe jate hain:
// Android Chrome ka apna BarcodeDetector, warna page ke saath aane wala zxing (wasm) decoder; aakhri sahara html5-qrcode (ek ek code).
export const VERSION = 'v11 · 6 Dec 2026';
const IN_APP = /(FBAN|FBAV|FB_IAB|Instagram|WhatsApp|Line\/|Snapchat|Telegram|MicroMessenger|TikTok|GSA\/|; wv\))/i.test(navigator.userAgent || '');
const setCam = (t, bad) => { const m = $('camMsg'); m.className = bad ? 'msg warn small' : 'muted small'; m.textContent = t; };
export function cameraError(e) {
  const n = String(e?.name || ''), t = String(e?.message || e || ''), tag = n ? ` [${n}]` : '';
  if (typeof window !== 'undefined' && window.isSecureContext === false) return 'Ye page https par nahi khula, is liye camera band hai. Link https:// se shuru hona chahiye.';
  if (/NotAllowed|Permission|denied|SecurityError/i.test(n + t)) return 'Camera ki permission band hai' + tag + '. Chrome me address bar ke bagal 🔒 / ⓘ → Permissions → Camera → Allow. Phir Android Settings → Apps → Chrome → Permissions → Camera → Allow (Xiaomi/MIUI me ye alag se band hota hai). Phir page refresh karein.';
  if (/NotFound|DevicesNotFound|Requested device not found/i.test(n + t)) return 'Is phone me camera nahi mila' + tag + '.';
  if (/NotReadable|TrackStart|AbortError|in use|Could not start/i.test(n + t)) return 'Camera kisi aur app me khula hai ya phone ne roka hai' + tag + '. Doosri camera apps band karein, Chrome ko force-stop karke dobara kholein.';
  if (/Timeout/i.test(n + t)) return 'Camera ne 15 second tak jawab nahi diya' + tag + '. Android Settings → Apps → Chrome → Permissions → Camera check karein, Chrome band karke dobara kholein, ya "Photo kheench kar scan" istemal karein.';
  return 'Camera nahi khul saka' + tag + ' (' + (t || 'pata nahi') + '). "Photo kheench kar scan" ya haath se likhne ka tareeqa istemal karein.';
}
const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(label + ' timeout'), { name: 'Timeout' })), ms))]);
const FORMATS = ['code_128', 'qr_code', 'code_39', 'ean_13', 'ean_8', 'itf', 'codabar', 'code_93', 'upc_a', 'upc_e'];
let detector;  // { det, kind: 'native'|'wasm' } | null
/** Multi-code decoder (ek baar banta hai). */
export async function getDetector() {
  if (detector !== undefined) return detector;
  detector = null;
  if (typeof BarcodeDetector === 'function') { try { const sup = (await BarcodeDetector.getSupportedFormats?.()) || FORMATS, f = FORMATS.filter((x) => sup.includes(x)); if (f.length) { detector = { det: new BarcodeDetector({ formats: f }), kind: 'native' }; return detector; } } catch { /* wasm try karein */ } }
  if (typeof BarcodeDetectionAPI !== 'undefined') {
    try {
      BarcodeDetectionAPI.setZXingModuleOverrides({ locateFile: (path, prefix) => (/\.wasm$/.test(path) ? 'lib/zxing_reader.wasm?v=8' : prefix + path) });
      const det = new BarcodeDetectionAPI.BarcodeDetector({ formats: FORMATS }), c = document.createElement('canvas'); c.width = c.height = 32;
      await det.detect(c); // wasm abhi load ho jaye
      detector = { det, kind: 'wasm' };
    } catch { detector = null; }
  }
  return detector;
}
let reader = null, readerBusy = false;
/** Ek frame / image (canvas ya File) se EK barcode text ya null (html5-qrcode — aakhri sahara). */
export async function decodeBlob(file) {
  if (typeof Html5Qrcode === 'undefined' || readerBusy) return null;
  readerBusy = true;
  try { reader = reader || new Html5Qrcode('photoReader', { verbose: false }); return await reader.scanFile(file, false); } catch { return null; } finally { readerBusy = false; }
}
async function openStream() {
  const tries = [{ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }, { video: { facingMode: { ideal: 'environment' } }, audio: false }, { video: true, audio: false }];
  let last;
  for (const c of tries) { try { return await withTimeout(navigator.mediaDevices.getUserMedia(c), 15000, 'getUserMedia'); } catch (e) { last = e; if (/NotAllowed|Permission|denied|Timeout/i.test(e.name + e.message)) throw e; } }
  throw last;
}
/** Frame ke sab codes ek saath -> enqueue. Jo code screen par laga rehta hai wo ek baar hi gina jata hai. */
function onCodes(texts) {
  const now = Date.now(), fresh = [];
  for (const t of new Set(texts)) { const code = normalizeCode(t); if (!code) continue; const key = normKey(code), last = seenAt.get(key); seenAt.set(key, now); if (last && now - last < 2500) continue; fresh.push(t); }
  if (seenAt.size > 400) for (const [k, v] of seenAt) if (now - v > 60000) seenAt.delete(k);
  fresh.forEach((t) => enqueue(t, { quiet: true }));
  return fresh.length;
}
async function toggleCamera() {
  if (camera) { await stopCamera(); return; }
  if (!navigator.mediaDevices?.getUserMedia || window.isSecureContext === false) { setCam(IN_APP ? 'Is app ke andar ke browser me camera band hota hai. Menu (⋮) se "Open in Chrome" / "Safari me kholein" karein.' : cameraError({}), true); return; }
  $('camBtn').disabled = true; setCam('1/3 Camera ki ijazat maang raha hun… permission puche to Allow dabayein.');
  let stream;
  try {
    stream = await openStream();
    const track = stream.getVideoTracks()[0], st = track?.getSettings?.() || {};
    try { await track?.applyConstraints?.({ advanced: [{ focusMode: 'continuous' }] }); } catch { /* focus control nahi */ }
    setCam(`2/3 Camera mil gaya (${track?.label || 'camera'} ${st.width || '?'}×${st.height || '?'}). Scanner taiyar ho raha hai…`);
    const video = el('video', { class: 'scan-video', autoplay: true, muted: true, playsinline: true }); video.muted = true; video.setAttribute('playsinline', ''); video.srcObject = stream;
    fill($('reader'), video); await withTimeout(video.play(), 8000, 'video.play');
    const d = await getDetector(), canvas = document.createElement('canvas'); let alive = true, timer = null, frames = 0;
    const tick = async () => {
      if (!alive) return;
      try {
        if (video.readyState >= 2 && video.videoWidth) {
          if (d) onCodes((await d.det.detect(video)).map((x) => x.rawValue).filter(Boolean));
          else { const w = Math.min(video.videoWidth, 960), r = w / video.videoWidth; canvas.width = w; canvas.height = Math.round(video.videoHeight * r); canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height); const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85)); const text = blob ? await decodeBlob(new File([blob], 'frame.jpg', { type: 'image/jpeg' })) : null; if (text) onCodes([text]); }
          frames++;
        }
      } catch { /* frame mein kuch nahi */ }
      timer = setTimeout(tick, d?.kind === 'native' ? 90 : d ? 40 : 600);
    };
    camera = { track, torch: false, stop: async () => { alive = false; clearTimeout(timer); stream.getTracks().forEach((t) => t.stop()); fill($('reader')); }, get frames() { return frames; } };
    paintTorch();
    $('camBtn').textContent = '■ Camera band karein';
    setCam('3/3 Scanner chal raha hai — ek saath kai barcode / QR screen par rakhein, sab khud scan honge.' + (d ? '' : ' (Is browser me scan thora slow hai: ek ek code, seedha aur roshan rakhein.)'));
    tick();
  } catch (e) { try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* khali */ } camera = null; fill($('reader')); setCam(cameraError(e), true); }
  finally { $('camBtn').disabled = false; }
}
async function stopCamera() { try { await camera?.stop(); } catch { /* pehle hi band */ } camera = null; $('camBtn').textContent = '📷 Camera shuru karein'; setCam(''); paintTorch(); }
// ---------- flash light (torch) ----------
const torchSupported = (t) => { try { return !!t?.getCapabilities?.().torch; } catch { return false; } };
function paintTorch() {
  const b = $('torchBtn'); if (!b) return;
  b.hidden = !camera; b.classList.toggle('on', !!camera?.torch);
  b.textContent = camera?.torch ? '🔦 Light band' : '🔦 Light on';
}
async function toggleTorch() {
  if (!camera?.track) return;
  if (!torchSupported(camera.track)) { setCam('Is phone / browser me camera ki flash light yahan se on nahi hoti (Android Chrome me chalti hai). Kamre ki roshni barha dein.', true); return; }
  const want = !camera.torch;
  try { await camera.track.applyConstraints({ advanced: [{ torch: want }] }); camera.torch = want; }
  catch { setCam('Flash light on nahi ho saki. Camera band karke dobara shuru karein.', true); }
  paintTorch();
}
/** Backup: live camera na chale to phone ka camera app. Photo mein bhi sab codes. */
async function scanPhoto(file) {
  if (!file) return; setCam('Photo parh raha hun…');
  let texts = [];
  try { const d = await getDetector(); if (d) { const bmp = await createImageBitmap(file); try { texts = (await d.det.detect(bmp)).map((x) => x.rawValue).filter(Boolean); } finally { bmp.close?.(); } } } catch { /* html5-qrcode try karein */ }
  if (!texts.length) { const one = await decodeBlob(file); if (one) texts = [one]; }
  $('photoIn').value = '';
  if (texts.length) { setCam(`${new Set(texts).size} code mila.`); new Set(texts).forEach((t) => enqueue(t)); } else setCam('Photo me barcode nahi mila. Barcode saaf aur bara rakh kar dobara photo lein, ya CN haath se likhein.', true);
}

// ---------- setup ----------
function parseFragment() {
  const m = /^#(.+)$/.exec(location.hash); if (!m) return;
  const p = new URLSearchParams(m[1]), u = p.get('u'), k = p.get('k');
  history.replaceState(null, '', location.pathname + location.search); // key address bar / history se hat jaye
  if (u && k && BRIDGE.test(u) && k.length >= 16) cfg.set({ url: u, key: k });
}
function showSetup(on) { $('setup').hidden = !on; $('scanUi').hidden = on; $('cfgClear').hidden = !cfg.get().url; if (on) { $('cfgUrl').value = cfg.get().url || ''; $('cfgKey').value = ''; $('cfgKey').placeholder = cfg.get().key ? '•••••••• (save hai)' : ''; } }
async function saveSetup() {
  const url = $('cfgUrl').value.trim(), key = $('cfgKey').value.replace(/\s+/g, '') || cfg.get().key || '', msg = $('cfgMsg');
  if (!BRIDGE.test(url)) { msg.className = 'msg bad'; msg.textContent = 'Ye Apps Script web app ka /exec link nahi lagta (https://script.google.com/macros/s/…/exec).'; return; }
  if (key.length < 16) { msg.className = 'msg bad'; msg.textContent = 'Key kam az kam 16 characters ki honi chahiye.'; return; }
  const old = cfg.get(); cfg.set({ url, key }); msg.className = 'msg'; msg.textContent = 'Test ho raha hai…';
  try { const r = await api('ping'); msg.className = 'msg ok'; msg.textContent = `Connected ✓ ${r.tab} · ${r.products} products`; showSetup(false); startUi(); }
  catch (e) { cfg.set(old); msg.className = 'msg bad'; msg.textContent = e.message; }
}
function startUi() { paintMode(); paintQueue(); loadList(); getDetector(); clearInterval(listTimer); listTimer = setInterval(() => { if (!document.hidden && !sending && !pending.length) loadList(); }, 90000); }

export function init() {
  parseFragment();
  $('gear').onclick = () => showSetup($('setup').hidden);
  $('cfgSave').onclick = saveSetup; $('cfgClear').onclick = () => { cfg.clear(); queue.set([]); stopCamera(); showSetup(true); $('cfgMsg').textContent = 'Is phone se hata diya.'; };
  $('mHand').onclick = () => { mode = 'hand'; paintMode(); }; $('mReturn').onclick = () => { mode = 'return'; paintMode(); };
  $('camBtn').onclick = toggleCamera; $('torchBtn').onclick = toggleTorch; $('refresh').onclick = loadList; $('photoBtn').onclick = () => $('photoIn').click(); $('photoIn').onchange = (e) => scanPhoto(e.target.files?.[0]);
  $('ver').textContent = VERSION;
  if (IN_APP) $('camMsg').textContent = 'Ye kisi app (WhatsApp wagera) ka andar wala browser lagta hai, camera yahan band ho sakta hai. Behtar: ⋮ menu → "Open in Chrome".';
  const go = () => { const v = $('manual').value; $('manual').value = ''; if (v.trim()) handle(v); };
  $('manualGo').onclick = go; $('manual').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  addEventListener('online', () => pump().then(loadList)); document.addEventListener('visibilitychange', () => { if (document.hidden && camera) stopCamera(); });
  addEventListener('hashchange', () => { parseFragment(); const c2 = cfg.get(); if (c2.url && c2.key) { showSetup(false); startUi(); } });
  const c = cfg.get(); if (c.url && c.key) { showSetup(false); startUi(); } else showSetup(true);
}
if (typeof document !== 'undefined' && document.getElementById('scanUi')) init();
