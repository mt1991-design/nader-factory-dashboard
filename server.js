/*
 * Nader Factory & Sales Dashboard — server
 * Serves the dashboard (index.html) and proxies read-only Shopify Admin data
 * so the storefront token is never exposed to the browser.
 *
 * Env vars (set in DigitalOcean App Platform → Settings → App-Level Env):
 *   SHOPIFY_STORE        e.g. 91fb05.myshopify.com
 *   SHOPIFY_TOKEN        Admin API token (needs read_orders + read_draft_orders)
 *   SHOPIFY_API_VERSION  e.g. 2025-01
 *   SESSION_SECRET       any long random string (signs the login cookie)
 *   SALES_PASSWORD       staff password for the Sales role
 *   FACTORY_PASSWORD     staff password for the Factory role
 */
const express = require('express');
const crypto  = require('crypto');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 8080;

const STORE   = process.env.SHOPIFY_STORE || '';
const TOKEN   = process.env.SHOPIFY_TOKEN || '';
const APIVER  = process.env.SHOPIFY_API_VERSION || '2025-01';
const SECRET  = process.env.SESSION_SECRET || 'change-me';

/* ---------- users (passwords stored as node-scrypt hashes; plaintext lives only with Mariam) ---------- */
const USERS = {
  mariam: { name: "Mariam", roles: ["sales", "factory", "admin"], salt: "87f829eef290e427ae24edb201eaf7c4", hash: "d9f49c61091ce7d825f5d274cce2f8e35c0eb925193ad4f1a01b2c459e96307c" },
  ali: { name: "Ali", roles: ["sales", "factory", "admin"], salt: "b481290fdbc8b57cbbc427f0d5d26a55", hash: "c9d043d74fcf14363db74df522ee5c45f4698b0506d11a390f160f81893bb159" },
  kamal: { name: "Kamal", roles: ["sales", "factory", "admin"], salt: "400818f25488fbfea0b8f7eb049f8133", hash: "46f100313d63d43eccf11a9dd5a42da4ccf011a4feacac4bf2cea69b855b6756" },
  /* generic "admin" login switched off 1 Oct 2026 (replaced by personal admin logins) */
  // admin: { name: "Admin", roles: ["sales", "factory", "admin"], salt: "52009a8101b9e4013040a20e6e08f105", hash: "4b55e70893e982a4e49d0a980dc80cd079fe1967c65d29e2565527fcbe8269fa" },
  mohammed: { name: "Mohammed", roles: ["sales"], salt: "dde948d96b635c2926863aa5516879bf", hash: "4361273ee51ee4e4f5dde4e61e77b1a0af3a2f2d9dd154bf27ffb3e83644bb4a" },
  abdul: { name: "Abdul", roles: ["sales", "factory"], can: ["newdrawing"],   /* 21 Dec 2026 (Mariam): Abdul may use ✎ New drawing (not admin) */
    salt: "12ec47476e4396b29e5c7f78b2dbc8fd", hash: "3feffd85233dcfff44cf07516386e145442ede8d8e8987eb9bf1fbe649a19d72" },
  zahak: { name: "Zahak", roles: ["sales"], salt: "66f2715a7c0fe3bc6c78890b3df37dba", hash: "8c06bec3f7dcfb41a87a395e7c32385e728ba2a88f7f49a12ede9196c88c5675" },
  adnan: { name: "Adnan", roles: ["sales"], salt: "c86ed9e0fa1404b6e4c79d9dafd04c8d", hash: "bce48af9049f4f1328048e3b7e764e53042e821c9f91f73185c2c7cb9a297e0c" },
  nizam: { name: "Nizam", roles: ["sales"], salt: "a08a275b45d6aad0c3e632cdb4123633", hash: "07248fd3a04274086b2b4dd47cd2d7dba648ee46da90d7ca281b9fc655cedd9b" },
  prat: { name: "Prat", roles: ["sales"], salt: "784ce19d6d0e12ba30d336a3e258ed34", hash: "d55a97869ce599008682a385ed7bcd424520ef79736990595905394a2820bc3e" },
  aslam: { name: "Mohammed Aslam", roles: ["sales", "factory"], salt: "aec9ab7d64cc471c7a5d4013d4a3f00a", hash: "0fefb6223fe8682accc278e5c06bda6acdeed5c5a8332b599c7cb2cec9aa56de" },
  sam: { name: "Sam", roles: ["sales", "factory"], salt: "2ede4da91610ea4721d4d1a8d9060e20", hash: "ce7b72b2bf918da150befd204441c989e76400bb288a4f496d3020fc3dbd772d" },
  akash: { name: "Akash", roles: ["factory"], salt: "88af2252a294be2535b0f6f776bc564c", hash: "a106d08ae94a71a2b9e2bf18d7c93a42b5108b22b5fc76d910d36de8e0f1f98a" },   // factory only (Mariam 13 Oct): no prices, no sales screens
  /* romesh (Romesh Thamel): access removed 7 Nov 2026 (Mariam) */
  piyumi: { name: "Piyumi", roles: ["sales", "factory"], salt: "c3ba0a01796ba40d79fd661995d6f33a", hash: "2148e6ff9010cb99eda9e9daacfcad83e39559d826f497689e00247f60c893aa" },   // sales + factory (Mariam 13 Nov 2026)
  /* vinay: access removed 28 Oct 2026 (Mariam) */
};
function checkPassword(user, password) {
  if (!user || !password) return false;
  try {
    const h = crypto.scryptSync(String(password), Buffer.from(user.salt, 'hex'), 32);
    return crypto.timingSafeEqual(h, Buffer.from(user.hash, 'hex'));
  } catch (e) { return false; }
}

/* 30 Nov 2026: the delivery form sends up to 10 photos at once — it gets a bigger limit; everything else stays at 8 MB */
const jsonSmall = express.json({ limit: '8mb' }), jsonPod = express.json({ limit: '40mb' });
app.use((req, res, next) => (req.method === 'POST' && req.path === '/api/pod' ? jsonPod : jsonSmall)(req, res, next));

/* ---------- gzip: JSON + HTML shrink ~5–8× over the wire (built-in zlib, no extra package) ---------- */
const zlib = require('zlib');
app.use((req, res, next) => {
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  const send = res.send.bind(res);
  res.send = function (body) {
    try {
      if ((typeof body === 'string' || Buffer.isBuffer(body)) && !res.getHeader('Content-Encoding')) {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
        if (buf.length > 2048) {
          if (!res.getHeader('Content-Type')) res.type(typeof body === 'string' ? 'html' : 'bin');
          res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Vary', 'Accept-Encoding');
          return send(zlib.gzipSync(buf, { level: 6 }));
        }
      }
    } catch (e) { /* fall through uncompressed */ }
    return send(body);
  };
  next();
});
/* the pages themselves: gzip once, serve from memory */
const PAGE_GZ = {};
function servePage(file) {
  return (req, res, next) => {
    try {
      if (!PAGE_GZ[file]) { const raw = require('fs').readFileSync(path.join(__dirname, file)); PAGE_GZ[file] = { raw, gz: zlib.gzipSync(raw, { level: 9 }) }; }
      res.type('html'); res.setHeader('Cache-Control', 'no-cache');
      if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Vary', 'Accept-Encoding'); return res.end(PAGE_GZ[file].gz); }
      return res.end(PAGE_GZ[file].raw);
    } catch (e) { next(); }
  };
}
/* 27 Nov 2026 (Mariam): the delivery team's short link — delivery.nader.ae opens the delivery form straight away */
app.get('/', (req, res, next) => { if (/^delivery\./i.test(String(req.headers.host || ''))) return res.redirect(302, '/delivery'); next(); });
app.get(['/', '/index.html'], servePage('index.html'));
app.get(['/spec', '/spec.html'], servePage('spec.html'));
/* customer order tracker — public page, embedded only in nader.ae/pages/track-order (unlisted: no links to it anywhere) */
/* the customer's drawing page (spec sheet in customer mode — opened from the link the team sends) */
app.get('/drawing', (req, res, next) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Cache-Control', 'no-cache'); next(); }, servePage('spec.html'));
/* 27 Nov 2026 (Mariam): proof of delivery. /delivery = the delivery team's phone form — NO login (one link for the team);
   /pod.html = the read-only proof for logged-in staff (the dashboard opens it from the order row). */
app.get(['/delivery', '/delivery.html'], (req, res, next) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); next(); }, servePage('delivery.html'));
app.get(['/pod', '/pod.html'], (req, res, next) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); next(); }, servePage('pod.html'));
app.get(['/track', '/track.html'], (req, res, next) => {
  res.setHeader('Content-Security-Policy', "frame-ancestors https://nader.ae https://www.nader.ae https://91fb05.myshopify.com https://*.myshopify.com https://*.shopifypreview.com https://admin.shopify.com");
  res.setHeader('X-Robots-Tag', 'noindex, nofollow'); next();
}, servePage('track.html'));
app.get('/meshes.json', (req, res, next) => { res.setHeader('Cache-Control', 'public, max-age=86400'); next(); });   // spec sheets can carry a replaced reference photo
app.use(cookies);

/* ---------- tiny signed-cookie session (no external deps) ---------- */
function sign(sess) {
  const b64 = Buffer.from(JSON.stringify(sess)).toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(b64).digest('base64url');
  return `${b64}.${mac}`;
}
function verify(tok) {
  if (!tok || tok.indexOf('.') < 0) return null;
  const [b64, mac] = tok.split('.');
  const expect = crypto.createHmac('sha256', SECRET).update(b64).digest('base64url');
  if (!mac || mac.length !== expect.length ||
      !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  let sess;
  try { sess = JSON.parse(Buffer.from(b64, 'base64url').toString()); } catch (e) { return null; }
  if (!sess || !sess.e || Date.now() > Number(sess.e)) return null;
  return sess;   // { u:username, e:exp }
}
function cookies(req, res, next) {
  req.cookies = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) req.cookies[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  next();
}
function requireAuth(req, res, next) {
  const sess = verify(req.cookies.nfs_session);
  const user = sess && USERS[sess.u];
  if (!user) return res.status(401).json({ ok: false, error: 'auth' });
  req.session = { username: sess.u, name: user.name, roles: user.roles };
  next();
}
function hasRole(req, role) { return req.session && (req.session.roles || []).indexOf(role) >= 0; }
// price is hidden only for FACTORY-ONLY users (dual sales+factory staff keep prices in their sales view)
function factoryOnly(req) { return hasRole(req, 'factory') && !hasRole(req, 'sales') && !hasRole(req, 'admin'); }

const SESSION_TTL_SEC = 30 * 60;   // 30-minute idle timeout (renewed on activity)
function setSessionCookie(res, username) {
  const exp = Date.now() + SESSION_TTL_SEC * 1000;
  res.setHeader('Set-Cookie',
    `nfs_session=${sign({ u: username, e: exp })}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}`);
}

app.post('/api/login', (req, res) => {
  const uname = String((req.body || {}).username || '').trim().toLowerCase();
  const password = (req.body || {}).password;
  const user = USERS[uname];
  if (!user || !checkPassword(user, password)) {
    logEvent(uname || '(unknown)', 'login_failed', { ip: clientIp(req) });
    return res.json({ ok: false });
  }
  setSessionCookie(res, uname);
  logEvent(uname, 'login', { ip: clientIp(req), name: user.name });
  res.json({ ok: true, username: uname, name: user.name, roles: user.roles, can: user.can || [] });
});

// Restore an existing session on page load/refresh, and slide it forward 12h on use.
/* changes on every deploy — open dashboards compare it and reload themselves onto the new version */
const BUILD = String(Date.now());
app.get('/api/session', (req, res) => {
  const sess = verify(req.cookies.nfs_session);
  const user = sess && USERS[sess.u];
  if (!user) return res.json({ ok: false });
  setSessionCookie(res, sess.u);
  res.json({ ok: true, username: sess.u, name: user.name, roles: user.roles, can: user.can || [], build: BUILD });
});

app.post('/api/logout', (req, res) => {
  const sess = verify(req.cookies.nfs_session);
  if (sess && sess.u) logEvent(sess.u, 'logout', { ip: clientIp(req) });
  res.setHeader('Set-Cookie', 'nfs_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

/* ---------- audit log (in-memory buffer, persisted best-effort to Cloudflare KV via the worker) ---------- */
const WORKER_URL = 'https://nader-drafts.partner-e88.workers.dev';
const FORM_SECRET = process.env.FORM_SECRET || '';   // set in DO env; enables KV persistence
const AUDIT_MAX = 6000;
let EVENTS = [];
let auditDirty = false;

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}
function logEvent(username, type, meta) {
  EVENTS.push({ t: Date.now(), u: username || '', type: type || 'event', meta: meta || {} });
  if (EVENTS.length > AUDIT_MAX) EVENTS = EVENTS.slice(-AUDIT_MAX);
  auditDirty = true;
}
async function loadAudit() {
  if (!FORM_SECRET) return;
  try {
    const r = await fetch(WORKER_URL + '/audit', { headers: { 'X-Form-Secret': FORM_SECRET } });
    const d = await r.json().catch(() => ({}));
    if (d && d.ok && Array.isArray(d.log)) EVENTS = d.log.slice(-AUDIT_MAX);
  } catch (e) { /* memory-only if worker unreachable */ }
}
async function flushAudit() {
  if (!auditDirty || !FORM_SECRET) return;
  auditDirty = false;
  try {
    await fetch(WORKER_URL + '/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Form-Secret': FORM_SECRET },
      body: JSON.stringify({ log: EVENTS })
    });
  } catch (e) { auditDirty = true; }
}
setInterval(flushAudit, 15000);
loadAudit();

// Client posts UI activity (tab views, clicks, actions) here.
app.post('/api/track', requireAuth, (req, res) => {
  const evs = Array.isArray((req.body || {}).events) ? req.body.events : [];
  evs.slice(0, 50).forEach(e => logEvent(req.session.username, String(e && e.type || 'click').slice(0, 40),
    Object.assign({ ip: clientIp(req) }, (e && e.meta) || {})));
  res.json({ ok: true });
});

// Admin-only: full audit log + per-user summary.
app.get('/api/audit', requireAuth, (req, res) => {
  if (!hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'admin only' });
  const users = {};
  for (const key of Object.keys(USERS)) users[key] = { name: USERS[key].name, roles: USERS[key].roles, lastLogin: 0, lastSeen: 0, logins: 0, events: 0 };
  EVENTS.forEach(e => {
    const u = users[e.u]; if (!u) return;
    u.events++;
    if (e.t > u.lastSeen) u.lastSeen = e.t;
    if (e.type === 'login') { u.logins++; if (e.t > u.lastLogin) u.lastLogin = e.t; }
  });
  res.json({ ok: true, users, events: EVENTS.slice(-2500) });
});

/* ---------- Shopify Admin proxy (full pagination + short cache) ---------- */
async function shopify(pathAndQuery, maxPages = 60) {
  if (!STORE || !TOKEN) throw new Error('Shopify not configured');
  let url = `https://${STORE}/admin/api/${APIVER}/${pathAndQuery}`;
  const out = [];
  let key = null;
  for (let page = 0; page < maxPages && url; page++) {
    const r = await fetch(url, { headers: { 'X-Shopify-Access-Token': TOKEN } });
    if (!r.ok) {
      const body = await r.text();
      const err = new Error(`Shopify ${r.status}`);
      err.status = r.status; err.body = body.slice(0, 300);
      throw err;
    }
    const data = await r.json();
    if (!key) key = Object.keys(data)[0];
    if (Array.isArray(data[key])) out.push(...data[key]);
    // pagination via Link header (rel="next")
    const link = r.headers.get('link') || '';
    const m = link.match(/<([^>]+)>;\s*rel="next"/);
    url = m ? m[1] : null;
  }
  return out;
}

// In-memory cache, served instantly and refreshed in the BACKGROUND (stale-while-revalidate) — nobody waits on
// Shopify except the very first request after a deploy. A timer also re-warms it every minute.
// ?fresh=1 (the Refresh button) waits for a fresh copy.
const CACHE = {};
const TTL = 60 * 1000;
function refresh(name, fetcher) {
  const h = CACHE[name] || (CACHE[name] = {});
  if (h.pending) return h.pending;
  h.pending = fetcher().then(data => { CACHE[name] = { at: Date.now(), data }; return data; })
    .finally(() => { if (CACHE[name]) CACHE[name].pending = null; });
  return h.pending;
}
async function cached(name, fetcher, fresh) {
  const hit = CACHE[name];
  if (hit && hit.data && !fresh) {
    if (Date.now() - hit.at > TTL) refresh(name, fetcher).catch(() => {});
    return hit.data;
  }
  /* Refresh button: don't settle for a fetch that started before the click (e.g. just after marking paid) */
  if (fresh && hit && hit.pending) await hit.pending.catch(() => {});
  return refresh(name, fetcher);
}
const byNewest = (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''));
const dedupe = arr => { const seen = new Set(); return arr.filter(o => !seen.has(o.id) && seen.add(o.id)); };
const ORDER_FIELDS = 'id,name,created_at,processed_at,financial_status,fulfillment_status,currency,total_price,subtotal_price,total_tax,customer,email,phone,shipping_address,billing_address,line_items,tags,note,fulfillments,cancelled_at,updated_at,total_outstanding,shipping_lines,source_name';
/* Only what the dashboard shows: orders not yet shipped + orders shipped in the last few days
   (was: every order ever placed, ~1,800, then filtered). */
const FETCH = {
  orders: async () => {
    const since = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();
    const [open, shipped] = await Promise.all([
      shopify(`orders.json?status=any&fulfillment_status=unfulfilled&limit=250&fields=${ORDER_FIELDS}`),
      shopify(`orders.json?status=any&fulfillment_status=shipped&updated_at_min=${encodeURIComponent(since)}&limit=250&fields=${ORDER_FIELDS}`)
    ]);
    return dedupe(open.concat(shipped)).sort(byNewest);
  },
  /* KPI history: every order from the last 26 weeks (id/date/tags only) — weekly sparkline + lead time */
  stats: async () => {
    const since = new Date(Date.now() - 26 * 7 * 864e5).toISOString();
    return shopify(`orders.json?status=any&created_at_min=${encodeURIComponent(since)}&limit=250&fields=id,created_at,cancelled_at,tags`, 10);
  },
  /* Admin sales insights: every order from the last 13 months (paged; ~1,000 orders) */
  adminSales: async () => {
    const since = new Date(Date.now() - 400 * 864e5).toISOString();
    return shopify(`orders.json?status=any&created_at_min=${encodeURIComponent(since)}&limit=250&fields=id,name,created_at,total_price,current_total_price,financial_status,cancelled_at,cancel_reason,fulfillment_status,line_items,note,tags,shipping_lines,user_id,source_name,shipping_address`, 12);
  },
  /* completed drafts already appear as orders — only open / invoice-sent drafts are needed (was: all ~1,500) */
  drafts: async () => {
    const [open, sent] = await Promise.all([
      shopify('draft_orders.json?status=open&limit=250'),
      shopify('draft_orders.json?status=invoice_sent&limit=250')
    ]);
    return dedupe(open.concat(sent)).sort(byNewest);
  }
};
function warm() { Object.keys(FETCH).forEach(k => refresh(k, FETCH[k]).catch(() => {})); }
setTimeout(warm, 2000);
setInterval(warm, TTL);

/* the customer block the sales form writes into the note ("CUSTOMER / Sophie Long · 585515838 / sophie@…") */
function formCustomer(note) {
  const m = String(note || '').match(/CUSTOMER\s*\n\s*([^\n·]+?)\s*(?:·\s*([^\n]+))?\n\s*([^\s@\n]+@[^\s\n]+)?/);
  return m ? { name: (m[1] || '').trim(), phone: (m[2] || '').trim(), email: (m[3] || '').trim() } : null;
}
/* name shown on the dashboard: the linked Shopify customer's name, else the name on the sales form */
function bestName(c, note, email) { const n = [c && c.first_name, c && c.last_name].filter(Boolean).join(' '); if (n) return n; const f = formCustomer(note); return (f && f.name) || (c && c.email) || email || ''; }
function custName(c) {
  if (!c) return '';
  return [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email || '';
}
/* a paid order whose Shopify line says 1 but the customer ordered more (e.g. 2 chairs on one line): tag "qty:2=2" = line 2 has 2 pieces */
function qtyTags(items, tags) {
  String(tags || '').split(',').forEach(t => { const m = t.trim().match(/^qty:(\d+)=(\d+)$/i); if (m && items[+m[1] - 1]) items[+m[1] - 1].qty = +m[2]; });
  return items;
}
/* Old orders were typed straight into Shopify, so a piece is often followed by zero-price lines that only DESCRIBE it
   ("Aura Sofa Fabric: Chenille - Champagne", "Top: Volakas Porcelain | Legs: Walnut"). Those are notes for the piece before
   them, not items — flagged here (note: 1) so the dashboard counts and numbers real pieces only (Mariam 11 Oct). */
const LINE_FABRIC_NOTE = /^[^:|\d]*\bfabric(\s*(&|and)\s*colou?r)?\s*:/i;   /*@rules — generated from rules/nader-rules.json, do not edit here*/
const LINE_FURNITURE = /sofa|couch|sectional|loveseat|\bbeds?\b|headboard|daybed|chair|stool|table|bench|ottoman|pouf|puff|console|sideboard|cabinet|desk|bedside|nightstand|mirror|wardrobe|dresser|seater/i;
function isNoteLine(li, i) { const t = String(li.title || ''), free = !li.product_id && !(parseFloat(li.price || 0) > 0);
  return i > 0 && free && (LINE_FABRIC_NOTE.test(t) || !LINE_FURNITURE.test(t)); }
function mapLineItems(arr) {
  const out = (arr || []).map((li, i) => {
    const t = String(li.title || '');
    const it = { product: li.title, variant: li.variant_title || '', sku: li.sku || '', qty: li.quantity || 1, price: li.price || '' };
    /* 25 Nov 2026 (Mariam, #29293075 — 2 armchairs showed as 1): a ONE-item sales-form order keeps one Shopify line at quantity 1
       (its total can include delivery) and puts the count in the name: "Elmwood Velvet Olive Arm Chair ×2". Read that "×N" as the
       quantity, so the workroom shows ×2. Only the "×" sign, never the letter x — "Namba 365x180x180" is a size, not a count. */
    { const m = (li.quantity || 1) === 1 && t.match(/\s*×\s*(\d{1,2})\s*$/); if (m && +m[1] > 1) { it.qty = +m[1]; it.product = t.slice(0, m.index).trim(); } }
    /* what the customer picked on the website (fabric, fabric code, seat depth, configuration …) — Mariam 13 Oct: online orders
       such as #29292871 showed none of it anywhere on the dashboard. Hidden app properties (leading "_") are left out. */
    const props = (li.properties || []).map(pr => [String(pr && pr.name || '').trim(), String(pr && pr.value != null ? pr.value : '').trim()])
      .filter(pr => pr[0] && pr[1] && pr[0].charAt(0) !== '_');
    if (props.length) it.props = props;
    if (isNoteLine(li, i)) it.note = 1;
    /* the layout a customer drew in the website's Cloud Nine planner rides on the line as "_Build plan" (27 Oct) */
    const bp = (li.properties || []).find(pr => pr && pr.name === '_Build plan'); if (bp && bp.value) it.plan = String(bp.value);
    return it;
  });
  return c9Group(out, arr);
}
/* 27 Oct (Mariam, #29292921): a Cloud Nine sofa bought on the WEBSITE arrives as one line per piece type (Corner ×4, Middle ×1,
   Ottoman ×2). The factory makes ONE sofa from ONE spec sheet and ONE drawing: the first Cloud Nine line becomes the sofa — all
   its pieces listed, the customer's layout if they drew one — and the other Cloud Nine lines are folded into it (shown under it,
   no sheet or stage of their own). Website lines only (they carry "Cushions"); a sales-form order keeps its own items. */
const C9_LINE = /^\s*cloud\s*nine\s*modular/i;
function c9Group(items, arr) {
  const idx = items.map((it, i) => i).filter(i => C9_LINE.test(String(items[i].product || '')) && ((arr[i] || {}).properties || []).some(pr => pr && /^(cushions|_build plan)$/i.test(pr.name || '')));
  if (!idx.length) return items;
  const head = items[idx[0]], parts = [];
  let n = 0;
  idx.forEach(i => { const it = items[i], q = +it.qty || 1; n += q; parts.push(q + ' × ' + (it.variant || 'Piece')); if (!head.plan && it.plan) head.plan = it.plan;
    if (i !== idx[0]) { it.note = 1; it.c9part = 1; } });
  const rank = t => /corner/i.test(t) ? 0 : /middle/i.test(t) ? 1 : /ottoman/i.test(t) ? 2 : 3;
  head.variant = parts.sort((a, b) => rank(a) - rank(b)).join(' · '); head.qty = 1; head.c9 = n;
  return items;
}
function extractPdf(note) {
  if (!note) return '';
  const m = String(note).match(/https?:\/\/\S+\/pdf\/[a-zA-Z0-9]+/);
  return m ? m[0] : '';
}
// Production timeline stored on the order as a tag `prodstage:N` (0=Drawing … 4=Packing, 5=Stored in warehouse, 6=Delivery booked). Shared + persistent.
const PROD_STAGE_COUNT = 7;
const clampStage = n => Math.max(0, Math.min(PROD_STAGE_COUNT - 1, parseInt(n, 10) || 0));
// Who worked on each production stage of each line: tags `crew:<line>:<stage>:<Name>@<yyyy-mm-dd>` (stage 0 Drawing … 4 Packing).
// Several people can share a stage (one tag each) → crew[line][stage] = [{n,d}, …]
function crewFromTags(tags) {
  const out = {};
  String(tags || '').split(',').map(t => t.trim()).forEach(t => {
    const m = t.match(/^crew:(\d+):(\d):(.+?)@(\d{4}-\d{2}-\d{2})$/);
    if (m) { const L = out[m[1]] = out[m[1]] || {}; (L[m[2]] = L[m[2]] || []).push({ n: m[3], d: m[4] }); }
  });
  return out;
}
// Delivered (the team confirmed the handover), per line: tag `delivered:<line>@<yyyy-mm-dd>`; `shopfulfilled:<line>` once Shopify has it
function deliveredFromTags(tags) {
  const out = {};
  String(tags || '').split(',').map(t => t.trim()).forEach(t => {
    let m = t.match(/^delivered:(\d+)@(\d{4}-\d{2}-\d{2})$/); if (m) { (out[m[1]] = out[m[1]] || {}).d = m[2]; return; }
    m = t.match(/^shopfulfilled:(\d+)$/); if (m) (out[m[1]] = out[m[1]] || {}).f = true;
  });
  return out;
}
// Delivery booked with the customer, per line: tag `delivery:<line>:<yyyy-mm-ddThh:mm>` (UAE time)
function deliveryFromTags(tags) {
  const out = {};
  String(tags || '').split(',').map(t => t.trim()).forEach(t => {
    const m = t.match(/^delivery:(\d+):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})$/);
    if (m) out[m[1]] = m[2];
  });
  return out;
}
// When each line reached each stage: tags `pd:<line>:<stage>@<yyyy-mm-ddThh:mm>` (UAE time). Feeds lead time, days-in-stage and Today.
function stageDatesFromTags(tags) {
  const out = {};
  String(tags || '').split(',').map(t => t.trim()).forEach(t => {
    const m = t.match(/^pd:(\d+):(\d)@(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})$/);
    if (m) { (out[m[1]] = out[m[1]] || {})[m[2]] = m[3]; }
  });
  return out;
}
const uaeNow = () => new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 16);   // UAE = UTC+4, no DST
// Delivery promised to the customer: what THAT order was sold with — the delivery method Shopify saved on it. (Until 13 Oct 2026 a
// delivery-date TAG on the order won; Mariam removed that rule — tags are ignored.) The delivery method reads like
// ("Standard Delivery 7 to 21 Working Days" up to 19 Sep 2026, "21 to 40 Working Days" since). Orders with no delivery method
// (sales-form drafts) go by the same changeover date. The order note is NOT read.
// Working days = Mon–Fri, counted from the order date (recomputed on every request, so the overdue list updates itself daily).
function workingDaysSince(iso) {
  const start = new Date(String(iso).slice(0, 10) + 'T00:00:00+04:00'), now = new Date(Date.now() + 4 * 3600e3);
  let n = 0; const d = new Date(start.getTime());
  while (true) { d.setUTCDate(d.getUTCDate() + 1); if (d > now) break; const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) n++; }
  return n;
}
const PROMISE_STD = { lo: 21, hi: 40 }, PROMISE_OLD = { lo: 7, hi: 21 };
const PROMISE_SWITCH = '2026-09-19T13:00';   /* UAE time: first "21 to 40" order was #29292774 at 13:17, last "7 to 21" #29292773 at 12:15 */
function shippingPromise(o) {
  for (const sl of (o.shipping_lines || [])) { const m = String(sl.title || '').match(/(\d{1,3})\s*(?:-|–|—|to)\s*(\d{1,3})\s*(?:working|business)\s*days/i);
    if (m && +m[1] <= +m[2]) return { lo: +m[1], hi: +m[2], src: 'shopify', method: sl.title }; }
  const uae = o.created_at ? new Date(Date.parse(o.created_at) + 4 * 3600e3).toISOString().slice(0, 16) : '';
  const std = uae && uae < PROMISE_SWITCH ? PROMISE_OLD : PROMISE_STD;
  return { lo: std.lo, hi: std.hi, src: 'date' };
}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/* a free-text delivery tag → { from, to } dates (yyyy-mm-dd), or null when it isn't a date */
function tagDates(tag, createdIso) {
  const t = String(tag || '').toLowerCase().trim();
  if (!t || /^[a-z_]+:/.test(t) || t.indexOf('@') >= 0 || /^quote\b/.test(t) || /^\+?\d{7,}$/.test(t)) return null;
  const cy = +String(createdIso).slice(0, 4) || new Date().getUTCFullYear(), c0 = Date.parse(String(createdIso).slice(0, 10) + 'T00:00:00Z') || Date.now();
  const mk = (m, d) => { let y = cy, ms = Date.UTC(y, m, d); if (ms < c0 - 45 * 864e5) ms = Date.UTC(++y, m, d); return new Date(ms).toISOString().slice(0, 10); };
  const last = m => new Date(Date.UTC(cy, m + 1, 0)).getUTCDate();
  const out = [];
  let m = t.match(/\b(\d{1,2})[./](\d{1,2})\b/);                                   /* 03.10 max · 29.09 delivery */
  if (m && +m[1] >= 1 && +m[1] <= 31 && +m[2] >= 1 && +m[2] <= 12) out.push(mk(+m[2] - 1, +m[1]));
  else {
    const toks = []; t.replace(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(\d{1,2})(?!\d)/g, (all, mon, num) => { toks.push(mon ? { m: MONTHS.indexOf(mon) } : { d: +num }); return all; });
    const months = toks.filter(x => 'm' in x); if (!months.length) return null;
    const days = toks.filter(x => 'd' in x && x.d >= 1 && x.d <= 31);
    if (days.length) toks.forEach((x, k) => { if (!('d' in x) || x.d < 1 || x.d > 31) return;
      const next = toks.slice(k + 1).find(y => 'm' in y), prev = toks.slice(0, k).reverse().find(y => 'm' in y);
      const adj = toks[k + 1] && 'm' in toks[k + 1] ? toks[k + 1] : null;   /* "26oct to 3rd of nov": each number takes the month right after it, else the one before */
      out.push(mk((adj || prev || next).m, x.d)); });
    else { const mo = months[0].m;                                                   /* End of October · First week of October */
      const w = /\b(end|late|last week|fourth week)\b/.test(t) ? [24, last(mo)] : /\b(first week|early|beginning|start)\b/.test(t) ? [1, 7] : /\bsecond week\b/.test(t) ? [8, 14] : /\bmid|middle\b/.test(t) ? [12, 18] : /\bthird week\b/.test(t) ? [15, 21] : null;
      if (!w) return null; out.push(mk(mo, w[0]), mk(mo, w[1])); }
  }
  if (!out.length) return null; out.sort();
  return { from: out[0], to: out[out.length - 1] };
}
/* working days (Mon–Fri) from the order date up to and including a date */
function workDaysBetween(fromIso, toIso) {
  const d = new Date(String(fromIso).slice(0, 10) + 'T12:00:00Z'), end = new Date(String(toIso).slice(0, 10) + 'T12:00:00Z'); let n = 0;
  while (d < end) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; }
  return n;
}
function promiseOf(o) {
  /* Mariam 13 Oct 2026: delivery-date TAGS no longer count ("we shouldn't be looking at the tag"). The promise is ONLY the
     delivery method Shopify saved on that order — 7 to 14, 7 to 21, 21 to 40 working days, whatever it says — and, for an
     order with no delivery method, the standard at the time it was placed. tagDates() above is kept but no longer used here. */
  const wd = workingDaysSince(o.created_at || ''), sp = shippingPromise(o);
  /* 25 Nov 2026 (Mariam, #29292695 showed −41): once EVERY piece is in the warehouse (or its delivery is booked) the factory has done
     its part — often the customer asked us to wait — so the order shows "Ready" and is not counted as overdue. */
  /* only the PIECES count — not fabric notes (#29292695 "Fabric - Hero …"), "Change to order" / "Extra charge" lines or an advance payment */
  const lis = o.line_items || [], all = prodStagesFromTags(o.tags, lis.length);
  let stg = all.filter((x, i) => { const li = lis[i] || {}, t = String(li.title || ''); return !isNoteLine(li, i) && !/^\s*(extra charge|change to order)\s*:/i.test(t) && LINE_FURNITURE.test(t); });
  if (!stg.length) stg = all.filter((x, i) => !isNoteLine(lis[i] || {}, i));
  const stage = stg.length ? Math.min.apply(null, stg) : 0, ready = stage >= 5;   /* 5 = Stored in warehouse, 6 = Delivery booked */
  return { lo: sp.lo, hi: sp.hi, src: sp.src, method: sp.method || '', wd, over: wd - sp.hi, ready, stage };
}
// Average lead time (order placed → packing reached), only from lines the factory actually timed on the dashboard.
// Stays hidden until there are ≥5 finished lines AND ≥3 weeks since the first timed stage, so it's based on real data.
function leadTime(raw) {
  let first = null; const days = [];
  raw.forEach(o => {
    const pd = stageDatesFromTags(o.tags);
    Object.keys(pd).forEach(line => {
      Object.values(pd[line]).forEach(d => { if (!first || d < first) first = d; });
      const packed = pd[line]['4'];
      /* 25 Nov 2026 (Mariam): WORKING days (Mon–Fri), the same as the delivery promise to the customer — was calendar days (53 → ~38) */
      if (packed && o.created_at) days.push(workDaysBetween(o.created_at, packed));
    });
  });
  const weeks = first ? (Date.now() - Date.parse(first + ':00+04:00')) / (7 * 864e5) : 0;
  const ready = days.length >= 5 && weeks >= 3;
  return { ready, n: days.length, since: first ? first.slice(0, 10) : '', weeks: Math.floor(weeks),
    avg: ready ? Math.round(days.reduce((a, b) => a + b, 0) / days.length) : null };
}
// Orders placed per week for the last 12 weeks (oldest first, current week last) — the KPI sparkline.
function weeklyOrders(raw) {
  const wk = new Array(12).fill(0), now = Date.now();
  raw.forEach(o => { if (o.cancelled_at || !o.created_at) return;
    const w = Math.floor((now - Date.parse(o.created_at)) / (7 * 864e5)); if (w >= 0 && w < 12) wk[11 - w]++; });
  return wk;
}
// Per-line-item production stage, stored on the order as tags `prodstage:<lineIndex>:<stage>`.
// (legacy `prodstage:<stage>` = whole-order, applied to every line for backward-compat)
function prodStagesFromTags(tags, nLines) {
  const arr = new Array(Math.max(1, nLines || 1)).fill(0);
  let legacy = null;
  String(tags || '').split(',').map(t => t.trim()).forEach(t => {
    let m = t.match(/^prodstage:(\d+):(\d+)$/);
    if (m) { const li = +m[1]; if (li < arr.length) arr[li] = clampStage(m[2]); return; }
    m = t.match(/^prodstage:(\d+)$/);
    if (m) legacy = clampStage(m[1]);
  });
  if (legacy != null) for (let i = 0; i < arr.length; i++) arr[i] = legacy;
  return arr;
}
// Some custom line titles carry money in their TEXT ("Custom Dining Chairs | Each Chair: 4000 Aed/- | …", "Total Order Amount: AED …").
// For a factory-only login keep the description and drop the money parts. The line itself stays (line numbers drive the stages).
const MONEY_TEXT = /\baed\b|\bdhs?\b|\bdirhams?\b|\d\s*\/-|\bprice\b|\bamount\b|\bdiscount\b|\bpayment\b|\bupfront\b|\bdeposit\b/i;
function stripMoneyText(title) {
  const t = String(title || '');
  if (!MONEY_TEXT.test(t)) return t;
  const keep = t.split(/\s*\|\s*/).filter(part => part && !MONEY_TEXT.test(part));
  return keep.length ? keep.join(' | ') : '(pricing line — not shown to the factory)';
}
// Strip all pricing from an order/draft before sending to the factory role.
function stripPrice(o) {
  const c = Object.assign({}, o);
  delete c.total; delete c.subtotal; delete c.tax; delete c.currency; delete c.financial_status; delete c.outstanding;
  delete c.invoice_url;
  c.items = (c.items || []).map(it => { const x = Object.assign({}, it); delete x.price; if (x.product) x.product = stripMoneyText(x.product);
    if (x.props) { x.props = x.props.filter(pr => !MONEY_TEXT.test(pr[0]) && !/\bprice\b|\bpremium\b/i.test(pr[0])); if (!x.props.length) delete x.props; }   /* e.g. "Depth Premium (AED)" */
    return x; });
  if (c.note) c.note = c.note.split('\n').filter(l => !/\bAED\b|total/i.test(l)).join('\n').replace(/\n{3,}/g, '\n\n');
  return c;
}
function mapAddress(a) {
  if (!a) return null;
  return {
    name: a.name || [a.first_name, a.last_name].filter(Boolean).join(' '),
    company: a.company || '',
    address1: a.address1 || '', address2: a.address2 || '',
    city: a.city || '', province: a.province || '', zip: a.zip || '',
    country: a.country || '', phone: a.phone || ''
  };
}

/* ---------- DRAWING APPROVAL (manual): the team checks the drawing, presses Send; the customer approves or asks for a change ----------
   Status per order line lives in the worker doc "drawings" under "<orderId>:<line>":
   { sent:{t,by,n}, approved:{t,name}, changes:[{t,text}], edit:{t,by,reason,done?} }. Approval also tags the Shopify order drawok:<line>@<date>.
   The customer link carries an HMAC token (order id + line) — nothing else can be guessed from it. */
let DRAWST = null, DRAWST_AT = 0, drawQ = Promise.resolve();
async function drawDoc(fresh) {
  if (!fresh && DRAWST && Date.now() - DRAWST_AT < 15000) return DRAWST;
  const d = await workerJson('/doc/drawings'); if (d && d.ok) { DRAWST = d.data || {}; DRAWST_AT = Date.now(); }
  return DRAWST || {};
}
function drawUpdate(key, fn) {
  const run = drawQ.then(async () => {
    const all = JSON.parse(JSON.stringify(await drawDoc(true)));
    all[key] = fn(all[key] || {}) || all[key];
    const out = await docSet('drawings', all); if (!out || !out.ok) throw new Error('save failed');
    DRAWST = all; DRAWST_AT = Date.now(); return all[key];
  });
  drawQ = run.catch(() => {}); return run;
}
const drawToken = (id, line, test) => { const b = Buffer.from(id + '.' + line + (test ? '.t' : '')).toString('base64url');
  return b + '.' + crypto.createHmac('sha256', SECRET).update('draw:' + b).digest('base64url').slice(0, 22); };
function drawParse(t) {
  const [b, mac] = String(t || '').split('.'); if (!b || !mac) return null;
  const want = crypto.createHmac('sha256', SECRET).update('draw:' + b).digest('base64url').slice(0, 22);
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  const [id, line, tf] = Buffer.from(b, 'base64url').toString().split('.'); return /^\d+$/.test(id) ? { id, line: parseInt(line, 10) || 0, test: tf === 't' } : null;
}
async function drawOrder(id) {
  let o = (await cached('orders', FETCH.orders, false)).find(x => String(x.id) === String(id));
  if (!o) { const r = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json?fields=id,name,line_items,tags,cancelled_at`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
    if (r.ok) o = (await r.json()).order; }
  return o;
}
const drawSpecId = (o, line) => String(o.name || '').replace(/\D/g, '') + ((o.line_items || []).length > 1 ? '-' + (line + 1) : '');
async function tagOrder(id, add, dropPrefix) {
  const r = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json?fields=id,tags`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
  if (!r.ok) throw new Error('Shopify ' + r.status);
  let tags = (((await r.json()).order || {}).tags || '').split(',').map(t => t.trim()).filter(t => t && !(dropPrefix && t.startsWith(dropPrefix)));
  if (add) tags.push(add);
  const up = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json`, { method: 'PUT',
    headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ order: { id: Number(id), tags: tags.join(', ') } }) });
  if (!up.ok) throw new Error('Shopify PUT ' + up.status);
  if (CACHE.orders) delete CACHE.orders;
}
/* the drawing email goes out from the SERVER (EmailJS template_w9lhq6v, BCC contact@nader.ae set in the template) —
   an old dashboard tab can't skip it any more, and the result is recorded (emailed / error) */
const EMAILJS = { service: 'service_itfuapy', template: 'template_w9lhq6v', key: '0i4e9U2tktd_FGAT_' };
async function sendDrawingEmail(req, to, params, template) {
  if (!to || !/@/.test(to)) return { emailed: false, error: 'no email address on the order' };
  try {
    const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': `https://${req.headers.host}`,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36' },
      body: JSON.stringify({ service_id: EMAILJS.service, template_id: template || EMAILJS.template, user_id: EMAILJS.key, template_params: Object.assign({ to_email: to }, params) }) });
    const txt = (await r.text()).slice(0, 200);
    return r.ok ? { emailed: true, to } : { emailed: false, to, error: 'EmailJS ' + r.status + ': ' + txt };
  } catch (e) { return { emailed: false, to, error: e.message }; }
}
/* team: send the drawing to the customer (after checking the PDF) — returns the customer's link */
app.post('/api/drawing/send', requireAuth, async (req, res) => {
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), line = Math.max(0, parseInt(b.line, 10) || 0);
  if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  try {
    const who = req.session.name || req.session.username;
    const link = `https://${req.headers.host}/drawing?t=${drawToken(id, line)}`;
    const ord = await drawOrder(id), oc = ((await cached('orders', FETCH.orders, false)).find(x => String(x.id) === id)) || ord || {};
    const cust = oc.customer || {}, email = cust.email || oc.email || '', li = (oc.line_items || [])[line] || {};
    const mail = await sendDrawingEmail(req, email, { customer_name: [cust.first_name, cust.last_name].filter(Boolean).join(' ') || 'there', order_no: oc.name || '', product: li.title || '', approve_link: link });
    const rec = await drawUpdate(id + ':' + line, r => { r.sent = { t: uaeNow(), by: who, n: ((r.sent || {}).n || 0) + 1, link, emailed: mail.emailed, to: mail.to || '', mailErr: mail.error || '' }; if (r.edit) r.edit.done = r.edit.done || { t: uaeNow(), by: who }; delete r.changed; if (r.resign) r.resign.resent = uaeNow(); return r; });
    logEvent(req.session.username, 'drawing_sent', { id, line, ip: clientIp(req) });
    res.json({ ok: true, rec, link, emailed: mail.emailed, mailErr: mail.error || '' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
/* admin: a TEST link for any order line — the page works, but approving / requesting a change saves nothing */
app.post('/api/drawing/test-link', requireAuth, async (req, res) => {
  if (!hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'admin only' });
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), line = Math.max(0, parseInt(b.line, 10) || 0);
  if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  const link = `https://${req.headers.host}/drawing?t=${drawToken(id, line, true)}`;
  if (b.to) { const mail = await sendDrawingEmail(req, String(b.to).trim(), { customer_name: '(TEST) ' + (b.name || ''), order_no: b.order || '', product: b.product || '', approve_link: link });
    return res.json({ ok: true, link, emailed: mail.emailed, mailErr: mail.error || '' }); }
  res.json({ ok: true, link });
});
/* team: the drawing is wrong → ask an admin to edit it (or an admin marks it fixed) */
app.post('/api/drawing/edit-request', requireAuth, async (req, res) => {
  const b = req.body || {}, line = Math.max(0, parseInt(b.line, 10) || 0);
  let id = String(b.id || '').replace(/\D/g, '');
  if (!id && b.order) {   /* from the spec sheet: it knows the order number, not the Shopify id */
    const num = String(b.order).replace(/\D/g, ''); try { const o = (await cached('orders', FETCH.orders, false)).find(x => String(x.name || '').replace(/\D/g, '') === num.slice(0, 8) || String(x.name || '').replace(/\D/g, '') === num); if (o) id = String(o.id); } catch (e) {}
  }
  if (!id) return res.status(400).json({ ok: false, error: 'order not found' });
  try {
    const who = req.session.name || req.session.username;
    const rec = await drawUpdate(id + ':' + line, r => {
      if (b.done) { if (r.edit) r.edit.done = { t: uaeNow(), by: who }; }
      else r.edit = { t: uaeNow(), by: who, reason: String(b.reason || '').trim().slice(0, 1000) };
      return r; });
    logEvent(req.session.username, b.done ? 'drawing_edit_done' : 'drawing_edit_request', { id, line, ip: clientIp(req) });
    res.json({ ok: true, rec });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
/* customer: open the drawing (public, token only) */
const DRAW_HITS = new Map();
function drawLimit(req) { const ip = clientIp(req), now = Date.now(), h = (DRAW_HITS.get(ip) || []).filter(t => now - t < 10 * 60e3);
  h.push(now); DRAW_HITS.set(ip, h); if (DRAW_HITS.size > 5000) DRAW_HITS.clear(); return h.length > 40; }
app.get('/api/drawing', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (drawLimit(req)) return res.status(429).json({ ok: false, error: 'busy' });
  const k = drawParse(req.query.t); if (!k) return res.status(404).json({ ok: false, error: 'notfound' });
  try {
    const o = await drawOrder(k.id); if (!o || o.cancelled_at) return res.status(404).json({ ok: false, error: 'notfound' });
    const st = k.test ? {} : ((await drawDoc(false))[k.id + ':' + k.line] || {});
    if (!st.sent && !k.test) return res.status(404).json({ ok: false, error: 'notfound' });
    const sp = await workerJson('/spec/' + drawSpecId(o, k.line));
    if (!sp || !sp.data) return res.status(404).json({ ok: false, error: 'notfound' });
    /* the customer never gets the team's internal notes, the agent or who drew / locked it */
    const data = Object.assign({}, sp.data); delete data.notes; delete data.unlockReq; delete data.locked; delete data.completedBy; delete data.unlockedBy; delete data.teamNotes;   /* + the sales team's comments */
    if (data.cust) data.cust = Object.assign({}, data.cust, { agent: '', showroom: '' });
    res.json({ ok: true, order: o.name, data, test: !!k.test, status: { approved: st.approved || null, changes: st.changes || [] } });
  } catch (e) { res.status(502).json({ ok: false, error: 'unavailable' }); }
});
app.post('/api/drawing/approve', async (req, res) => {
  if (drawLimit(req)) return res.status(429).json({ ok: false, error: 'busy' });
  const b = req.body || {}, k = drawParse(b.t); if (!k) return res.status(404).json({ ok: false, error: 'notfound' });
  if (!b.agree) return res.status(400).json({ ok: false, error: 'tick the box to confirm' });
  if (k.test) return res.json({ ok: true, test: true, approved: { t: uaeNow(), name: String(b.name || '').trim().slice(0, 80) } });   /* test link: nothing saved */
  try {
    const st = (await drawDoc(true))[k.id + ':' + k.line] || {}; if (!st.sent) return res.status(404).json({ ok: false, error: 'notfound' });
    const day = uaeNow().slice(0, 10), name = String(b.name || '').trim().slice(0, 80);
    const rec = await drawUpdate(k.id + ':' + k.line, r => { r.approved = { t: uaeNow(), name }; return r; });
    try { await tagOrder(k.id, 'drawok:' + k.line + '@' + day, 'drawok:' + k.line + '@'); } catch (e) {}
    logEvent('customer', 'drawing_approved', { id: k.id, line: k.line, name, ip: clientIp(req) });
    res.json({ ok: true, approved: rec.approved });
  } catch (e) { res.status(500).json({ ok: false, error: 'unavailable' }); }
});
app.post('/api/drawing/change', async (req, res) => {
  if (drawLimit(req)) return res.status(429).json({ ok: false, error: 'busy' });
  const b = req.body || {}, k = drawParse(b.t); if (!k) return res.status(404).json({ ok: false, error: 'notfound' });
  const text = String(b.text || '').trim().slice(0, 1500); if (!text) return res.status(400).json({ ok: false, error: 'empty' });
  if (k.test) return res.json({ ok: true, test: true, changes: [{ t: uaeNow(), text }] });   /* test link: nothing saved */
  try {
    const st = (await drawDoc(true))[k.id + ':' + k.line] || {}; if (!st.sent) return res.status(404).json({ ok: false, error: 'notfound' });
    const rec = await drawUpdate(k.id + ':' + k.line, r => { (r.changes = r.changes || []).push({ t: uaeNow(), text }); delete r.approved; return r; });
    try { await tagOrder(k.id, '', 'drawok:' + k.line + '@'); } catch (e) {}
    logEvent('customer', 'drawing_change_request', { id: k.id, line: k.line, ip: clientIp(req) });
    res.json({ ok: true, changes: rec.changes });
  } catch (e) { res.status(500).json({ ok: false, error: 'unavailable' }); }
});

/* ---------- PUBLIC order tracker for nader.ae/pages/track-order ----------
   The customer must give BOTH the order number AND the phone number on the order (last 9 digits must match);
   a wrong pair gets the same "not found" answer as a missing order. Only production progress is returned —
   never names, addresses, prices or notes. Attempts are limited per IP. */
const TRACK_ORIGINS = ['https://nader.ae', 'https://www.nader.ae', 'https://91fb05.myshopify.com'];
const TRACK_HITS = new Map();
const TRACK_COLORS = ['#b09a80', '#cdbfa8', '#9c8f80', '#8a7766', '#b0875a', '#6f5646', '#c3a099', '#8f9a7e', '#6c7682'];   // sand, oat, mushroom, taupe, camel, mocha, dusty rose, sage, slate
const last9 = p => String(p || '').replace(/\D/g, '').slice(-9);
/* which order lines are real pieces (old orders were typed straight into Shopify, so notes, fabrics, seat-depth upgrades,
   payments and cushion bundles often sit in their own lines). Checked against all 199 open orders, 1 Oct. */
const NOT_A_PIECE = /total\s*amount|deposit|balance|discount|already\s*paid|pending|delivery\s*(fee|charge)|installation|assembly\s*fee|^\s*aed\b|payment|^\s*(extra\s+)?fabric\b|^\s*shipping|^\s*custom\s*(fee|charge)|visit\s*fee|^\s*(extra\s*charge|change\s*to\s*order)\s*:/i;
const NOTE_START = /^\s*(seat\s*(depth|filling|dimension|width|height)|back\s*(rest|cushion)s?|backrest|sofa\s*(filling|seats|softness|size|to\s*be)|filling|fabric|upholstery|uplostry|upholstry|mattress\s*size|all\s+back|small\s+cushions|make\s+the|corner\s*piece|chaise\s+needs|arm\s*rests?|armrest|base\s*height|left\s+seat|middle\s+seat|right\s+seat|colou?r|size|real\s+leather|linen|leather\s+for|totop|tabletop:)/i;
const EARLY_NOTE = /^\s*(\S+\s+){0,3}(should|will|ready|please|needs?|must|make\s+sure|swatch\w*|samples?)\b/i;
const CUSHIONS_ONLY = /^\s*(total\s+)?\d+\s*(x\s*)?(saqure|square|round|small|big|extra)?\s*cushions?\b/i;
const FURN_WORD = /sofa|couch|sectional|chaise|corner|\bbeds?\b|headboard|daybed|chair|stool|table|bench|ottoman|pouf|puff|console|sideboard|cabinet|desk|bedside|nightstand|mirror|recliner|lounger|modular|seater|wardrobe|dresser|tv\s*unit|shelf/i;
function isPiece(li) {
  const t = String(li.title || '');
  if (NOT_A_PIECE.test(t) || NOTE_START.test(t) || CUSHIONS_ONLY.test(t)) return false;
  if (FURN_WORD.test(t) && parseFloat(li.price || 0) > 0) return true;   // priced furniture always counts
  if (EARLY_NOTE.test(t)) return false;
  return FURN_WORD.test(t) || !!li.product_id;
}
function trackType(t) {
  t = String(t || '').toLowerCase();
  if (/sofa\s*bed|day\s*-?bed/.test(t)) return 'sofa';
  if (/\b(bed|headboard)s?\b/.test(t)) return 'bed';
  if (/\b(bar|counter)\s*stool|\bstools?\b/.test(t)) return 'stool';
  if (/\btables?\b/.test(t)) return 'table';
  if (/arm\s*chair|accent\s*chair|lounge\s*chair|recliner/.test(t)) return 'armchair';
  if (/\bchairs?\b/.test(t)) return 'chair';
  return 'sofa';
}
const trackName = t => String(t || '').split(/\s+[-–|]\s+|\s*\|\s*|\s+size\b|:|\s\d{2,3}\s*[x×]/i)[0].trim().slice(0, 48) || 'Your piece';
function addWorkDays(iso, n) {
  const d = new Date(String(iso).slice(0, 10) + 'T12:00:00Z'); let k = 0;
  while (k < n) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w !== 0 && w !== 6) k++; }
  return d.toISOString().slice(0, 10);
}
/* dashboard → customer step (same rules as the tracker): time only moves a piece on WITHIN the dashboard stage it's in */
function trackStep(stage, since, drawn, fabricIn, delivered) {
  const SPLIT = 4, d = since ? workingDaysSince(since) : 0, half = since ? addWorkDays(since, SPLIT) : '';
  if (delivered) return { step: 13, since: delivered };
  switch (stage) {
    case 6: return { step: 12, since };
    case 5: return { step: 11, since };
    case 4: return d < 1 ? { step: 9, since } : { step: 10, since: addWorkDays(since, 1) };
    case 3: return d < SPLIT ? { step: 7, since } : { step: 8, since: half };
    case 2: return d < SPLIT ? { step: 5, since } : { step: 6, since: half };
    case 1: return { step: 4, since };
    default:
      if (!drawn) return { step: 0, since };
      if (fabricIn) return { step: 3, since: fabricIn };
      return workingDaysSince(drawn) < SPLIT ? { step: 1, since: drawn } : { step: 2, since: addWorkDays(drawn, SPLIT) };
  }
}
app.options('/api/order-status', (req, res) => {
  const o = req.headers.origin; if (TRACK_ORIGINS.includes(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'POST'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.status(204).end();
});
app.post('/api/order-status', express.text({ type: '*/*', limit: '2kb' }), async (req, res) => {
  const origin = req.headers.origin; if (TRACK_ORIGINS.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Cache-Control', 'no-store');
  const ip = clientIp(req), now = Date.now(), hits = (TRACK_HITS.get(ip) || []).filter(t => now - t < 15 * 60e3);
  if (hits.length >= 12) return res.status(429).json({ ok: false, error: 'busy' });
  hits.push(now); TRACK_HITS.set(ip, hits);
  if (TRACK_HITS.size > 5000) TRACK_HITS.clear();
  let b = {}; try { b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch (e) {}
  const num = String(b.order || '').replace(/\D/g, ''), ph = last9(b.phone);
  const notFound = () => res.json({ ok: false, error: 'notfound' });
  if (!num || num.length < 4 || ph.length < 8) return notFound();
  try {
    let o = (await cached('orders', FETCH.orders, false)).find(x => String(x.name || '').replace(/\D/g, '') === num);
    if (!o) { const r = await shopify(`orders.json?status=any&name=${encodeURIComponent('#' + num)}&fields=${ORDER_FIELDS}`, 1); o = r.find(x => String(x.name || '').replace(/\D/g, '') === num); }
    if (!o || o.cancelled_at) return notFound();
    const fin = (o.financial_status || '').toLowerCase(); if (fin === 'refunded' || fin === 'voided') return notFound();
    const phones = [o.phone, o.customer && o.customer.phone, o.shipping_address && o.shipping_address.phone, o.billing_address && o.billing_address.phone].map(last9).filter(x => x.length >= 8);
    if (!phones.includes(ph)) { logEvent('public', 'track_miss', { order: num, ip }); return notFound(); }
    const tags = o.tags || '', lis = o.line_items || [], stages = prodStagesFromTags(tags, lis.length), pd = stageDatesFromTags(tags),
      dlv = deliveredFromTags(tags), booked = deliveryFromTags(tags), created = (o.created_at || '').slice(0, 10), shipped = o.fulfillment_status === 'fulfilled';
    let fab = {}; try { fab = await fabricIndex(false); } catch (e) {}
    let specs = {}; try { ((await workerJson('/spec')).items || []).forEach(x => { specs[x.id] = x; }); } catch (e) {}
    const items = [];
    const grouped = mapLineItems(lis);
    lis.forEach((li, i) => {
      if (!isPiece(li) || (grouped[i] || {}).c9part) return;
      const st = stages[i] || 0, since = ((pd[i] || {})[st] || '').slice(0, 10) || created;
      const sp = specs[num + (lis.length > 1 ? '-' + (i + 1) : '')], drawn = sp && sp.status === 'complete' ? new Date(sp.at + 4 * 3600e3).toISOString().slice(0, 10) : '';
      const f = fab[o.id + ':' + i] || {}, delivered = (dlv[i] && dlv[i].d) || (shipped ? ((o.fulfillments || []).map(x => x.created_at).filter(Boolean).sort().pop() || '').slice(0, 10) : '');
      const s = trackStep(st, since, drawn, (f.delivered || '').slice(0, 10), delivered);
      const h = [...String(o.id) + i].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
      items.push({ name: trackName(li.title) + ((grouped[i] || {}).c9 ? ' · ' + grouped[i].c9 + ' pieces' : ((li.quantity || 1) > 1 ? ' ×' + li.quantity : '')), type: trackType(li.title), color: TRACK_COLORS[h % TRACK_COLORS.length],
        step: s.step, since: s.since || '', booked: booked[i] || '' });
    });
    if (!items.length && lis.length) {   /* nothing reads like a piece (e.g. a seat-depth change order): show the order as a whole */
      const st = stages[0] || 0, since = ((pd[0] || {})[st] || '').slice(0, 10) || created, s0 = trackStep(st, since, '', '', (dlv[0] && dlv[0].d) || '');
      items.push({ name: 'Your order', type: 'sofa', color: TRACK_COLORS[0], step: s0.step, since: s0.since || '', booked: booked[0] || '' }); }
    if (!items.length) return notFound();
    const pr = promiseOf(o), st = items.map(x => x.step), lo = Math.min.apply(null, st), hi = Math.max.apply(null, st);
    const shown = lo >= 10 ? lo : Math.min(hi, 9), slow = shown;   /* the stage the customer sees (same rule as the tracker) */
    logEvent('public', 'track_ok', { order: num, ip });
    /* ordered MORE than 14 days ago: never an estimated date — delivery "Being confirmed", no delay message (Mariam 7 Oct) */
    const confirm = (Date.parse(uaeNow().slice(0, 10)) - Date.parse(created)) / 864e5 > 14;
    res.json({ ok: true, order: o.name, items, late: !confirm && pr.over > 0 && slow < 11, overdue: pr.over > 0,   /* stored+: no delay message, but overdue keeps 'Being confirmed' */
      confirm, window: confirm ? null : (pr.src === 'tag' ? { from: pr.from, to: pr.to } : { from: addWorkDays(created, pr.lo), to: addWorkDays(created, pr.hi) }), today: uaeNow().slice(0, 10) });
  } catch (e) { res.status(502).json({ ok: false, error: 'unavailable' }); }
});

app.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const fresh = req.query.fresh === '1';
    const raw = await cached('orders', FETCH.orders, fresh);
    // Limit what the sales team sees: hide refunded/voided/cancelled orders entirely,
    // and hide shipped orders more than 3 days after they shipped. Owners use Shopify for the full history.
    const nowMs = Date.now(), THREE_DAYS = 3 * 24 * 3600 * 1000;
    const orderState = (o) => {
      const fin = (o.financial_status || '').toLowerCase();
      if (o.cancelled_at || fin === 'refunded' || fin === 'voided' || fin === 'partially_refunded') return 'refunded';
      if ((o.fulfillment_status || '') === 'fulfilled') return 'shipped';
      return 'open';   // an order only exists if it's paid, so open == paid == "in production"
    };
    const terminalMs = (o, st) => {
      if (st === 'shipped') { const fd = (o.fulfillments || []).map(f => f.created_at).filter(Boolean).sort(); return Date.parse(fd.length ? fd[fd.length - 1] : o.updated_at) || 0; }
      if (st === 'refunded') { return Date.parse(o.cancelled_at || o.updated_at) || 0; }
      return nowMs;
    };
    // Open orders always show. Shipped & refunded only show for 3 days after the event, then roll off
    // automatically (the window is relative to "now", so each day the oldest drop out — no cleanup job needed).
    // Open orders always show; shipped shows for 3 days then rolls off; refunded/voided/cancelled are hidden entirely.
    const visible = raw.filter(o => { const st = orderState(o); if (st === 'refunded') return false; return st === 'open' || (nowMs - terminalMs(o, st)) <= THREE_DAYS; });
    const orders = visible.map(o => ({
      id: o.id,
      order: o.name,
      kind: 'order',
      customer: bestName(o.customer, o.note, o.email),
      email: o.email || (o.customer && o.customer.email) || '',
      phone: (o.customer && o.customer.phone) || o.phone || (o.shipping_address && o.shipping_address.phone) || '',
      date: (o.created_at || '').slice(0, 10),
      financial_status: o.financial_status || '',
      fulfillment_status: o.fulfillment_status || 'unfulfilled',
      currency: o.currency || '',
      total: o.total_price || '',
      outstanding: Math.round((+o.total_outstanding || 0) * 100) / 100,   /* extra still to pay after a change */
      subtotal: o.subtotal_price || '',
      tax: o.total_tax || '',
      tags: o.tags || '',
      note: o.note || '',
      pdf_url: extractPdf(o.note),
      edit_state: (String(o.tags || '').match(/state:(s_[a-z0-9]+)/i) || [])[1] || '',
      online: o.source_name === 'web',   // placed by the customer on the website (no sales form: no Edit, no signed PDF) — Mariam 13 Oct
      shipping_address: mapAddress(o.shipping_address),
      billing_address: mapAddress(o.billing_address),
      admin_url: `https://${STORE}/admin/orders/${o.id}`,
      crew: crewFromTags(o.tags),
      prod_stages: prodStagesFromTags(o.tags, (o.line_items || []).length),
      prod_dates: stageDatesFromTags(o.tags),
      delivery: deliveryFromTags(o.tags),
      delivered: deliveredFromTags(o.tags),
      promise: promiseOf(o),
      prod_stage: Math.min.apply(null, prodStagesFromTags(o.tags, (o.line_items || []).length)),  // order-level = least-advanced line
      state: orderState(o),   // open | shipped | refunded  (safe to expose to factory — not price)
      items: qtyTags(mapLineItems(o.line_items), o.tags)
    }));
    const out = factoryOnly(req) ? orders.map(stripPrice) : orders;
    let stats = raw; try { stats = await cached('stats', FETCH.stats, false); } catch (e) {}
    let fab = {}; try { fab = await fabricIndex(false); } catch (e) {}
    out.forEach(o => { const f = {}; (o.items || []).forEach((it, i) => { const r = fab[o.id + ':' + i]; if (r) f[i] = r; }); o.fabric = f; });
    let nts = {}; try { nts = await notesDoc(false); } catch (e) {}
    out.forEach(o => { o.tnotes = nts[o.id] || []; });
    let ttg = {}; try { ttg = await ttagsDoc(false); } catch (e) {}
    out.forEach(o => { o.ttags = ttg[o.id] || []; });
    let dst = {}; try { dst = await drawDoc(false); } catch (e) {}
    out.forEach(o => { const m = {}; (o.items || []).forEach((it, i) => { if (dst[o.id + ':' + i]) m[i] = dst[o.id + ':' + i]; }); o.drawst = m; });
    res.json({ ok: true, orders: out, lead: leadTime(stats), weekly: weeklyOrders(stats) });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message, detail: e.body });
  }
});

app.get('/api/draft_orders', requireAuth, async (req, res) => {
  try {
    const fresh = req.query.fresh === '1';
    const raw = await cached('drafts', FETCH.drafts, fresh);
    const drafts = raw.map(d => ({
      id: d.id,
      order: d.name,
      kind: 'draft',
      customer: bestName(d.customer, d.note, d.email),
      email: d.email || (d.customer && d.customer.email) || '',   /* the draft's own email first (edits change it) */
      phone: (d.customer && d.customer.phone) || (d.shipping_address && d.shipping_address.phone) || '',
      date: (d.created_at || '').slice(0, 10),
      status: d.status || 'open',        // open | invoice_sent | completed
      currency: d.currency || '',
      total: d.total_price || '',
      subtotal: d.subtotal_price || '',
      tax: d.total_tax || '',
      tags: d.tags || '',
      note: d.note || '',
      pdf_url: extractPdf(d.note),
      signature: /signature:signed/.test(d.tags || '') ? 'signed' : (/signature:pending/.test(d.tags || '') ? 'pending' : ''),
      payment_method: /payment-cash/.test(d.tags || '') ? 'cash' : (/payment-bank-transfer/.test(d.tags || '') ? 'transfer' : (/payment-card/.test(d.tags || '') ? 'card' : '')),
      edit_state: (String(d.tags || '').match(/state:(s_[a-z0-9]+)/i) || [])[1] || '',
      invoice_url: d.invoice_url || '',
      shipping_address: mapAddress(d.shipping_address),
      billing_address: mapAddress(d.billing_address),
      admin_url: `https://${STORE}/admin/draft_orders/${d.id}`,
      items: qtyTags(mapLineItems(d.line_items), d.tags)
    }));
    const out = factoryOnly(req) ? drafts.map(stripPrice) : drafts;
    { let nts = {}; try { nts = await notesDoc(false); } catch (e) {} out.forEach(o => { o.tnotes = nts[o.id] || []; }); }
    res.json({ ok: true, drafts: out });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message, detail: e.body });
  }
});

// Factory advances the production timeline; stored as a `prodstage:N` tag on the order (persistent + visible in Shopify).
app.post('/api/production', requireAuth, async (req, res) => {
  if (!hasRole(req, 'factory')) return res.status(403).json({ ok: false, error: 'factory only' });
  const { id, stage } = req.body || {};
  const line = Math.max(0, parseInt((req.body || {}).line, 10) || 0);
  const s = clampStage(stage);
  if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  try {
    const r = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json?fields=id,tags`,
      { headers: { 'X-Shopify-Access-Token': TOKEN } });
    if (!r.ok) throw new Error('Shopify ' + r.status);
    const cur = ((await r.json()).order || {}).tags || '';
    // keep other tags; drop this line's old stage + any legacy whole-order stage.
    // Stage dates for this line: keep those below the new stage (and the new stage's own date if already set),
    // drop any above it (the line was moved back), then date the new stage if it has no date yet.
    const pdStage = t => { const m = t.match(/^pd:(\d+):(\d)@/); return m && +m[1] === line ? +m[2] : null; };
    const tags = cur.split(',').map(t => t.trim()).filter(t => {
      if (!t || new RegExp('^prodstage:' + line + ':').test(t) || /^prodstage:\d+$/.test(t)) return false;
      const ps = pdStage(t); return ps == null || ps <= s;
    });
    tags.push('prodstage:' + line + ':' + s);
    if (s > 0 && !tags.some(t => pdStage(t) === s)) tags.push('pd:' + line + ':' + s + '@' + uaeNow());
    const up = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json`, {
      method: 'PUT',
      headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: { id: Number(id), tags: tags.join(', ') } })
    });
    if (!up.ok) throw new Error('Shopify PUT ' + up.status);
    if (CACHE.orders) delete CACHE.orders;   // force fresh so the change shows immediately
    logEvent(req.session.username, 'production_stage', { id, line, stage: s, ip: clientIp(req) });
    res.json({ ok: true, line: line, stage: s });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Factory drags a team member onto a production stage of a line (or clears it: name empty)
app.post('/api/crew', requireAuth, async (req, res) => {
  if (!hasRole(req, 'factory')) return res.status(403).json({ ok: false, error: 'factory only' });
  const b = req.body || {}, id = b.id, line = Math.max(0, parseInt(b.line, 10) || 0), stage = parseInt(b.stage, 10);
  const name = String(b.name || '').replace(/[,@:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
  const op = b.op === 'remove' ? 'remove' : 'add';   // add one person to the stage, or remove one (no name = clear the stage)
  if (!id || !(stage >= 0 && stage <= 4)) return res.status(400).json({ ok: false, error: 'bad request' });
  try {
    const r = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json?fields=id,tags`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
    if (!r.ok) throw new Error('Shopify ' + r.status);
    const cur = ((await r.json()).order || {}).tags || '';
    const pre = 'crew:' + line + ':' + stage + ':';
    const tags = cur.split(',').map(t => t.trim()).filter(t => t && !(t.startsWith(pre) && (!name || t.slice(pre.length).split('@')[0] === name)));
    const day = uaeNow().slice(0, 10);
    if (name && op === 'add') tags.push(pre + name + '@' + day);
    const up = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json`, {
      method: 'PUT', headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: { id: Number(id), tags: tags.join(', ') } }) });
    if (!up.ok) throw new Error('Shopify PUT ' + up.status);
    if (CACHE.orders) delete CACHE.orders;
    logEvent(req.session.username, 'crew', { id, line, stage, name, op, ip: clientIp(req) });
    res.json({ ok: true, line, stage, name, op, date: day });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Book (or clear) the delivery date + time agreed with the customer for one line. Booking moves the line to stage 5.
app.post('/api/delivery', requireAuth, async (req, res) => {
  if (!hasRole(req, 'factory') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'only the factory team books deliveries' });
  const b = req.body || {}, id = b.id, line = Math.max(0, parseInt(b.line, 10) || 0);
  const when = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(b.when || '')) ? b.when : '';
  if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  try {
    const r = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json?fields=id,tags`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
    if (!r.ok) throw new Error('Shopify ' + r.status);
    const cur = ((await r.json()).order || {}).tags || '';
    const pdStage = t => { const m = t.match(/^pd:(\d+):(\d)@/); return m && +m[1] === line ? +m[2] : null; };
    let tags = cur.split(',').map(t => t.trim()).filter(t => t && !t.startsWith('delivery:' + line + ':'));
    const s = when ? 6 : (tags.some(t => pdStage(t) === 5) ? 5 : 4);   // booked → 6; cleared → back to the warehouse (5) if it was stored, else Packing
    tags = tags.filter(t => !new RegExp('^prodstage:' + line + ':').test(t) && !/^prodstage:\d+$/.test(t) && !(pdStage(t) != null && pdStage(t) > s));
    tags.push('prodstage:' + line + ':' + s);
    if (when) { tags.push('delivery:' + line + ':' + when); if (!tags.some(t => pdStage(t) === 6)) tags.push('pd:' + line + ':6@' + uaeNow()); }
    const up = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json`, {
      method: 'PUT', headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: { id: Number(id), tags: tags.join(', ') } }) });
    if (!up.ok) throw new Error('Shopify PUT ' + up.status);
    if (CACHE.orders) delete CACHE.orders;
    logEvent(req.session.username, 'delivery', { id, line, when, ip: clientIp(req) });
    res.json({ ok: true, line, when, stage: s });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Delivered: record it on the order, then mark THAT line item fulfilled in Shopify (the only thing we write back).
// Needs the app's fulfilment permission (write_merchant_managed_fulfillment_orders); without it the delivery is still
// recorded and the dashboard shows "Shopify not updated yet" so it can be retried once the permission is added.
async function shopifyGql(query, variables) {
  const r = await fetch(`https://${STORE}/admin/api/${APIVER}/graphql.json`, { method: 'POST',
    headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  return r.json();
}
async function fulfilLine(orderId, line) {
  const q = `query($id:ID!){ order(id:$id){ lineItems(first:50){ nodes{ id } } fulfillmentOrders(first:20){ nodes{ id status lineItems(first:50){ nodes{ id remainingQuantity lineItem{ id } } } } } } }`;
  const d = await shopifyGql(q, { id: 'gid://shopify/Order/' + orderId });
  if (d.errors) throw new Error((d.errors[0] && d.errors[0].message) || 'Shopify error');
  const o = d.data && d.data.order; if (!o) throw new Error('order not found');
  const li = (o.lineItems.nodes[line] || {}).id; if (!li) throw new Error('line not found');
  for (const fo of o.fulfillmentOrders.nodes) {
    if (!['OPEN', 'IN_PROGRESS'].includes(fo.status)) continue;
    const fli = fo.lineItems.nodes.find(x => x.lineItem.id === li && x.remainingQuantity > 0);
    if (!fli) continue;
    const m = `mutation($f:FulfillmentInput!){ fulfillmentCreate(fulfillment:$f){ fulfillment{ id status } userErrors{ field message } } }`;
    const r = await shopifyGql(m, { f: { notifyCustomer: false, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id, fulfillmentOrderLineItems: [{ id: fli.id, quantity: fli.remainingQuantity }] }] } });
    if (r.errors) throw new Error((r.errors[0] && r.errors[0].message) || 'Shopify error');
    const ue = r.data.fulfillmentCreate.userErrors; if (ue && ue.length) throw new Error(ue[0].message);
    return true;
  }
  return true;   // nothing left to fulfil for this line (already fulfilled)
}
app.post('/api/delivered', requireAuth, async (req, res) => {
  for (const k in SHIPPED_CHECK) delete SHIPPED_CHECK[k];   /* delivered / undone → re-check the spec lock */
  if (!hasRole(req, 'factory') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'factory only' });
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), line = Math.max(0, parseInt(b.line, 10) || 0), undo = !!b.undo;
  if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  const today = uaeNow().slice(0, 10), picked = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : '';
  if (picked && picked > today) return res.status(400).json({ ok: false, error: 'the delivered date can\'t be in the future' });
  try {
    const r = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json?fields=id,tags`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
    if (!r.ok) throw new Error('Shopify ' + r.status);
    const cur = ((await r.json()).order || {}).tags || '';
    let tags = cur.split(',').map(t => t.trim()).filter(t => t && !t.startsWith('delivered:' + line + '@'));
    const day = picked || today;   /* the date the team picked (calendar), else today */
    if (b.dateOnly) {   /* just correcting the recorded date */
      tags.push('delivered:' + line + '@' + day);
      const up0 = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json`, { method: 'PUT',
        headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ order: { id: Number(id), tags: tags.join(', ') } }) });
      if (!up0.ok) throw new Error('Shopify PUT ' + up0.status);
      if (CACHE.orders) delete CACHE.orders;
      logEvent(req.session.username, 'delivered_date', { id, line, date: day, ip: clientIp(req) });
      return res.json({ ok: true, line, date: day });
    }
    if (!undo) tags.push('delivered:' + line + '@' + day);
    let shop = false, shopErr = '';
    if (!undo && !tags.includes('shopfulfilled:' + line)) {
      try { await fulfilLine(id, line); shop = true; tags.push('shopfulfilled:' + line); }
      catch (e) { shopErr = /access|scope|permission|denied/i.test(e.message) ? 'needs-permission' : e.message; }
    } else if (!undo) shop = true;
    const up = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json`, { method: 'PUT',
      headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ order: { id: Number(id), tags: tags.join(', ') } }) });
    if (!up.ok) throw new Error('Shopify PUT ' + up.status);
    if (CACHE.orders) delete CACHE.orders;
    logEvent(req.session.username, undo ? 'delivered_undo' : 'delivered', { id, line, shopify: shop ? 'fulfilled' : shopErr, ip: clientIp(req) });
    res.json({ ok: true, line, date: undo ? '' : day, shopify: shop, shopErr });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Staff pass for the sales form (nader.ae/pages/sales-form is staff-only): signed with FORM_SECRET, valid 12h.
// The form asks the worker to verify it; it carries who logged in so the form can lock the Sales Agent.
app.get('/api/formlink', requireAuth, (req, res) => {
  if (!hasRole(req, 'sales') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'sales only' });
  if (!FORM_SECRET) return res.status(500).json({ ok: false, error: 'not configured' });
  const payload = Buffer.from(JSON.stringify({ u: req.session.username, n: req.session.name, a: hasRole(req, 'admin'), e: Date.now() + 12 * 3600e3 })).toString('base64url');
  const sig = crypto.createHmac('sha256', FORM_SECRET).update(payload).digest('hex');
  logEvent(req.session.username, 'sales_form_open', { ip: clientIp(req) });
  res.json({ ok: true, k: payload + '.' + sig });
});

// Change the payment method on a SIGNED draft (customer picked the wrong one) — no re-signing needed:
// swaps the payment-* tag, updates the "💳 Payment method" note line and records who changed it.
app.post('/api/draft/payment', requireAuth, async (req, res) => {
  if (!hasRole(req, 'sales') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'not allowed' });
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), m = String(b.method || '');
  const TAG = { cash: 'payment-cash', transfer: 'payment-bank-transfer', card: 'payment-card' }, NAME = { cash: 'CASH', transfer: 'BANK TRANSFER', card: 'CARD' };
  if (!id || !TAG[m]) return res.status(400).json({ ok: false, error: 'bad request' });
  try {
    const g = await fetch(`https://${STORE}/admin/api/${APIVER}/draft_orders/${id}.json?fields=id,tags,note,status,invoice_url`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
    if (!g.ok) throw new Error('Shopify ' + g.status);
    const d = (await g.json()).draft_order || {};
    if (d.status === 'completed') return res.status(409).json({ ok: false, error: 'already paid' });
    const old = /payment-cash/.test(d.tags || '') ? 'cash' : /payment-bank-transfer/.test(d.tags || '') ? 'transfer' : /payment-card/.test(d.tags || '') ? 'card' : '';
    const tags = String(d.tags || '').split(',').map(t => t.trim()).filter(t => t && !/^payment-(cash|bank-transfer|card)$/.test(t)); tags.push(TAG[m]);
    const who = req.session.name || req.session.username, day = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
    let note = String(d.note || '');
    note = /💳 Payment method: [^\n]*/.test(note) ? note.replace(/💳 Payment method: [^\n]*/, '💳 Payment method: ' + NAME[m]) : '💳 Payment method: ' + NAME[m] + '\n' + note;
    note += `\nPayment method changed${old ? ' from ' + NAME[old] : ''} to ${NAME[m]} by ${who}, ${day}`;
    const u = await fetch(`https://${STORE}/admin/api/${APIVER}/draft_orders/${id}.json`, { method: 'PUT',
      headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ draft_order: { id: Number(id), tags: tags.join(', '), note } }) });
    if (!u.ok) throw new Error('Shopify PUT ' + u.status);
    if (CACHE.drafts) delete CACHE.drafts;
    logEvent(req.session.username, 'payment_method_changed', { id, from: old, to: m, ip: clientIp(req) });
    res.json({ ok: true, method: m, invoice_url: d.invoice_url || '' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Mark a cash / bank-transfer draft as PAID → completes the draft into a real (paid) order,
// which moves it out of Drafts and into Orders. (Card orders convert via the checkout link.)
/* ---------- extra to pay after a change to a PAID order (Mariam 6 Oct): the agent sends the payment request from the
   dashboard — Shopify never emails the customer. The link is Shopify's own "pay the balance" page for the SAME order. ---------- */
const BALANCE_TEMPLATE = process.env.BALANCE_TEMPLATE || 'template_yytt6ol';   /* EmailJS "extra payment" template (Mariam 8 Oct) */   /* EmailJS template id for the "extra to pay" email */
app.post('/api/order/balance', requireAuth, async (req, res) => {
  if (!hasRole(req, 'sales') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'not allowed' });
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), action = String(b.action || 'link');
  if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  try {
    const d = await shopifyGql(`query($id:ID!){ order(id:$id){ name email totalOutstandingSet{ shopMoney{ amount } } paymentCollectionDetails{ additionalPaymentCollectionUrl } } }`   /* no customer{} — the token has no read_customers (it made Shopify refuse the whole request, 8 Oct) */, { id: 'gid://shopify/Order/' + id });
    if (d.errors) throw new Error((d.errors[0] && d.errors[0].message) || 'Shopify error');
    const o = d.data && d.data.order; if (!o) throw new Error('order not found');
    const due = Math.round(+((o.totalOutstandingSet || {}).shopMoney || {}).amount * 100) / 100 || 0;
    const url = (o.paymentCollectionDetails || {}).additionalPaymentCollectionUrl || '';
    const who = req.session.name || req.session.username, day = uaeNow().slice(0, 10);
    if (action === 'link') return res.json({ ok: true, due, url });
    if (due <= 0.5) return res.json({ ok: false, error: 'Nothing left to pay on this order' });
    if (action === 'email') {
      if (!BALANCE_TEMPLATE) return res.json({ ok: true, emailed: false, error: 'no-template', due, url });
      const ro = (await cached('orders', FETCH.orders, false)).find(x => String(x.id) === id) || {};
      const to = o.email || ro.email || ((ro.customer || {}).email) || '';
      const nm = String(bestName(ro.customer, ro.note, ro.email) || '').trim();
      const mail = await sendDrawingEmail(req, to, { customer_name: nm && !/@/.test(nm) ? nm : 'there', order_no: o.name, amount: due.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), pay_link: url }, BALANCE_TEMPLATE);
      if (mail.emailed) tagOrder(id, 'balsent:' + day, 'balsent:').catch(() => {});
      logEvent(req.session.username, 'balance_email', { id, due, emailed: mail.emailed, ip: clientIp(req) });
      return res.json({ ok: true, emailed: mail.emailed, to: mail.to || '', error: mail.error || '', due, url });
    }
    if (action === 'sent') {   /* sent by WhatsApp / copied — just remember it was sent */
      tagOrder(id, 'balsent:' + day, 'balsent:').catch(() => {});
      return res.json({ ok: true });
    }
    if (action === 'paid') {   /* paid by cash / bank transfer / Ziina — record it on the same order */
      const m = await shopifyGql(`mutation($input:OrderMarkAsPaidInput!){ orderMarkAsPaid(input:$input){ order{ id displayFinancialStatus } userErrors{ message } } }`, { input: { id: 'gid://shopify/Order/' + id } });
      if (m.errors) throw new Error((m.errors[0] && m.errors[0].message) || 'Shopify error');
      const ue = m.data.orderMarkAsPaid.userErrors; if (ue && ue.length) throw new Error(ue[0].message);
      tagOrder(id, 'balpaid:' + day + '@' + String(who).replace(/[,]/g, ' '), 'balsent:').catch(() => {});
      if (CACHE.orders) delete CACHE.orders;
      logEvent(req.session.username, 'balance_paid', { id, due, ip: clientIp(req) });
      return res.json({ ok: true, paid: due });
    }
    res.status(400).json({ ok: false, error: 'unknown action' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
/* ✎ Change order on ANY paid order (website orders too — they have no saved form to re-open). Mariam 6 Oct:
   - the changes (seat depth, fabric, shape, other…) are queued for the order line's SPEC SHEET, which applies them the next
     time it opens (the dashboard opens it straight away) → the drawing redraws, the change is logged, and if the customer
     had already been sent / approved the drawing it goes to "Needs re-signing";
   - ONE total for the extra (incl. VAT, 0 = no charge) is added to the SAME Shopify order — Shopify does NOT email the
     customer; the team sends the payment request from the dashboard. */
app.post('/api/order/change', requireAuth, async (req, res) => {
  if (!hasRole(req, 'sales') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'not allowed' });
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), spec = String(b.spec || '').replace(/[^A-Za-z0-9-]/g, '');
  const amount = Math.max(0, Math.round((+b.amount || 0) * 100) / 100);
  const changes = (Array.isArray(b.changes) ? b.changes : []).slice(0, 20).map(c => ({ type: String(c.type || 'other').slice(0, 20), label: String(c.label || '').slice(0, 60), value: String(c.value || '').trim().slice(0, 300) })).filter(c => c.value);
  if (!id || !spec || !changes.length) return res.status(400).json({ ok: false, error: 'add at least one change' });
  try {
    const who = req.session.name || req.session.username, summary = changes.map(c => c.label + ' → ' + c.value).join('; ').slice(0, 240);
    if (amount > 0) {
      const gq = async (q, v) => { const d = await shopifyGql(q, v); if (d.errors) throw new Error((d.errors[0] && d.errors[0].message) || 'Shopify error'); return d.data; };
      const ue = x => { if (x && x.userErrors && x.userErrors.length) throw new Error(x.userErrors[0].message); return x; };
      const incl = !!((await gq('{ shop { taxesIncluded } }')).shop || {}).taxesIncluded;
      const cid = ue((await gq('mutation($id:ID!){ orderEditBegin(id:$id){ calculatedOrder{ id } userErrors{ message } } }', { id: 'gid://shopify/Order/' + id })).orderEditBegin).calculatedOrder.id;
      ue((await gq('mutation($id:ID!,$t:String!,$p:MoneyInput!,$tx:Boolean){ orderEditAddCustomItem(id:$id,title:$t,price:$p,quantity:1,taxable:$tx,requiresShipping:false){ calculatedLineItem{ id } userErrors{ message } } }',
        { id: cid, t: 'Change to order: ' + summary, p: { amount: amount.toFixed(2), currencyCode: 'AED' }, tx: incl })).orderEditAddCustomItem);
      ue((await gq('mutation($id:ID!,$n:String){ orderEditCommit(id:$id,notifyCustomer:false,staffNote:$n){ order{ id } userErrors{ message } } }',
        { id: cid, n: 'Change by ' + who + ' — extra AED ' + amount.toFixed(2) })).orderEditCommit);
    }
    /* record it on the order note (sales + admin see it; the factory view strips AED lines) */
    try {
      const g = await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json?fields=id,note`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
      const note = (((await g.json()).order || {}).note) || '';
      const line = `✎ Changed ${uaeNow().replace('T', ' ')} by ${who} (item ${spec.split('-')[1] || 1}): ${summary}` + (amount > 0 ? ` · extra AED ${amount.toFixed(2)}` : ' · no extra charge');
      await fetch(`https://${STORE}/admin/api/${APIVER}/orders/${id}.json`, { method: 'PUT', headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: { id: Number(id), note: (note + '\n' + line).trim().slice(-5000) } }) });
    } catch (e) {}
    const doc = (await docGet('ochanges')) || {};
    (doc[spec] = doc[spec] || []).push({ id: 'c' + Date.now().toString(36), t: uaeNow(), by: who, changes, amount });
    await docSet('ochanges', doc);
    if (CACHE.orders) delete CACHE.orders;
    logEvent(req.session.username, 'order_change', { id, spec, amount, summary, ip: clientIp(req) });
    res.json({ ok: true });
  } catch (e) {
    const m = String(e.message || e);
    res.status(500).json({ ok: false, error: /access|scope|denied|permission/i.test(m) ? 'Shopify hasn’t given the dashboard permission to edit orders' : m });
  }
});
/* the spec sheet asks for changes waiting for it, applies them, then marks them done */
app.get('/api/order/changes', requireAuth, async (req, res) => {
  const spec = String(req.query.spec || '').replace(/[^A-Za-z0-9-]/g, '');
  try { const doc = (await docGet('ochanges')) || {}; res.json({ ok: true, items: (doc[spec] || []).filter(c => !c.applied) }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.post('/api/order/changes/applied', requireAuth, async (req, res) => {
  const b = req.body || {}, spec = String(b.spec || '').replace(/[^A-Za-z0-9-]/g, ''), ids = new Set(b.ids || []);
  try { const doc = (await docGet('ochanges')) || {}; (doc[spec] || []).forEach(c => { if (ids.has(c.id)) c.applied = { t: uaeNow(), by: req.session.name || req.session.username }; });
    await docSet('ochanges', doc); res.json({ ok: true }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.post('/api/mark_paid', requireAuth, async (req, res) => {
  if (!hasRole(req, 'sales') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'not allowed' });
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  try {
    // No payment_pending param → Shopify marks the resulting order as PAID.
    const r = await fetch(`https://${STORE}/admin/api/${APIVER}/draft_orders/${id}/complete.json`, {
      method: 'PUT',
      headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' }
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ ok: false, error: 'Shopify ' + r.status, detail: data });
    const dd = data.draft_order || {};
    if (CACHE.drafts) delete CACHE.drafts;   // draft is now completed → hide from Drafts
    if (CACHE.orders) delete CACHE.orders;    // new order appears in Orders
    logEvent(req.session.username, 'mark_paid', { id, order_id: dd.order_id, ip: clientIp(req) });
    res.json({ ok: true, order_id: dd.order_id, status: dd.status });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* ---------- factory spec sheets (saved per order line in Cloudflare KV via the worker) ---------- */
const specKey = id => String(id || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 80);
async function workerJson(pathname, opts) {
  const r = await fetch(WORKER_URL + pathname, Object.assign({}, opts, {
    headers: Object.assign({ 'X-Form-Secret': FORM_SECRET, 'Content-Type': 'application/json' }, (opts && opts.headers) || {})
  }));
  return r.json().catch(() => ({ ok: false, error: 'bad worker response' }));
}
/* 27 Nov 2026 (Mariam): "Old orders" lookup for the sales team — ANY order by its number (delivered ones too, which the
   order list drops 3 days after shipping), with its spec sheet(s), the team's notes and the production / delivery dates.
   Read-only. Prices are stripped for factory-only logins. */
app.get('/api/lookup', requireAuth, async (req, res) => {
  const no = String(req.query.no || '').replace(/\D/g, '');
  if (no.length < 4 || no.length > 12) return res.status(400).json({ ok: false, error: 'Type the order number (e.g. 29292890)' });
  try {
    const list = await shopify(`orders.json?status=any&name=${encodeURIComponent('#' + no)}&limit=5&fields=${ORDER_FIELDS}`, 1);
    const o = list.find(x => String(x.name || '').replace(/\D/g, '') === no);
    if (!o) return res.json({ ok: false, error: 'No order #' + no + ' in Shopify' });
    const fin = (o.financial_status || '').toLowerCase();
    const state = (o.cancelled_at || fin === 'refunded' || fin === 'voided') ? 'cancelled' : (o.fulfillment_status === 'fulfilled' ? 'delivered' : 'open');
    const items = qtyTags(mapLineItems(o.line_items), o.tags);
    const ids = items.map((it, i) => specKey(items.length > 1 ? o.name + '-' + (i + 1) : o.name));
    const sheets = await Promise.all(ids.map(id => workerJson('/spec/' + id).then(d => (d && d.ok && d.data) ? { id, saved: true, status: d.status || '' } : { id, saved: false }).catch(() => ({ id, saved: false }))));
    let nts = {}; try { nts = await notesDoc(false); } catch (e) {}
    const agent = (String(o.note || '').match(/Agent:\s*([^\n·]+?)\s*(?:·|\n|$)/) || [])[1] || '';
    const out = {
      id: o.id, order: o.name, customer: bestName(o.customer, o.note, o.email), date: (o.created_at || '').slice(0, 10),
      state, agent: agent.trim(), note: o.note || '', pdf_url: extractPdf(o.note), total: o.total_price || '', currency: o.currency || '',
      fulfilled: ((o.fulfillments || []).map(f => f.created_at).filter(Boolean).sort().pop() || '').slice(0, 10),
      prod_stages: prodStagesFromTags(o.tags, (o.line_items || []).length), prod_dates: stageDatesFromTags(o.tags),
      delivery: deliveryFromTags(o.tags), delivered: deliveredFromTags(o.tags), crew: crewFromTags(o.tags),
      items: items.map((it, i) => Object.assign({}, it, { spec: sheets[i] })), tnotes: nts[o.id] || []
    };
    if (factoryOnly(req)) { delete out.total; out.note = ''; out.items = out.items.map(it => { const c = Object.assign({}, it); delete c.price; return c; }); }
    logEvent(req.session.username, 'lookup', { no, ip: clientIp(req) });
    res.json({ ok: true, order: out });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
/* 27 Nov 2026 (Mariam): the Shipped chip lists EVERY delivered order (the order list drops them 3 days after shipping). Only what the
   row needs — number, customer, date, items — no prices, notes or tags. On the dashboard they open only as a read-only PICTURE of the
   spec sheet; nothing on them can be edited from there. Orders placed in 2026 only, cached like the order list. */
const SHIPPED_FIELDS = 'id,name,created_at,customer,email,note,line_items,fulfillments,cancelled_at,financial_status,source_name';
FETCH.shippedAll = async () => {
  const since = '2026-01-01T00:00:00+04:00';   /* Mariam 27 Nov: 2026 orders only */
  return shopify(`orders.json?status=any&fulfillment_status=shipped&created_at_min=${encodeURIComponent(since)}&limit=250&fields=${SHIPPED_FIELDS}`, 20);
};
app.get('/api/shipped', requireAuth, async (req, res) => {
  try {
    const raw = await cached('shippedAll', FETCH.shippedAll, req.query.fresh === '1');
    const out = raw.filter(o => { const fin = (o.financial_status || '').toLowerCase(); return !o.cancelled_at && fin !== 'refunded' && fin !== 'voided' && fin !== 'partially_refunded'; })
      .map(o => ({
        id: o.id, order: o.name, kind: 'order', old: 1, state: 'shipped', customer: bestName(o.customer, o.note, o.email),
        date: (o.created_at || '').slice(0, 10), online: o.source_name === 'web',
        fulfilled: ((o.fulfillments || []).map(f => f.created_at).filter(Boolean).sort().pop() || '').slice(0, 10),
        items: qtyTags(mapLineItems(o.line_items), '').map(it => ({ product: it.product, variant: it.variant, qty: it.qty, note: it.note, c9part: it.c9part }))
      }));
    res.json({ ok: true, orders: out });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
/* ---------- PROOF OF DELIVERY (27 Nov 2026, Mariam) ----------
   The delivery team's form (/delivery, no login) sends: order number, who delivered, the customer's typed name, the customer's
   finger signature, at least one photo of the delivered furniture, and the customer's agreement to the delivery terms (the exact
   wording is stored with the proof). Stored for good: photos + signature as files, the record in the "pod" doc, keyed by order id.
   Nothing can be edited or deleted from anywhere — a second delivery for the same order (e.g. a missing piece) is added beside it.
   Public endpoints are rate-limited and only accept a real 2026 order that isn't cancelled. */
const POD_TERMS_VERSION = '2026-11-28';   /* Mariam 27 Nov: short sentence on the form; 28 Nov: + a few short points the customer can open / close; full terms on the website page */
const POD_TERMS_URL = 'https://nader.ae/pages/delivery-acceptance';
const POD_TERMS = 'I confirm my Nader furniture has been delivered today and I agree to the full delivery terms.';
const POD_POINTS = [   /* short version of nader.ae/pages/delivery-acceptance — change both together and bump POD_TERMS_VERSION */
  'I checked my furniture with the delivery team before signing.',
  'It arrived complete, with no damage, stains, marks or scuffs.',
  'Any problem must be shown to the delivery team now, before I sign.',
  'Marks or stains reported after delivery are not treated as delivery damage.',
  'My 5-year warranty for manufacturing faults is not affected.'];
const POD_HITS = new Map();
function podLimit(req, kind, max, mins) {
  const k = kind + ':' + clientIp(req), now = Date.now(), h = (POD_HITS.get(k) || []).filter(t => now - t < mins * 60e3);
  if (h.length >= max) return false; h.push(now); POD_HITS.set(k, h); return true;
}
async function podOrder(no) {
  no = String(no || '').replace(/\D/g, '');
  if (no.length < 6 || no.length > 12) return null;
  const list = await shopify(`orders.json?status=any&name=${encodeURIComponent('#' + no)}&limit=5&fields=id,name,created_at,cancelled_at,financial_status,line_items`, 1);
  const o = list.find(x => String(x.name || '').replace(/\D/g, '') === no);
  if (!o || o.cancelled_at || /refunded|voided/i.test(o.financial_status || '') || String(o.created_at || '') < '2026') return null;
  return o;
}
let POD = null, POD_AT = 0, podQ = Promise.resolve();
async function podDoc(fresh) {
  if (!fresh && POD && Date.now() - POD_AT < 15000) return POD;
  const d = await workerJson('/doc/pod'); if (d && d.ok) { POD = d.data || {}; POD_AT = Date.now(); }
  return POD || {};
}
app.get('/api/pod/terms', (req, res) => res.json({ ok: true, version: POD_TERMS_VERSION, text: POD_TERMS, points: POD_POINTS, url: POD_TERMS_URL }));
app.get('/api/pod/check', async (req, res) => {
  if (!podLimit(req, 'check', 40, 15)) return res.status(429).json({ ok: false, error: 'Too many tries — wait a few minutes' });
  try {
    const o = await podOrder(req.query.no);
    if (!o) return res.json({ ok: false, error: 'Order not found — check the number' });
    const items = qtyTags(mapLineItems(o.line_items), '').filter(it => !it.note).map(it => (+it.qty > 1 ? it.qty + ' × ' : '') + it.product);
    const done = ((await podDoc(false))[o.id] || []).length;
    res.json({ ok: true, order: o.name, items, done });   /* no customer details on this public check */
  } catch (e) { res.status(502).json({ ok: false, error: 'Could not check the order — try again' }); }
});
const dataUrlBuf = (u, re) => { const m = String(u || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/); if (!m || (re && !re.test(m[1]))) return null; return { type: m[1], buf: Buffer.from(m[2], 'base64') }; };
const isImg = b => b && b.length > 200 && ((b[0] === 0xFF && b[1] === 0xD8) || (b[0] === 0x89 && b[1] === 0x50) || (b.slice(0, 4).toString() === 'RIFF'));
async function putFile(buf, type, name) {
  const fid = crypto.randomBytes(12).toString('hex');
  const up = await fetch(WORKER_URL + '/file/' + fid, { method: 'PUT', body: buf, headers: { 'X-Form-Secret': FORM_SECRET, 'Content-Type': type, 'X-File-Name': name } });
  if (!up.ok) throw new Error('upload failed ' + up.status);
  return fid;
}
app.post('/api/pod', async (req, res) => {
  if (!podLimit(req, 'submit', 15, 60)) return res.status(429).json({ ok: false, error: 'Too many forms sent — wait a while and try again' });
  const b = req.body || {}, clean = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const customer = clean(b.customer, 80), driver = clean(b.driver, 60), issues = String(b.issues || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 1000);
  if (customer.length < 3) return res.status(400).json({ ok: false, error: 'Customer name is missing' });
  if (driver.length < 2) return res.status(400).json({ ok: false, error: 'Your name is missing' });
  if (b.agree !== true) return res.status(400).json({ ok: false, error: 'The customer must tick “I agree”' });
  const sig = dataUrlBuf(b.signature, /png/);
  if (!sig || !isImg(sig.buf) || sig.buf.length > 600e3) return res.status(400).json({ ok: false, error: 'The customer must sign' });
  const photos = (Array.isArray(b.photos) ? b.photos : []).slice(0, 10)   /* 30 Nov 2026 (Mariam): up to 10 photos */
   .map(u => dataUrlBuf(u)).filter(p => p && isImg(p.buf) && p.buf.length < 3e6);
  if (!photos.length) return res.status(400).json({ ok: false, error: 'Add a photo of the delivery' });
  try {
    const o = await podOrder(b.no);
    if (!o) return res.status(400).json({ ok: false, error: 'Order not found — check the number' });
    const tag = o.name.replace(/\D/g, '');
    const sigId = await putFile(sig.buf, sig.type, 'signature-' + tag + '.png');
    const ph = []; for (let i = 0; i < photos.length; i++) ph.push(await putFile(photos[i].buf, photos[i].type, 'delivery-' + tag + '-' + (i + 1) + (photos[i].type === 'image/png' ? '.png' : '.jpg')));
    const rec = { id: crypto.randomBytes(6).toString('hex'), order: o.name, at: uaeNow(), customer, driver, issues, signature: sigId, photos: ph,
      agreed: true, terms: POD_TERMS, termsPoints: POD_POINTS, termsUrl: POD_TERMS_URL, termsVersion: POD_TERMS_VERSION, ip: clientIp(req), ua: String(req.headers['user-agent'] || '').slice(0, 200) };
    const run = podQ.then(async () => {
      const all = JSON.parse(JSON.stringify(await podDoc(true)));
      (all[o.id] = all[o.id] || []).push(rec);
      const out = await docSet('pod', all); if (!out || !out.ok) throw new Error('save failed');
      POD = all; POD_AT = Date.now();
    });
    podQ = run.catch(() => {});
    await run;
    logEvent('delivery:' + driver, 'pod_submit', { order: o.name, ip: clientIp(req) });
    res.json({ ok: true, order: o.name, at: rec.at, ref: rec.id });
  } catch (e) { res.status(502).json({ ok: false, error: 'Could not save — check the internet and press Submit again' }); }
});
/* staff: which orders have a proof (for the dashboard buttons) and the proof itself (read-only) */
app.get('/api/pods', requireAuth, async (req, res) => {
  try { const all = await podDoc(false), out = {}; Object.keys(all).forEach(k => { if ((all[k] || []).length) out[k] = all[k].length; }); res.json({ ok: true, pods: out }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.get('/api/pod', requireAuth, async (req, res) => {
  const id = String(req.query.id || '').replace(/\D/g, '');
  try {
    const all = await podDoc(false);
    let key = id; if (!all[key]) { const no = String(req.query.no || '').replace(/\D/g, ''); key = Object.keys(all).find(k => (all[k] || []).some(r => r.order.replace(/\D/g, '') === no)) || ''; }
    const list = (all[key] || []).map(r => { const c = Object.assign({}, r); delete c.ip; delete c.ua; return c; });
    if (!list.length) return res.json({ ok: false, error: 'No proof of delivery for this order yet' });
    logEvent(req.session.username, 'pod_view', { id: key, ip: clientIp(req) });
    res.json({ ok: true, list });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
/* 21 Dec 2026 (Mariam, for the sales team): a customer's OTHER orders, shown in the order panel. Matched ONLY on the exact
   email (any capitals) or the exact mobile number — compared as digits, so 050 645 7861 = +971 50 645 7861 = 506457861.
   A name alone never matches. Every order ever placed (~2,200) is kept in memory and refreshed in the background every 10 min. */
const custPhone = p => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('00')) d = d.slice(2); if (d.startsWith('971') && d.length >= 11) d = d.slice(3); d = d.replace(/^0+/, ''); return d.length >= 7 ? d : ''; };
const custEmail = e => { const x = String(e || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x) ? x : ''; };
const CUST_FIELDS = 'id,name,created_at,email,contact_email,phone,customer,shipping_address,billing_address,total_price,currency,financial_status,fulfillment_status,cancelled_at,line_items';
let CUST_IDX = { at: 0, data: null, pending: null };
function custIndexFetch() {
  if (CUST_IDX.pending) return CUST_IDX.pending;
  CUST_IDX.pending = shopify(`orders.json?status=any&limit=250&fields=${CUST_FIELDS}`, 40).then(list => {
    const data = list.map(o => {
      const c = o.customer || {}, sa = o.shipping_address || {}, ba = o.billing_address || {};
      const nm = [c.first_name, c.last_name].filter(Boolean).join(' ') || sa.name || ba.name || '';
      return { id: o.id, order: o.name, date: String(o.created_at || '').slice(0, 10), created_at: o.created_at, customer: nm,
        total: o.total_price, currency: o.currency, financial_status: o.financial_status || '', fulfillment_status: o.fulfillment_status || '', cancelled: !!o.cancelled_at,
        items: (o.line_items || []).map(li => ({ product: li.title || li.name || '', variant: li.variant_title || '', qty: li.quantity || 1 })),
        emails: [...new Set([o.email, o.contact_email, c.email].map(custEmail).filter(Boolean))],
        phones: [...new Set([o.phone, c.phone, sa.phone, ba.phone].map(custPhone).filter(Boolean))],
        admin_url: `https://${STORE}/admin/orders/${o.id}` };
    });
    CUST_IDX = { at: Date.now(), data, pending: null }; return data;
  }).catch(e => { CUST_IDX.pending = null; throw e; });
  return CUST_IDX.pending;
}
async function custIndex() {
  if (CUST_IDX.data) { if (Date.now() - CUST_IDX.at > 10 * 60e3) custIndexFetch().catch(() => {}); return CUST_IDX.data; }
  return custIndexFetch();
}
app.get('/api/customer_orders', requireAuth, async (req, res) => {
  if (!hasRole(req, 'sales') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'sales only' });
  const em = custEmail(req.query.email), ph = custPhone(req.query.phone);
  if (!em && !ph) return res.json({ ok: true, orders: [] });
  try {
    /* the very first build after a restart takes ~70 s (2,200 orders) — don't keep the panel waiting for it */
    const idx = await Promise.race([custIndex(), new Promise(r => setTimeout(() => r(null), 20e3))]);
    if (!idx) return res.json({ ok: false, warming: true, error: 'still loading the order history' });
    const out = idx.filter(o => (em && o.emails.includes(em)) || (ph && o.phones.includes(ph))).sort(byNewest).slice(0, 60)
      .map(o => { const { emails, phones, ...rest } = o; return Object.assign(rest, { by: [em && emails.includes(em) ? 'email' : '', ph && phones.includes(ph) ? 'mobile' : ''].filter(Boolean) }); });
    res.json({ ok: true, orders: out, at: CUST_IDX.at });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
setTimeout(() => custIndexFetch().catch(() => {}), 20e3);   // warm it shortly after start-up

app.get('/api/specs', requireAuth, async (req, res) => {
  try { res.json(await workerJson('/spec')); } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.get('/api/spec', requireAuth, async (req, res) => {
  const id = specKey(req.query.id); if (!id) return res.status(400).json({ ok: false, error: 'no id' });
  try {
    const out = await workerJson('/spec/' + id);
    /* the sales team's comments are for sales / admin only (Mariam 14 Oct) — a factory-only login never receives them */
    if (factoryOnly(req) && out && out.data && out.data.teamNotes) { out.data = Object.assign({}, out.data); delete out.data.teamNotes; }
    res.json(out);
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.post('/api/spec', requireAuth, async (req, res) => {
  const b = req.body || {}, id = specKey(b.id), data = b.data;
  if (!id || !data || typeof data !== 'object') return res.status(400).json({ ok: false, error: 'id and data required' });
  /* 28 Nov 2026 (Mariam): a DELIVERED order's sheet is a picture only — nobody can unlock, edit or comment on it,
     even from a page that was open before the change. Checked here so no old tab or other route can get round it. */
  try { if (await orderShipped(id)) return res.status(403).json({ ok: false, shipped: true, error: 'This order has been delivered — its spec sheet is read-only (picture only).' }); }
  catch (e) { console.error('shipped check', e.message); }
  const c = data.cust || {};
  let status = b.status;
  try {
    /* anyone can unlock + edit a finished sheet (Mariam 3 Oct) — the sheet keeps a change log (who unlocked, what changed).
       If the customer had APPROVED this drawing and the drawing changes, the approval is cancelled → "Needs re-signing". */
    const cur = await workerJson('/spec/' + id).catch(() => null), old = cur && cur.data;
    /* what the customer approved: template, sizes, photo + spec rows that already existed — fabric supplier / code are
       filled in later and a newly added row (e.g. Quantity on an older sheet) doesn't count as a change */
    const FREE = /^fabric\s+(supplier|catalogue\s+code)$/i;
    const specMap = (x, keys) => { const m = {}; (x.spec || []).forEach(r => { if (!FREE.test(r[0]) && (!keys || keys.has(r[0]))) m[r[0]] = String(r[1] ?? '').trim(); }); return Object.keys(m).sort().map(k => k + '=' + m[k]); };
    const oldKeys = old ? new Set((old.spec || []).map(r => r[0])) : null;
    const vKeys = old ? Object.keys(old.V || {}).sort() : [];   /* only sizes that existed — new default keys don't count */
    const vMap = x => vKeys.map(k => k + '=' + String((x.V || {})[k] ?? ''));
    const drawingOf = (x, keys) => JSON.stringify([x.model || '', vMap(x), specMap(x, keys), !!x.photo, !!x.mirror, x.outline || '', x.customDraw ? Object.keys(x.drawings || {}).sort().map(k => k + ':' + String(x.drawings[k] || '').length) : '',
      Object.keys(x.autoOver || {}).sort().map(k => k + '=' + String(x.autoOver[k]).trim())]);   /* shape / custom drawing changes count too — and (25 Nov) a drawing row typed over by hand */
    if (old && drawingOf(old, oldKeys) !== drawingOf(data, oldKeys)) {
      try {
        const m = String(id).match(/^(\d{6,})(?:-(\d+))?$/);
        if (m) {
          const o = (await cached('orders', FETCH.orders, false)).find(x => String(x.name || '').replace(/\D/g, '') === m[1]);
          if (o) {
            const line = m[2] ? parseInt(m[2], 10) - 1 : 0, key = o.id + ':' + line, st = (await drawDoc(false))[key];
            if (st && (st.approved || st.sent)) {
              const who = req.session.name || req.session.username;
              await drawUpdate(key, r => {
                if (r.approved) { r.resign = { t: uaeNow(), by: who, was: r.approved }; delete r.approved; }
                else r.changed = { t: uaeNow(), by: who };
                return r; });
              if (st.approved) tagOrder(o.id, '', 'drawok:' + line + '@').catch(() => {});
            }
          }
        }
      } catch (e) { console.error('resign check', e.message); }
    }
    if (old && old.locked && !data.locked) logEvent(req.session.username, 'spec_unlock', { id });
    /* sales team comments: never lost — a factory-only save (it never had them) or two people saving at once keeps every comment */
    if (old && Array.isArray(old.teamNotes) && old.teamNotes.length) {
      const seen = new Set((Array.isArray(data.teamNotes) ? data.teamNotes : []).map(n => n && (n.by + '|' + n.t)));
      const keep = old.teamNotes.filter(n => n && !seen.has(n.by + '|' + n.t));
      if (keep.length || factoryOnly(req)) data.teamNotes = (factoryOnly(req) ? [] : (data.teamNotes || [])).concat(factoryOnly(req) ? old.teamNotes : keep).sort((a, b) => (a.t || 0) - (b.t || 0));
    }
    if (factoryOnly(req) && !(old && old.teamNotes)) delete data.teamNotes;
    const out = await workerJson('/spec/' + id, { method: 'POST', body: JSON.stringify({ data,
      meta: { product: data.product || '', customer: c.name || '', orderNo: data.orderNo || '', by: req.session.username,
        status: ['complete', 'manual', 'check'].includes(status) ? status : '' } }) });
    // log at most one "spec_edit" per user+sheet per 10 min so autosave doesn't flood the audit log
    const k = req.session.username + '|' + id, now = Date.now();
    if (!specLogged[k] || now - specLogged[k] > 600000) { specLogged[k] = now; logEvent(req.session.username, 'spec_edit', { id, product: data.product || '' }); }
    res.json(out);
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
const specLogged = {};
const SHIPPED_CHECK = {};   /* order no → { t, v } — 2 min cache so autosave doesn't hit Shopify every time */
async function orderShipped(id) {
  const m = String(id).match(/^(\d{6,})(?:-\d+)?$/); if (!m) return false;   /* drafts / loose drawings: never locked */
  const c = SHIPPED_CHECK[m[1]]; if (c && Date.now() - c.t < 120000) return c.v;
  const list = await shopify(`orders.json?status=any&name=${encodeURIComponent('#' + m[1])}&limit=5&fields=id,name,fulfillment_status`, 1);
  const o = list.find(x => String(x.name || '').replace(/\D/g, '') === m[1]);
  const v = !!(o && o.fulfillment_status === 'fulfilled');
  SHIPPED_CHECK[m[1]] = { t: Date.now(), v }; return v;
}
// The sales form's saved state (field values per item) — proxied because the worker only allows nader.ae origins.
app.get('/api/formstate', requireAuth, async (req, res) => {
  const id = String(req.query.id || '').replace(/[^a-z0-9_]/gi, ''); if (!id) return res.status(400).json({ ok: false });
  try { const r = await fetch(WORKER_URL + '/state/' + id); res.status(r.status).type('json').send(await r.text()); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

/* ---------- fabric ordered / delivered per order line: dates + attachments (POs, invoices, photos) in Cloudflare KV ---------- */
let FABRIC = null, FABRIC_AT = 0;
async function fabricIndex(fresh) {
  if (!fresh && FABRIC && Date.now() - FABRIC_AT < 20000) return FABRIC;
  const d = await workerJson('/fabric'); if (d && d.ok) { FABRIC = d.index || {}; FABRIC_AT = Date.now(); }
  return FABRIC || {};
}
let fabricQ = Promise.resolve();   // one write at a time (read-modify-write of the shared index)
function fabricUpdate(key, fn) {
  const run = fabricQ.then(async () => {
    const idx = await fabricIndex(true);
    const rec = fn(JSON.parse(JSON.stringify(idx[key] || { ordered: '', delivered: '', files: { ordered: [], delivered: [] } })));
    const out = await workerJson('/fabric', { method: 'POST', body: JSON.stringify({ key, rec }) });
    if (!out || !out.ok) throw new Error('save failed');
    FABRIC[key] = out.rec; return out.rec;
  });
  fabricQ = run.catch(() => {}); return run;
}
const fabKey = (id, line) => String(parseInt(id, 10) || 0) + ':' + Math.max(0, parseInt(line, 10) || 0);
const fabKind = k => (k === 'delivered' ? 'delivered' : 'ordered');
app.post('/api/fabric', requireAuth, async (req, res) => {
  if (!hasRole(req, 'factory')) return res.status(403).json({ ok: false, error: 'factory only' });
  const b = req.body || {}, kind = fabKind(b.kind), date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : '';
  try {
    const rec = await fabricUpdate(fabKey(b.id, b.line), r => { r[kind] = date; return r; });
    logEvent(req.session.username, 'fabric_' + kind, { id: b.id, line: b.line, date, ip: clientIp(req) });
    res.json({ ok: true, rec });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.post('/api/fabric/upload', requireAuth, express.raw({ type: () => true, limit: '20mb' }), async (req, res) => {
  if (!hasRole(req, 'factory')) return res.status(403).json({ ok: false, error: 'factory only' });
  const q = req.query, kind = fabKind(q.kind), name = String(q.name || 'file').replace(/[\r\n"]/g, '').slice(0, 120);
  const buf = req.body; if (!buf || !buf.length) return res.status(400).json({ ok: false, error: 'empty file' });
  const fid = crypto.randomBytes(12).toString('hex');
  try {
    const up = await fetch(WORKER_URL + '/file/' + fid, { method: 'PUT', body: buf,
      headers: { 'X-Form-Secret': FORM_SECRET, 'Content-Type': req.headers['content-type'] || 'application/octet-stream', 'X-File-Name': name } });
    if (!up.ok) throw new Error('upload failed ' + up.status);
    const file = { id: fid, name, type: String(req.headers['content-type'] || ''), size: buf.length, by: req.session.name || req.session.username, at: uaeNow() };
    const rec = await fabricUpdate(fabKey(q.id, q.line), r => { r.files = r.files || {}; (r.files[kind] = r.files[kind] || []).push(file); return r; });
    logEvent(req.session.username, 'fabric_upload', { id: q.id, line: q.line, kind, name, ip: clientIp(req) });
    res.json({ ok: true, rec });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.post('/api/fabric/remove', requireAuth, async (req, res) => {
  if (!hasRole(req, 'factory')) return res.status(403).json({ ok: false, error: 'factory only' });
  const b = req.body || {}, kind = fabKind(b.kind), fid = String(b.fid || '').replace(/[^a-f0-9]/g, '');
  try {
    const rec = await fabricUpdate(fabKey(b.id, b.line), r => { r.files = r.files || {}; r.files[kind] = (r.files[kind] || []).filter(f => f.id !== fid); return r; });
    fetch(WORKER_URL + '/file/' + fid, { method: 'DELETE', headers: { 'X-Form-Secret': FORM_SECRET } }).catch(() => {});
    logEvent(req.session.username, 'fabric_remove', { id: b.id, line: b.line, kind, ip: clientIp(req) });
    res.json({ ok: true, rec });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
// download an attachment (any logged-in user — sales can see them too)
app.get('/api/file/:fid', requireAuth, async (req, res) => {
  const fid = String(req.params.fid || '').replace(/[^a-f0-9]/g, '');
  try {
    const r = await fetch(WORKER_URL + '/file/' + fid, { headers: { 'X-Form-Secret': FORM_SECRET } });
    if (!r.ok) return res.status(404).send('Not found');
    const name = decodeURIComponent(r.headers.get('x-file-name') || 'file');
    res.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.set('Content-Disposition', (req.query.inline === '1' && /^image\//.test(r.headers.get('content-type') || '') ? 'inline' : 'attachment') + '; filename="' + name.replace(/[^\w .()-]/g, '_') + '"; filename*=UTF-8\'\'' + encodeURIComponent(name));
    res.send(Buffer.from(await r.arrayBuffer()));
    logEvent(req.session.username, 'file_download', { fid, name, ip: clientIp(req) });
  } catch (e) { res.status(502).send('Download failed'); }
});

/* ---------- TEAM NOTES per order (customer calls etc.) — shared, editable by everyone, kept in Cloudflare KV ---------- */
/* ---------- TEAM TAGS: short bubble tags the sales / factory team add to an order (kept on the dashboard, not in Shopify) ---------- */
let TTAGS = null, TTAGS_AT = 0, ttagQ = Promise.resolve();
async function ttagsDoc(fresh) {
  if (!fresh && TTAGS && Date.now() - TTAGS_AT < 15000) return TTAGS;
  const d = await workerJson('/doc/ttags'); if (d && d.ok) { TTAGS = d.data || {}; TTAGS_AT = Date.now(); }
  return TTAGS || {};
}
app.post('/api/ttags', requireAuth, async (req, res) => {
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), text = String(b.text || '').trim().slice(0, 60);
  if (!id) return res.status(400).json({ ok: false, error: 'no order' });
  const run = ttagQ.then(async () => {
    const all = JSON.parse(JSON.stringify(await ttagsDoc(true))), list = all[id] = all[id] || [];
    if (b.tid) all[id] = list.filter(x => x.id !== b.tid);
    else { if (!text) throw new Error('empty tag'); list.push({ id: crypto.randomBytes(5).toString('hex'), text, by: req.session.name || req.session.username, t: uaeNow() }); }
    if (!all[id].length) delete all[id];
    const out = await docSet('ttags', all); if (!out || !out.ok) throw new Error('save failed');
    TTAGS = all; TTAGS_AT = Date.now(); return all[id] || [];
  });
  ttagQ = run.catch(() => {});
  try { const tags = await run; logEvent(req.session.username, b.tid ? 'team_tag_remove' : 'team_tag_add', { id, text }); res.json({ ok: true, tags }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
/* ---------- FACTORY TEAM: one shared list of names (was per-browser, so names one person added were invisible to others) ---------- */
app.get('/api/workers', requireAuth, async (req, res) => {
  try { const d = await workerJson('/doc/workers'); res.json({ ok: true, workers: (d && d.ok && d.data && d.data.list) || null }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.post('/api/workers', requireAuth, async (req, res) => {
  if (!hasRole(req, 'factory') && !hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'factory only' });
  const list = Array.isArray((req.body || {}).workers) ? req.body.workers.map(x => String(x || '').trim().slice(0, 40)).filter(Boolean) : null;
  if (!list) return res.status(400).json({ ok: false, error: 'workers list required' });
  const uniq = [...new Set(list)];
  try { const out = await docSet('workers', { list: uniq, by: req.session.username, t: uaeNow() }); if (!out || !out.ok) throw new Error('save failed');
    logEvent(req.session.username, 'workers_saved', { n: uniq.length }); res.json({ ok: true, workers: uniq }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
let NOTES = null, NOTES_AT = 0;
async function notesDoc(fresh) {
  if (!fresh && NOTES && Date.now() - NOTES_AT < 15000) return NOTES;
  const d = await workerJson('/doc/notes'); if (d && d.ok) { NOTES = d.data || {}; NOTES_AT = Date.now(); }
  return NOTES || {};
}
let notesQ = Promise.resolve();
app.post('/api/notes', requireAuth, async (req, res) => {
  const b = req.body || {}, id = String(b.id || '').replace(/\D/g, ''), text = String(b.text || '').trim().slice(0, 2000);
  if (!id) return res.status(400).json({ ok: false, error: 'no order' });
  const run = notesQ.then(async () => {
    const all = JSON.parse(JSON.stringify(await notesDoc(true)));
    const list = all[id] = all[id] || [];
    const who = req.session.name || req.session.username, now = uaeNow();
    if (b.nid) {
      const n = list.find(x => x.id === b.nid); if (!n) throw new Error('note not found');
      if (b.del) all[id] = list.filter(x => x.id !== b.nid);
      else { n.text = text; n.e = now; n.eb = who; }
    } else {
      if (!text) throw new Error('empty note');
      list.push({ id: crypto.randomBytes(6).toString('hex'), t: now, by: who, text });
    }
    if (!all[id].length) delete all[id];
    const out = await docSet('notes', all); if (!out || !out.ok) throw new Error('save failed');
    NOTES = all; NOTES_AT = Date.now();
    logEvent(req.session.username, b.del ? 'note_delete' : b.nid ? 'note_edit' : 'note_add', { id, ip: clientIp(req) });
    return all[id] || [];
  });
  notesQ = run.catch(() => {});
  try { res.json({ ok: true, notes: await run }); } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

/* ---------- ADMIN: sales per agent / month / product (owners only) ---------- */
async function docGet(name) { const d = await workerJson('/doc/' + name); return (d && d.ok && d.data) || null; }
async function docSet(name, data) { return workerJson('/doc/' + name, { method: 'POST', body: JSON.stringify({ data }) }); }
// Sales agent of an order: the sales form writes "Agent: Name" in the note; older orders only know which Shopify staff
// account created them (named once by the owners). Names are tidied (capitals) so the same person adds up across both.
const tidyName = n => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase());
function agentOf(o, map) {
  const m = String(o.note || '').match(/Agent:\s*([^\n·]+?)\s*(?:·|\n|$)/);
  if (m && m[1].trim() && !/^other$/i.test(m[1].trim())) return tidyName(m[1]);
  if (o.user_id && map[o.user_id]) return tidyName(map[o.user_id]);
  if (o.user_id) return 'Staff account …' + String(o.user_id).slice(-4);
  if (o.source_name === 'web') return 'Online order';
  if (m) return 'Other (sales form)';
  return 'Other';
}
app.get('/api/admin/sales', requireAuth, async (req, res) => {
  if (!hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'admin only' });
  try {
    const [raw, map] = await Promise.all([cached('adminSales', FETCH.adminSales, req.query.fresh === '1'), docGet('agents').catch(() => null)]);
    const agents = map || {}, accounts = {};
    const rows = raw.map(o => {
      const fin = String(o.financial_status || '').toLowerCase();
      const st = (o.cancelled_at || fin === 'refunded' || fin === 'voided') ? 'x' : (o.fulfillment_status === 'fulfilled' ? 's' : 'o');
      if (o.user_id) { const a = accounts[o.user_id] = accounts[o.user_id] || { n: 0, name: agents[o.user_id] || '' }; a.n++; }
      const refunded = Math.max(0, Math.round(((+o.total_price || 0) - (o.current_total_price != null ? +o.current_total_price : +o.total_price || 0)) * 100) / 100);
      return { id: o.id, n: o.name, d: String(o.created_at || '').slice(0, 10), t: +o.total_price || 0, st, fin, rf: refunded, cx: o.cancelled_at ? String(o.cancelled_at).slice(0, 10) : '', why: o.cancel_reason || '',
        a: agentOf(o, agents), u: o.user_id || null, city: (o.shipping_address && (o.shipping_address.city || o.shipping_address.province)) || '',
        it: (o.line_items || []).map(li => [li.title, li.quantity || 1, +li.price || 0]), p: promiseOf(o), open: st === 'o' };
    });
    res.json({ ok: true, rows, accounts, at: Date.now() });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
app.post('/api/admin/agents', requireAuth, async (req, res) => {
  if (!hasRole(req, 'admin')) return res.status(403).json({ ok: false, error: 'admin only' });
  const uid = String((req.body || {}).uid || '').replace(/\D/g, ''), name = String((req.body || {}).name || '').replace(/[<>]/g, '').trim().slice(0, 40);
  if (!uid) return res.status(400).json({ ok: false, error: 'no account' });
  try { const map = (await docGet('agents')) || {}; if (name) map[uid] = name; else delete map[uid]; await docSet('agents', map);
    logEvent(req.session.username, 'agent_name', { uid, name, ip: clientIp(req) }); res.json({ ok: true, map }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

// admin: which Shopify permissions the dashboard's token has (to confirm fulfilment / order editing are enabled)
app.get('/api/admin/shopify-scopes', requireAuth, async (req, res) => {
  if (!hasRole(req, 'admin')) return res.status(403).json({ ok: false });
  try { const r = await fetch(`https://${STORE}/admin/oauth/access_scopes.json`, { headers: { 'X-Shopify-Access-Token': TOKEN } });
    const d = await r.json(); res.json({ ok: true, scopes: (d.access_scopes || []).map(x => x.handle).sort() }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/api/health', (req, res) =>
  res.json({ ok: true, store: STORE, apiVersion: APIVER, configured: !!(STORE && TOKEN) }));

/* ---------- static ---------- */
app.use(express.static(path.join(__dirname), { index: 'index.html', extensions: ['html'] }));
/* ---- WhatsApp catalogue feed (Mariam 2 Nov 2026) ----------------------------------------------------------------------
   The Shopify→Meta catalogue has every size/colour/fabric as its own item (16,000+), too many for WhatsApp (WhatsApp Web
   will not even load it). This feed lists each ACTIVE product ONCE (~730): photo, "from" price, short description, website
   link and a clean category taken from the website collections. Meta reads it daily into the separate "Nader – WhatsApp"
   catalogue that the WhatsApp Business number uses. Public on purpose (Meta fetches it); only public website data. */
const WA_FEED = { at: 0, csv: '' };
const WA_CATS = [['u-shape-sofas', 'U-Shape Sofas'], ['corner-sofas', 'Corner Sofas'], ['day-beds', 'Daybeds'], ['bedside-tables', 'Bedside Tables'],
  ['beds', 'Beds'], ['dining-tables', 'Dining Tables'], ['dining-chairs', 'Dining Chairs'], ['bar-stools', 'Bar Stools'], ['armchairs', 'Armchairs'],
  ['benches', 'Benches'], ['all-sofas', 'Sofas']];
function waCategory(p) {
  if (/cloud nine/i.test(p.title)) return 'Modular Sofas';
  const hs = (p.collections && p.collections.nodes || []).map(c => c.handle);
  for (const [h, name] of WA_CATS) if (hs.includes(h)) return name;
  const t = (p.productType || '').toLowerCase();
  if (/dining table/.test(t)) return 'Dining Tables'; if (/arm ?chair/.test(t)) return 'Armchairs'; if (/bench/.test(t)) return 'Benches'; if (/sofa/.test(t)) return 'Sofas';
  return 'Furniture';
}
async function buildWaFeed() {
  const rows = []; let cur = null;
  const Q = `query($c:String){ products(first:100, after:$c, query:"status:active"){ pageInfo{ hasNextPage endCursor } nodes{ id title productType description onlineStoreUrl
    featuredImage{ url } images(first:5){ nodes{ url } } priceRangeV2{ minVariantPrice{ amount currencyCode } } collections(first:30){ nodes{ handle } } } } }`;
  do {
    const d = await shopifyGql(Q, { c: cur }); if (d.errors) throw new Error(d.errors[0].message);
    const pg = d.data.products;
    for (const p of pg.nodes) {
      const price = Number(p.priceRangeV2.minVariantPrice.amount);
      if (!p.onlineStoreUrl || !p.featuredImage || !(price > 0) || p.productType === 'Upgrade' || /^extra charge/i.test(p.title)) continue;
      const desc = (String(p.description || '').replace(/\s+/g, ' ').trim() || (p.title + '. Made to order by our team in your size, fabric and colour.')).slice(0, 4900);
      const extra = p.images.nodes.map(i => i.url).filter(u => u !== p.featuredImage.url).slice(0, 4).join(',');
      rows.push([p.id.split('/').pop(), p.title, desc, 'in stock', 'new', price.toFixed(2) + ' ' + (p.priceRangeV2.minVariantPrice.currencyCode || 'AED'),
        p.onlineStoreUrl, p.featuredImage.url, extra, 'Nader', waCategory(p), 'Furniture']);
    }
    cur = pg.pageInfo.hasNextPage ? pg.pageInfo.endCursor : null;
  } while (cur);
  const esc = v => { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const head = ['id', 'title', 'description', 'availability', 'condition', 'price', 'link', 'image_link', 'additional_image_link', 'brand', 'product_type', 'google_product_category'];
  return [head].concat(rows).map(r => r.map(esc).join(',')).join('\n') + '\n';
}
app.get('/feeds/whatsapp-catalog.csv', async (req, res) => {
  try {
    if (!WA_FEED.csv || Date.now() - WA_FEED.at > 6 * 3600e3) { WA_FEED.csv = await buildWaFeed(); WA_FEED.at = Date.now(); }
    res.set('Content-Type', 'text/csv; charset=utf-8'); res.set('Cache-Control', 'public, max-age=3600'); res.send(WA_FEED.csv);
  } catch (e) { res.status(500).type('text/plain').send('feed error: ' + e.message); }
});
app.get('/api/instagram-status', requireAuth, (req, res) => res.json({ ok: true, on: IG.on, configured: !!(IG.token && IG.user), posts: IG_PLAN.length, last: IG.last }));   /* (IG is set up further down — read at request time) */
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

/* ---------- INSTAGRAM AUTO-POSTING (Mariam 20 Oct 2026: "without me having my laptop open") ----------
   instagram-plan.json = the approved posts (day, date, 20:00 UAE, caption, public media URLs on the Nader Shopify CDN).
   Every 5 minutes: a post whose time has come (and is at most 2 days late) is published to @nader.uae, then added to the story
   (the Reel itself, or the post's own first photo). Nothing is ever posted twice: before posting, the account's recent posts are
   checked for the same caption, and the account's live stories for one made after that post. Off unless IG_AUTOPOST=on.
   The token is an encrypted app setting (META_ACCESS_TOKEN) — never in this public repo. */
const IG = { token: process.env.META_ACCESS_TOKEN || '', user: process.env.META_IG_USER_ID || '', on: process.env.IG_AUTOPOST === 'on', busy: false, last: [] };
const IG_PLAN = (() => { try { return JSON.parse(require('fs').readFileSync(path.join(__dirname, 'instagram-plan.json'), 'utf8')); } catch (e) { return []; } })();
async function igApi(p, method, q) {
  const body = new URLSearchParams(Object.assign({}, q || {}, { access_token: IG.token }));
  const r = await fetch('https://graph.facebook.com/v21.0/' + p + (method === 'POST' ? '' : '?' + body), method === 'POST' ? { method: 'POST', body } : {});
  const j = await r.json().catch(() => ({})); if (!r.ok || j.error) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status)); return j;
}
async function igWait(id, mins) { for (let i = 0; i < (mins || 15) * 6; i++) { const s = (await igApi(id, 'GET', { fields: 'status_code' })).status_code;
  if (s === 'FINISHED') return; if (s === 'ERROR' || s === 'EXPIRED') throw new Error('Instagram could not process it'); await new Promise(r => setTimeout(r, 10000)); } throw new Error('still processing'); }
async function igPublish(c) { await igWait(c); return (await igApi(IG.user + '/media_publish', 'POST', { creation_id: c })).id; }
const igNote = m => { IG.last.unshift(new Date().toISOString() + ' ' + m); IG.last = IG.last.slice(0, 30); console.log('[instagram] ' + m); };
async function igTick() {
  if (!IG.on || !IG.token || !IG.user || IG.busy || !IG_PLAN.length) return; IG.busy = true;
  try {
    const now = new Date(Date.now() + 4 * 3600e3), today = now.toISOString().slice(0, 10), hm = now.toISOString().slice(11, 16);
    const due = IG_PLAN.filter(p => (p.date < today || (p.date === today && p.time <= hm)) && (Date.parse(today) - Date.parse(p.date)) / 864e5 <= 2);
    if (!due.length) return;
    const recent = (await igApi(IG.user + '/media', 'GET', { fields: 'id,caption,timestamp', limit: 30 })).data || [];
    const stories = (await igApi(IG.user + '/stories', 'GET', { fields: 'id,timestamp' }).catch(() => ({ data: [] }))).data || [];
    for (const p of due) {
      /* 29 Oct 2026 (Mariam): never post a caption with more than 5 hashtags — too many can get the account blocked */
      const tags = (String(p.caption || '').match(/#[^\s#]+/g) || []).length;
      if (tags > 5) { igNote('SKIPPED day ' + p.day + ' ' + p.title + ': ' + tags + ' hashtags (max 5)'); continue; }
      const key = String(p.caption || '').trim().slice(0, 80);
      let feed = recent.find(m => String(m.caption || '').trim().slice(0, 80) === key);
      if (!feed) {
        let c;
        if (p.kind === 'Reel') c = (await igApi(IG.user + '/media', 'POST', { media_type: 'REELS', video_url: p.video, cover_url: p.cover || '', caption: p.caption, share_to_feed: 'true' })).id;
        else if (p.kind === 'Carousel') { const kids = []; for (const u of p.images) { const k = (await igApi(IG.user + '/media', 'POST', { image_url: u, is_carousel_item: 'true' })).id; await igWait(k, 5); kids.push(k); }
          c = (await igApi(IG.user + '/media', 'POST', { media_type: 'CAROUSEL', children: kids.join(','), caption: p.caption })).id; }
        else c = (await igApi(IG.user + '/media', 'POST', { image_url: p.images[0], caption: p.caption })).id;
        const id = await igPublish(c); feed = { id, timestamp: new Date().toISOString() }; igNote('posted day ' + p.day + ' ' + p.title + ' (' + id + ')');
      }
      const st = p.story || {};
      /* only while the post is fresh: stories vanish after 24 h, so an older post's missing story is not a reason to post it again */
      if ((st.video || st.image) && Date.now() - Date.parse(feed.timestamp) < 20 * 3600e3 && !stories.some(s => Date.parse(s.timestamp) >= Date.parse(feed.timestamp) - 60e3)) {
        const c = (await igApi(IG.user + '/media', 'POST', Object.assign({ media_type: 'STORIES' }, st.video ? { video_url: st.video } : { image_url: st.image }))).id;
        const sid = await igPublish(c); stories.push({ id: sid, timestamp: new Date().toISOString() }); igNote('story day ' + p.day + ' (' + sid + ')');
      }
    }
  } catch (e) { igNote('ERROR ' + e.message); } finally { IG.busy = false; }
}
setInterval(igTick, 5 * 60e3); setTimeout(igTick, 30e3);

app.listen(PORT, () => console.log(`Nader dashboard on :${PORT} (store ${STORE || 'unset'})`));
