// Phone scanner: camera / likh kar CN scan -> Apps Script bridge -> Stock Out / Return In. Is page mein koi secret nahi;
// link + key sirf is phone ke localStorage mein rehte hain (aap ke apne daale hue).
const $ = (id) => document.getElementById(id);
const BRIDGE = /^https:\/\/script\.google\.com\/(a\/[A-Za-z0-9.-]+\/)?macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/;
const MODES = { hand: 'Hand Deliver', return: '2nd Return' }, COLORS = { hand: '#2a6df4', return: '#e0572f' };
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
  try { navigator.vibrate?.(kind === 'ok' ? 60 : kind === 'warn' ? [80, 60, 80] : [300]); } catch { /* vibrate nahi */ }
  try {
    audio = audio || new AudioContext(); let t = audio.currentTime;
    for (const [f, ms] of { ok: [[880, 90]], warn: [[600, 110], [600, 110]], error: [[220, 350]] }[kind] || []) { const o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = f; g.gain.value = 0.15; o.connect(g); g.connect(audio.destination); o.start(t); o.stop(t + ms / 1000); t += ms / 1000 + 0.06; }
  } catch { /* audio nahi */ }
}

// ---------- bridge ----------
export async function api(action, body = {}) {
  const c = cfg.get(); if (!c.url || !c.key) throw Object.assign(new Error('Pehle setup karein.'), { kind: 'config' });
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 30000);
  let res;
  try { res = await fetch(c.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, action, key: c.key }), redirect: 'follow', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: ctl.signal }); }
  catch { throw Object.assign(new Error('Internet / server tak nahi pahunch saka.'), { kind: 'network' }); } finally { clearTimeout(timer); }
  let j; try { j = await res.json(); } catch { throw Object.assign(new Error('Script ne sahi jawab nahi diya (deploy mein "Anyone" chunna tha?).'), { kind: 'deploy' }); }
  if (!j || j.ok === false) throw Object.assign(new Error(j?.message || 'Script error.'), { kind: j?.error || 'script' });
  return j;
}

// ---------- state ----------
let mode = 'hand', products = [], busy = Promise.resolve(), lastSeen = { code: '', at: 0 }, camera = null, delArm = null;

function paintMode() { $('mHand').classList.toggle('on', mode === 'hand'); $('mReturn').classList.toggle('on', mode === 'return'); }
function paintTotals(t) { $('totals').textContent = t ? `Aaj: 🚚 ${t.hand} · ↩ ${t.ret}` : ''; }
function paintQueue() { const n = queue.get().length; $('queueMsg').hidden = !n; $('queueMsg').textContent = n ? `⏳ ${n} scan offline queue mein hain — internet aate hi khud chale jayenge.` : ''; }

function productPicker(scan, after) {
  if (!products.length) return null;
  const sel = el('select', {}, el('option', { value: '' }, 'Product chunein…'), products.map((p) => el('option', { value: p }, p))), qty = el('input', { type: 'number', min: '1', value: '1', 'aria-label': 'Quantity' });
  return el('div', { class: 'assign' }, sel, qty, el('button', { class: 'btn sm', onclick: async (e) => {
    if (!sel.value || !(Number(qty.value) > 0)) return; e.target.disabled = true;
    try { const r = await api('assign', { code: scan.code, mode: scan.mode, lines: [{ product: sel.value, qty: Math.round(Number(qty.value)) }] }); paintTotals(r.today); after?.(r.scan); await loadList(); } catch (err) { $('listMsg').textContent = err.message; e.target.disabled = false; }
  } }, 'Save'));
}

function showResult(kind, title, scan, note, withAssign) {
  const color = { ok: '#0aac23', warn: '#f2a600', error: '#dc3c3d' }[kind], box = $('result');
  box.hidden = false; box.style.setProperty('--c', color);
  fill(box, scan ? el('div', { class: 'row between' }, el('span', { class: 'code' }, scan.code), el('span', { class: 'pill', style: `--c:${COLORS[scan.mode] || COLORS.hand}` }, MODES[scan.mode])) : null,
    el('p', { class: 'strong' }, title), note ? el('p', { class: 'muted' }, note) : null,
    scan && (scan.order || scan.lines?.length) ? el('dl', {}, scan.order ? [el('dt', {}, 'Order'), el('dd', {}, scan.order)] : null, scan.orderDay ? [el('dt', {}, 'Order ki date'), el('dd', {}, dateOf(scan.orderDay))] : null, el('dt', {}, 'Scan'), el('dd', {}, `${dateOf(scan.day)} ${timeOf(scan.at)}`), scan.city ? [el('dt', {}, 'City'), el('dd', {}, scan.city)] : null) : null,
    scan?.lines?.length ? el('ul', {}, scan.lines.map((l) => el('li', {}, `${l.qty} × ${l.product}`))) : null,
    withAssign && scan ? productPicker(scan, (s2) => showResult('ok', '✓ Product laga diya, sheet me likha gaya', s2)) : null);
}

function describe(r, mode0) {
  const w = (r.warnings || []).map((x) => (x.startsWith('product_not_found') ? `Sheet me "${x.split(':')[1]}" naam ka product nahi mila` : x.startsWith('date_not_found') ? `Sheet me ${x.split(':')[1]} ki date wala column nahi` : x)).join('. ');
  if (r.status === 'ok' || r.status === 'resolved') return ['ok', mode0 === 'hand' ? '✓ Stock Out me likha gaya' : '✓ Return In me likha gaya', r.scan, w];
  if (r.status === 'unmatched') return ['warn', 'Scan save ho gaya, magar order nahi mila', r.scan, 'Extension ke naksha me ye tracking abhi nahi. Product neeche se chunein, ya PC par extension kholein (naksha update hone par khud lag jayega).', true];
  if (r.status === 'duplicate') return ['warn', `Ye parcel pehle hi ${MODES[mode0]} scan ho chuka (${timeOf(r.scan?.at)}). Dobara nahi gina.`, r.scan, w];
  return ['error', 'Ye tracking code sahi nahi lagta.', null, ''];
}

// ---------- scan flow ----------
function handle(raw) { busy = busy.then(() => process(raw)).catch(() => {}); return busy; }
async function process(raw) {
  const code = normalizeCode(raw);
  if (!code) { showResult('error', `"${String(raw).slice(0, 30)}" tracking code nahi lagta.`); feedback('error'); return; }
  const now = Date.now(), tag = mode + ':' + code; if (tag === lastSeen.code && now - lastSeen.at < 4000) return; lastSeen = { code: tag, at: now }; // camera ek hi barcode baar baar parhta hai
  try {
    await flushQueue();
    const r = await api('scan', { code, mode, source: 'phone', at: new Date().toISOString() });
    const [kind, title, scan, note, assign] = describe(r, mode); showResult(kind, title, scan, note, assign); feedback(kind === 'ok' ? 'ok' : kind); paintTotals(r.today); loadList();
  } catch (e) {
    if (e.kind === 'network') { queue.set([...queue.get(), { code, mode, at: new Date().toISOString() }]); showResult('warn', 'Internet nahi — scan queue mein rakh liya', { code, mode, day: '', at: new Date().toISOString(), lines: [] }, 'Internet aate hi khud bhej diya jayega.'); feedback('warn'); paintQueue(); }
    else { showResult('error', e.message, null); feedback('error'); }
  }
}
async function flushQueue() {
  const q = queue.get(); if (!q.length) return;
  const rest = [];
  for (const [i, x] of q.entries()) { try { await api('scan', { code: x.code, mode: x.mode, source: 'phone', at: x.at }); } catch (e) { if (e.kind === 'network') { rest.push(...q.slice(i)); break; } } }
  queue.set(rest); paintQueue();
}

// ---------- history ----------
async function loadList() {
  try {
    const r = await api('list', { limit: 100 }); products = r.products || []; paintTotals(r.totals);
    $('listMsg').textContent = r.scans.length ? `${r.scans.length} scans (${r.today}). Server ki date Pakistan ki na ho to Apps Script ka time zone theek karein.` : 'Aaj abhi koi scan nahi.';
    fill($('history'), r.scans.map((s) => el('li', {},
      el('div', { class: 'h1' }, el('span', { class: 'code' }, s.code), el('span', { class: 'pill', style: `--c:${COLORS[s.mode]}` }, MODES[s.mode]), s.source === 'pc' ? '💻' : '📱', el('span', { class: 't' }, timeOf(s.at))),
      s.order || s.lines.length ? el('div', { class: 'small' }, [s.order, s.orderDay ? dateOf(s.orderDay) : '', s.city].filter(Boolean).join(' · ')) : null,
      s.lines.length ? el('div', { class: 'small muted' }, s.lines.map((l) => `${l.qty}× ${l.product}`).join(', ')) : productPicker(s, null) || el('div', { class: 'small muted' }, 'Order nahi mila'),
      el('div', {}, el('button', { class: 'btn ghost sm', onclick: async (e) => {
        const id = s.code + s.mode; if (delArm !== id) { delArm = id; e.target.textContent = 'Pakka hatayen?'; setTimeout(() => { if (delArm === id) { delArm = null; e.target.textContent = '✕ Hatayein'; } }, 4000); return; }
        try { const d = await api('remove', { items: [{ key: s.key, mode: s.mode }] }); delArm = null; paintTotals(d.today); loadList(); } catch (err) { $('listMsg').textContent = err.message; }
      } }, '✕ Hatayein')))));
  } catch (e) { $('listMsg').textContent = e.message; }
}

// ---------- camera ----------
const IN_APP = /(FBAN|FBAV|FB_IAB|Instagram|WhatsApp|Line\/|Snapchat|Telegram|MicroMessenger|TikTok|GSA\/|; wv\))/i.test(navigator.userAgent || '');
export function cameraError(e) {
  const n = String(e?.name || e || ''), t = String(e?.message || e || '');
  if (!window.isSecureContext) return 'Ye page https par nahi khula, is liye camera band hai. Link `https://` se shuru hona chahiye.';
  if (/NotAllowed|Permission|denied/i.test(n + t)) return 'Camera ki permission band hai. Chrome me address bar ke bagal ka 🔒 / ⓘ dabayein → Permissions → Camera → Allow, phir page refresh karein. (iPhone: Settings → Safari → Camera → Allow.)';
  if (/NotFound|DevicesNotFound|Requested device not found/i.test(n + t)) return 'Is phone me camera nahi mila.';
  if (/NotReadable|TrackStart|AbortError|in use/i.test(n + t)) return 'Camera kisi aur app me khula hai. Doosri app band karke dobara koshish karein.';
  return 'Camera nahi khul saka (' + (t || n || 'pata nahi') + '). Niche "Photo kheench kar scan" ya haath se likhne ka tareeqa istemal karein.';
}
async function toggleCamera() {
  if (camera) { await stopCamera(); return; }
  const msg = $('camMsg');
  if (typeof Html5Qrcode === 'undefined') { msg.textContent = 'Camera library load nahi hui (internet check karein) aur page dobara kholein.'; return; }
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { msg.textContent = IN_APP ? 'Is app ke andar ke browser me camera band hota hai. Menu (⋮) se "Open in Chrome" / "Safari me kholein" karein.' : cameraError(new Error('insecure')); return; }
  const F = globalThis.Html5QrcodeSupportedFormats;
  const cfgScan = { fps: 10, qrbox: (w, h) => ({ width: Math.max(100, Math.floor(Math.min(w - 16, 360))), height: Math.max(80, Math.floor(Math.min(h, 180))) }) };
  msg.textContent = 'Camera khul raha hai… agar permission puche to Allow karein.';
  $('camBtn').disabled = true;
  try {
    camera = new Html5Qrcode('reader', { formatsToSupport: F ? [F.CODE_128, F.QR_CODE, F.CODE_39, F.EAN_13, F.ITF, F.CODABAR, F.CODE_93, F.UPC_A] : undefined, useBarCodeDetectorIfSupported: true, verbose: false });
    try { await camera.start({ facingMode: 'environment' }, cfgScan, (text) => handle(text), () => {}); }
    catch (first) { // peeche wala camera na mile to koi bhi camera
      if (/NotAllowed|Permission|denied/i.test(String(first?.name || first))) throw first;
      const cams = await Html5Qrcode.getCameras(); if (!cams?.length) throw first;
      const back = cams.find((c) => /back|rear|environment/i.test(c.label)) || cams[cams.length - 1];
      await camera.start(back.id, cfgScan, (text) => handle(text), () => {});
    }
    $('camBtn').textContent = '■ Camera band karein'; msg.className = 'muted small'; msg.textContent = 'Barcode / QR ko box mein rakhein. Har scan par awaz aur vibration aayegi.';
  } catch (e) { try { camera?.clear(); } catch { /* khali */ } camera = null; msg.className = 'msg warn small'; msg.textContent = cameraError(e); }
  finally { $('camBtn').disabled = false; }
}
async function stopCamera() { try { await camera?.stop(); camera?.clear(); } catch { /* pehle hi band */ } camera = null; $('camBtn').textContent = '📷 Camera shuru karein'; $('camMsg').className = 'msg warn small'; $('camMsg').textContent = ''; }
/** Live camera na chale (permission / in-app browser) to phone ka apna camera app: photo kheench kar scan. */
async function scanPhoto(file) {
  const msg = $('camMsg'); if (!file) return; msg.className = 'muted small'; msg.textContent = 'Photo parh raha hun…';
  try { const r = new Html5Qrcode('photoReader', { verbose: false }); const text = await r.scanFile(file, false); try { r.clear(); } catch { /* khali */ } msg.textContent = ''; handle(text); }
  catch { msg.className = 'msg warn small'; msg.textContent = 'Photo me barcode nahi mila. Barcode saaf aur bara rakh kar dobara photo lein, ya CN haath se likhein.'; }
  finally { $('photoIn').value = ''; }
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
function startUi() { paintMode(); paintQueue(); loadList(); }

export function init() {
  parseFragment();
  $('gear').onclick = () => showSetup($('setup').hidden);
  $('cfgSave').onclick = saveSetup; $('cfgClear').onclick = () => { cfg.clear(); queue.set([]); stopCamera(); showSetup(true); $('cfgMsg').textContent = 'Is phone se hata diya.'; };
  $('mHand').onclick = () => { mode = 'hand'; paintMode(); }; $('mReturn').onclick = () => { mode = 'return'; paintMode(); };
  $('camBtn').onclick = toggleCamera; $('refresh').onclick = loadList; $('photoBtn').onclick = () => $('photoIn').click(); $('photoIn').onchange = (e) => scanPhoto(e.target.files?.[0]);
  if (IN_APP) $('camMsg').textContent = 'Ye kisi app (WhatsApp wagera) ka andar wala browser lagta hai, camera yahan band ho sakta hai. Behtar: ⋮ menu → "Open in Chrome".';
  const go = () => { const v = $('manual').value; $('manual').value = ''; if (v.trim()) handle(v); };
  $('manualGo').onclick = go; $('manual').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  addEventListener('online', () => flushQueue().then(loadList)); document.addEventListener('visibilitychange', () => { if (document.hidden && camera) stopCamera(); });
  addEventListener('hashchange', () => { parseFragment(); const c2 = cfg.get(); if (c2.url && c2.key) { showSetup(false); startUi(); } });
  const c = cfg.get(); if (c.url && c.key) { showSetup(false); startUi(); } else showSetup(true);
}
if (typeof document !== 'undefined' && document.getElementById('scanUi')) init();
