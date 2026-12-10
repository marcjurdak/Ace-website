// ACE — hands a website order to Wakilni so a driver is sent without anyone phoning them.
// Called by the database right after an order is saved, and by the admin through the
// database when Marc sends one by hand. All secrets come from Vercel environment
// variables; none of this runs in the browser.
//
// Deliberate rules:
//  * Counter sales are never sent. The customer already walked out with the bag.
//  * Nothing is sent unless WAKILNI_ENABLED is "true", so adding the key alone
//    cannot put a driver on the road before Marc says go.
//  * The base URL defaults to Wakilni's TEST host. Going live is a conscious change.
const crypto = require("crypto");

const env = (k) => (process.env[k] || "").trim();
// Environment variable names are case-sensitive, which is a trap when someone types
// them into a dashboard by hand. For our own WAKILNI_* names, accept any casing and
// report which spelling was actually found, so it stays visible rather than magic.
function envAnyCase(name) {
  const exact = env(name);
  if (exact) return exact;
  const hit = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
  return hit ? String(process.env[hit] || "").trim() : "";
}
function nameUsed(name) {
  if (env(name)) return name;
  return Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase() && String(process.env[k] || "").trim()) || null;
}
const wk = {
  key: () => envAnyCase("WAKILNI_KEY"),
  secret: () => envAnyCase("WAKILNI_SECRET"),
  enabled: () => envAnyCase("WAKILNI_ENABLED") === "true",
};
const BASE = (envAnyCase("WAKILNI_BASE") || "https://api-dev.wakilni.com").replace(/\/+$/, "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Their own codes, from the integration docs.
const CURRENCY_USD = 1;
const COLLECT_ON_DELIVERY = 52;
const COLLECT_ALREADY_PAID = 54;
const PACKAGE_SMALL_BOX = 59;

function log(level, msg, extra) {
  // order numbers and error text only — never a customer's name, phone or address
  console[level](`[wakilni] ${msg}` + (extra ? " " + JSON.stringify(extra) : ""));
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}
function sbHeaders(extra) {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const h = { apikey: key, "Content-Type": "application/json", ...extra };
  if (key.startsWith("eyJ")) h.Authorization = `Bearer ${key}`;
  return h;
}
async function sb(path, opts = {}) {
  const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/${path}`, { ...opts, headers: sbHeaders(opts.headers) });
  const text = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// ---- Wakilni ---------------------------------------------------------------

// Their docs show the token call as GET with the key and secret in a body, which is
// not a thing a GET can do: fetch refuses to attach one, and they answer a POST with
// "405: supported methods GET, HEAD". So the credentials travel another way on a GET.
// The URL is never logged, because the query string version carries the secret.
async function token(base) {
  const host = (base || BASE).replace(/\/+$/, "");
  const path = `${host}/api/v2/third_party/auth_token`;
  const key = wk.key(), secret = wk.secret();
  const ways = [
    { how: "query", url: `${path}?key=${encodeURIComponent(key)}&secret=${encodeURIComponent(secret)}`, headers: {} },
    { how: "headers", url: path, headers: { key, secret } },
    { how: "basic", url: path, headers: { Authorization: "Basic " + Buffer.from(`${key}:${secret}`).toString("base64") } },
  ];
  const tried = [];
  for (const w of ways) {
    try {
      const r = await fetch(w.url, { method: "GET", headers: { Accept: "application/json", ...w.headers } });
      const text = await r.text();
      let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* their replies are not always JSON */ }
      if (r.ok && j && j.token) return { token: j.token, how: w.how, host };
      tried.push({ how: w.how, status: r.status, said: String(text).replace(/\s+/g, " ").slice(0, 200) });
    } catch (e) {
      tried.push({ how: w.how, error: String(e.message || e).slice(0, 160) });
    }
  }
  const err = new Error("Wakilni would not issue a token from " + host);
  err.tried = tried; err.host = host;
  throw err;
}

// The token is only valid on the host that issued it, and the token call can succeed
// on a host that is not BASE. Carrying the host alongside the token keeps a live key
// from being used against the test host, and the other way round.
async function call(tok, path, opts = {}) {
  const host = (tok && tok.host) || BASE;
  const bearer = (tok && tok.token) || tok;
  const r = await fetch(`${host}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json", ...(opts.headers || {}) },
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* their errors are not always JSON */ }
  if (!r.ok) throw new Error(`Wakilni ${path} ${r.status}: ${String(text).slice(0, 300)}`);
  return json;
}

// Their area names are a fixed list; ours are whatever the customer typed. Match on
// the closest name we can and fall back to the raw city, which they accept as text.
async function areaName(tok, city) {
  const want = String(city || "").trim();
  if (!want) return "";
  try {
    const list = await call(tok, "/api/v2/areas", { method: "GET" });
    const rows = Array.isArray(list) ? list : (list && (list.data || list.areas)) || [];
    const names = rows.map((a) => (typeof a === "string" ? a : a && (a.name || a.area || a.title))).filter(Boolean);
    const lower = want.toLowerCase();
    const exact = names.find((n) => String(n).toLowerCase() === lower);
    if (exact) return exact;
    const near = names.find((n) => String(n).toLowerCase().includes(lower) || lower.includes(String(n).toLowerCase()));
    if (near) return near;
  } catch (e) {
    log("warn", "could not read areas, sending the city as written", { error: String(e.message || e).slice(0, 120) });
  }
  return want;
}

// A map link often carries the exact point the customer dropped. Pull it out if so.
function coordsFrom(mapLink) {
  const m = String(mapLink || "").match(/(-?\d{1,2}\.\d{3,})[,/\s]+(-?\d{1,3}\.\d{3,})/);
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}

// receiver_location_id is the one field Wakilni marks required, and it is a NUMBER:
// our reference for this recipient's address, not one of theirs. Order numbers are
// not always digits, so fold whatever we have into a stable positive integer — the
// same order always yields the same id, which is the point of sending one at all.
function refNumber(value) {
  const s = String(value || "");
  const digits = s.replace(/\D/g, "");
  if (digits && digits.length <= 15) return Number(digits);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 2147483647;
  return h || 1;
}

function packagesFor(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  return items.map((i) => ({
    quantity: Number(i.qty) || 1,
    type_id: PACKAGE_SMALL_BOX,
    name: [i.name, i.color, i.size].filter(Boolean).join(" · ").slice(0, 120),
    sku: String(i.sku || "").slice(0, 60),
  }));
}

async function dispatchOrder(order) {
  const tok = await token();   // carries both the token and the host that issued it
  const area = await areaName(tok, order.city);
  const pt = coordsFrom(order.map_link);

  const bulk = await call(tok, "/api/v2/clients/start_bulk", {
    method: "POST",
    body: JSON.stringify({
      // Their docs call this "customer's location id reference from your app" and do
      // not mark it required, but their server refuses the bulk without it:
      //   422 {"errors":{"location_id":["The location id field is required."]}}
      // So it is OUR number for the place a driver collects from, and it must always
      // be sent. ACE collects from one place, so 1 unless Marc sets another.
      location_id: Number(envAnyCase("WAKILNI_PICKUP_LOCATION_ID")) || 1,
      longitude: Number(envAnyCase("WAKILNI_PICKUP_LNG")) || undefined,
      latitude: Number(envAnyCase("WAKILNI_PICKUP_LAT")) || undefined,
      floor: Number(envAnyCase("WAKILNI_PICKUP_FLOOR")) || 0,
      area: envAnyCase("WAKILNI_PICKUP_AREA") || "Dbayeh",
    }),
  });
  const bulkId = bulk && (bulk.bulk_id || bulk.id || (bulk.data && (bulk.data.bulk_id || bulk.data.id)));
  if (!bulkId) throw new Error("Wakilni did not return a bulk id: " + JSON.stringify(bulk).slice(0, 200));

  const unpaid = String(order.payment_status || "unpaid") !== "paid";
  const delivery = await call(tok, `/api/v2/clients/add_delivery/${bulkId}`, {
    method: "POST",
    body: JSON.stringify({
      get_order_details: true,
      // Their docs say number; their server says "The waybill must be a string."
      waybill: String(order.order_number || "").slice(0, 100),
      // their only required field, and it is OUR reference for the address, not theirs
      receiver_location_id: refNumber(order.order_number),
      receiver_id: refNumber(order.phone || order.email || order.order_number),
      receiver_first_name: order.first_name || "",
      receiver_last_name: order.last_name || "",
      receiver_phone_number: order.phone || "",
      receiver_email: order.email || "",
      receiver_area: area,
      receiver_building: [order.address1, order.address2].filter(Boolean).join(", ").slice(0, 200),
      receiver_floor: 0,
      receiver_directions: [order.notes, order.map_link].filter(Boolean).join(" — ").slice(0, 400),
      receiver_longitude: pt ? pt.lng : undefined,
      receiver_latitude: pt ? pt.lat : undefined,
      currency: CURRENCY_USD,
      cash_collection_type_id: unpaid ? COLLECT_ON_DELIVERY : COLLECT_ALREADY_PAID,
      collection_amount: unpaid ? Number(order.total || 0) : 0,
      note: `ACE order #${order.order_number}`,
      packages: packagesFor(order),
    }),
  });

  await call(tok, `/api/v2/clients/end_bulk/${bulkId}`, { method: "POST", body: "{}" });

  const d = (delivery && (delivery.data || delivery)) || {};
  return {
    bulk_id: String(bulkId),
    tracking_id: String(d.tracking_id || d.trackingId || d.tracking || ""),
    // their field is delivery_id; the old code never looked for it and so always
    // recorded an empty order id, which is what you need to cancel or chase one
    wakilni_order_id: String(d.delivery_id || d.order_id || d.id || ""),
    tracking_url: String(d.tracking_url || ""),
  };
}

// Is this call carrying the session of someone on the admins list? Same check the
// order emails use, so there is one answer to "who is an admin" on the whole site.
async function adminEmail(req) {
  const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  try {
    const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`, {
      headers: { apikey: env("SUPABASE_SERVICE_ROLE_KEY"), Authorization: `Bearer ${m[1]}` },
    });
    if (!r.ok) return null;
    const user = await r.json().catch(() => null);
    const email = user && user.email;
    if (!email) return null;
    const want = String(email).trim().toLowerCase();
    const rows = await sb("admins?select=email");
    return (rows || []).some((x) => String(x.email || "").trim().toLowerCase() === want) ? email : null;
  } catch {
    return null;
  }
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return await new Promise((resolve) => {
    let raw = ""; req.on("data", (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

module.exports = async function handler(req, res) {
  const send = (code, obj) => {
    res.statusCode = code; res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store"); res.end(JSON.stringify(obj));
  };
  if (req.method !== "POST") return send(405, { error: "Method not allowed" });

  const missing = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "ORDER_WEBHOOK_SECRET"].filter((k) => !env(k));
  if (missing.length) return send(500, { error: "Server not configured: missing " + missing.join(", ") });

  const body = await readBody(req);

  // Dispatching a driver is the database's job, and it proves itself with the shared
  // secret. Checking the key is nobody's job but Marc's, so a signed-in admin may do
  // that one and only that one — it touches no order and sends no driver.
  const fromDatabase = safeEqual(req.headers["x-ace-webhook-secret"], env("ORDER_WEBHOOK_SECRET"));
  if (!fromDatabase) {
    const who = (body.action === "ping" || body.action === "test_delivery") ? await adminEmail(req) : null;
    if (!who) {
      log("warn", "rejected a call that proved nothing");
      return send(401, { error: "Unauthorized" });
    }
    log("info", "an admin asked whether the courier key works");
  }

  // A check that the key works, touching no order and dispatching nobody.
  if (body.action === "ping") {
    const have = { key: !!wk.key(), secret: !!wk.secret() };
    // Names only, never values: enough to spot a typo or the wrong environment.
    const seen = Object.keys(process.env).filter((k) => /wakilni/i.test(k)).sort();
    const where = { vercel_env: env("VERCEL_ENV") || "(none)", deployed: env("VERCEL_GIT_COMMIT_SHA").slice(0, 7) || "(none)" };
    if (!have.key || !have.secret) {
      return send(200, { ok: false, base: BASE, have, names_the_site_can_see: seen, where,
        reason: seen.length
          ? "Variables with a Wakilni-ish name exist but not under the exact names WAKILNI_KEY and WAKILNI_SECRET."
          : "This deployment has no Wakilni variables at all: either they were saved after this deployment was built, or they are not set for Production." });
    }
    // Asking for a token creates nothing and dispatches nobody, so it is safe to ask
    // each host in turn and find out which one this key belongs to.
    const hosts = [BASE, "https://api-dev.wakilni.com", "https://api.wakilni.com"]
      .filter((h, i, a) => a.indexOf(h) === i);
    // Every host is asked, not just the first that works. A key that only opens the
    // test system looks identical to a live one until you ask the live host too, and
    // that difference is the whole of "will a real driver actually come".
    const report = [], accepted = [];
    for (const h of hosts) {
      try {
        const t = await token(h);
        accepted.push({ host: h, method: t.how });
      } catch (e) {
        report.push({ host: h, attempts: e.tried || [{ error: String(e.message || e).slice(0, 160) }] });
      }
    }
    if (accepted.length) {
      const live = accepted.find((a) => /\/\/api\.wakilni\.com/.test(a.host));
      return send(200, { ok: true, host: (live || accepted[0]).host, method: (live || accepted[0]).method,
        have, where, auto_send: wk.enabled(), sending_to: BASE,
        accepted_on: accepted.map((a) => a.host), works_live: !!live,
        using_names: { key: nameUsed("WAKILNI_KEY"), secret: nameUsed("WAKILNI_SECRET") },
        also_tried: report, note: "Wakilni accepted the key on the hosts listed in accepted_on." });
    }
    return send(200, { ok: false, have, where, default_host: BASE,
      using_names: { key: nameUsed("WAKILNI_KEY"), secret: nameUsed("WAKILNI_SECRET") },
      hosts_tried: report,
      reason: "Both values are present, but no Wakilni host accepted them." });
  }

  // A rehearsal: a made-up order goes through exactly the real path, so what Wakilni
  // accepts or refuses is the truth about real orders. It writes nothing to the shop,
  // so no stock moves and the day's takings are untouched. It is refused outright on
  // the production host, because there a rehearsal is a real driver sent to a real
  // street for an order nobody placed.
  if (body.action === "test_delivery") {
    if (/\/\/(api|jordan-api)\.wakilni\.com/.test(BASE))
      return send(400, { ok: false, error: "This is Wakilni's live system. A test here would send a real driver, so it is not allowed. Test on api-dev.wakilni.com." });
    if (!wk.enabled()) return send(200, { ok: false, skipped: "WAKILNI_ENABLED is not true" });
    const sample = {
      order_number: "TEST-" + Date.now().toString().slice(-6),
      channel: "web", payment_status: "unpaid", total: 73,
      first_name: "TEST", last_name: "DO NOT DELIVER",
      phone: "+9611000000", email: "test@aceforathletes.com",
      city: body.city || "Dbayeh", address1: "Test order from the ACE website",
      address2: "Please ignore", map_link: "https://maps.google.com/?q=33.94012,35.60231",
      notes: "Automated test — not a real order",
      items: [{ name: "Baseline Tee", color: "Black", size: "M", qty: 1, sku: "TEST-SKU" }],
    };
    try {
      const out = await dispatchOrder(sample);
      log("info", "rehearsal accepted by Wakilni", { ref: out.tracking_id || out.bulk_id, host: BASE });
      return send(200, { ok: true, host: BASE, sent_as: sample.order_number, ...out });
    } catch (e) {
      return send(200, { ok: false, host: BASE, error: String(e.message || e).slice(0, 500) });
    }
  }

  const id = String(body.order_id || "");
  if (!UUID.test(id)) return send(400, { error: "Invalid order id" });

  try {
    const rows = await sb(`orders?select=id,order_number,channel,status,payment_status,total,first_name,last_name,phone,email,address1,address2,city,map_link,notes,items,courier_status&id=eq.${id}`);
    const order = rows && rows[0];
    if (!order) return send(404, { error: "Order not found" });

    if (order.channel === "store") {
      log("info", "counter sale, nothing to deliver", { order: order.order_number });
      return send(200, { ok: true, skipped: "counter sale" });
    }
    if (order.courier_status === "sent") {
      return send(200, { ok: true, skipped: "already sent", order: order.order_number });
    }
    if (!wk.key() || !wk.secret()) {
      return send(200, { ok: false, skipped: "no credentials yet" });
    }
    if (!wk.enabled()) {
      log("info", "switched off, not sending", { order: order.order_number });
      return send(200, { ok: false, skipped: "WAKILNI_ENABLED is not true" });
    }

    const out = await dispatchOrder(order);
    await sb(`orders?id=eq.${id}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        courier_status: "sent", courier_sent_at: new Date().toISOString(),
        courier_ref: out.tracking_id || out.wakilni_order_id || out.bulk_id,
        courier_error: null, courier_payload: out,
      }),
    });
    log("info", "sent to Wakilni", { order: order.order_number, ref: out.tracking_id || out.bulk_id, live: BASE });
    return send(200, { ok: true, ...out });
  } catch (e) {
    const msg = String(e.message || e).slice(0, 400);
    log("error", "dispatch failed", { error: msg });
    try {
      await sb(`orders?id=eq.${id}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ courier_status: "failed", courier_error: msg }),
      });
    } catch { /* the order itself is safe either way */ }
    // 200 so the database's webhook is not retried into a loop; the order carries the error
    return send(200, { ok: false, error: msg });
  }
};
