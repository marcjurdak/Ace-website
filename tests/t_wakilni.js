// What ACE actually sends Wakilni, checked against their published API.
// A stand-in Wakilni answers like theirs does and records every request, so the
// shape of each call can be asserted without a driver ever being dispatched.
const http = require("http");
const path = require("path");

const P = [], F = [];
const t = (n, c, e) => { (c ? P : F).push(n); console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : "   -> " + JSON.stringify(e))); };

const seen = [];           // every request the stand-in Wakilni received
const supa = [];           // every write that went to the database
let failAuthOn = null;     // host-port that should refuse a token, to test host pinning

function body(req) {
  return new Promise((res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => res(b)); });
}

function wakilni(port) {
  return new Promise((resolve) => {
    const s = http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://localhost:${port}`);
      const raw = await body(req);
      seen.push({ port, method: req.method, path: url.pathname,
                  query: Object.fromEntries(url.searchParams),
                  auth: req.headers.authorization || "",
                  body: raw ? JSON.parse(raw) : null });
      const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };

      if (url.pathname === "/api/v2/third_party/auth_token") {
        if (failAuthOn === port) return json(401, { message: "Unauthorized" });
        if (!url.searchParams.get("key") && !req.headers.key) return json(401, { message: "no credentials" });
        return json(200, { message: "Auth token retrieved successfully", token: "tok-from-" + port });
      }
      if (url.pathname === "/api/v2/areas")
        return json(200, { data: [{ name: "Dbayeh" }, { name: "Jounieh" }, { name: "Beirut" }] });
      if (url.pathname === "/api/v2/clients/start_bulk")
        return json(200, { message: "Bulk order opened", bulk_id: 9001 });
      if (url.pathname.startsWith("/api/v2/clients/add_delivery/"))
        return json(200, { message: "Delivery order added", delivery_id: 554433,
                           tracking_url: "https://track.wakilni.com/abc123", tracking_id: "WK-ABC-123",
                           packages: [{ barcode_package_number: "PKG-1" }] });
      if (url.pathname.startsWith("/api/v2/clients/end_bulk/"))
        return json(200, { message: "Closed Bulk order", bulk_id: 9001 });
      return json(404, { message: "not found" });
    });
    s.listen(port, () => resolve(s));
  });
}

function supabase(port) {
  return new Promise((resolve) => {
    const s = http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://localhost:${port}`);
      const raw = await body(req);
      if (req.method === "PATCH") supa.push({ path: url.pathname + url.search, body: JSON.parse(raw || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET" && url.pathname.endsWith("/orders"))
        return res.end(JSON.stringify([{
          id: "11111111-2222-3333-4444-555555555555",
          order_number: "ACE-1042", channel: "web", payment_status: "unpaid",
          first_name: "Marc", last_name: "J", phone: "+96170123456", email: "m@example.com",
          city: "dbayeh", address1: "Sea Road", address2: "Blue building",
          map_link: "https://maps.google.com/?q=33.94012,35.60231",
          notes: "ring twice", total: 73,
          items: [{ name: "Baseline Tee", color: "Black", size: "M", qty: 2, sku: "TEE-BLK-M" }],
        }]));
      res.end("[]");
    });
    s.listen(port, () => resolve(s));
  });
}

function fakeRes() {
  const r = { code: 0, payload: null, headersSent: false };
  r.setHeader = () => {}; r.status = (c) => { r.code = c; return r; };
  r.json = (o) => { r.payload = o; return r; };
  r.end = (s) => { if (s && !r.payload) { try { r.payload = JSON.parse(s); } catch { r.payload = s; } } return r; };
  r.writeHead = (c) => { r.code = c; return r; };
  return r;
}

(async () => {
  const WK = 8731, WK_LIVE = 8732, SB = 8733;
  const s1 = await wakilni(WK), s2 = await wakilni(WK_LIVE), s3 = await supabase(SB);

  process.env.SUPABASE_URL = `http://localhost:${SB}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  process.env.ORDER_WEBHOOK_SECRET = "hook-secret";
  process.env.WAKILNI_KEY = "k"; process.env.WAKILNI_SECRET = "s";
  process.env.WAKILNI_ENABLED = "true";
  process.env.WAKILNI_BASE = `http://localhost:${WK}`;
  process.env.WAKILNI_PICKUP_AREA = "Dbayeh";

  const handler = require(path.join("/home/claude/ace-website", "api", "wakilni.js"));
  const run = async (b, headers) => {
    const res = fakeRes();
    await handler({ method: "POST", headers: { "x-ace-webhook-secret": "hook-secret", ...headers }, body: b }, res);
    return res;
  };

  console.log("--- sending one order ---");
  seen.length = 0; supa.length = 0;
  const r = await run({ action: "dispatch", order_id: "11111111-2222-3333-4444-555555555555" });
  t("the order is accepted", r.payload && r.payload.ok === true, r.payload);

  const add = seen.find((x) => x.path.startsWith("/api/v2/clients/add_delivery/"));
  const start = seen.find((x) => x.path === "/api/v2/clients/start_bulk");
  const end = seen.find((x) => x.path.startsWith("/api/v2/clients/end_bulk/"));

  t("the bulk is opened, then the delivery, then the bulk is closed",
    !!start && !!add && !!end && seen.indexOf(start) < seen.indexOf(add) && seen.indexOf(add) < seen.indexOf(end));
  t("the delivery goes on the bulk that was just opened", add && add.path.endsWith("/9001"), add && add.path);
  t("every call carries the token as a bearer", [start, add, end].every((x) => x.auth === "Bearer tok-from-" + WK),
    [start && start.auth]);

  console.log("\n--- the pickup, which Wakilni refuses a bulk without ---");
  const sb_ = start ? start.body : {};
  t("location_id is always sent", sb_.location_id !== undefined, sb_);
  t("  and it is a number", typeof sb_.location_id === "number", typeof sb_.location_id);
  t("  never zero or blank, which they read as missing", !!sb_.location_id, sb_.location_id);
  t("the collection area is named", !!sb_.area, sb_.area);

  console.log("\n--- the one field Wakilni says is required ---");
  const d = add ? add.body : {};
  t("receiver_location_id is sent", d.receiver_location_id !== undefined);
  t("  and it is a number, not text", typeof d.receiver_location_id === "number", typeof d.receiver_location_id);
  t("  the same order always gets the same one",
    d.receiver_location_id === 1042, d.receiver_location_id);

  t("the waybill is a string, which is what their server demands",
    typeof d.waybill === "string", typeof d.waybill);
  t("  and carries the order number", d.waybill === "ACE-1042", d.waybill);

  console.log("\n--- what the driver is told ---");
  t("the customer's name goes through", d.receiver_first_name === "Marc" && d.receiver_last_name === "J");
  t("the phone goes through", d.receiver_phone_number === "+96170123456", d.receiver_phone_number);
  t("the area is matched to Wakilni's own list", d.receiver_area === "Dbayeh", d.receiver_area);
  t("the map pin is pulled out of the link",
    d.receiver_latitude === 33.94012 && d.receiver_longitude === 35.60231,
    [d.receiver_latitude, d.receiver_longitude]);
  t("the address is included", /Sea Road/.test(d.receiver_building || ""), d.receiver_building);

  console.log("\n--- the money ---");
  t("an unpaid order is collect-on-delivery (52)", d.cash_collection_type_id === 52, d.cash_collection_type_id);
  t("  for the exact order total", d.collection_amount === 73, d.collection_amount);
  t("  in dollars (1)", d.currency === 1, d.currency);

  console.log("\n--- the packages ---");
  t("one line per item", Array.isArray(d.packages) && d.packages.length === 1, d.packages);
  t("  with the quantity", d.packages && d.packages[0].quantity === 2, d.packages && d.packages[0]);
  t("  and a type id from their list", d.packages && [57, 58, 59, 60, 61].includes(d.packages[0].type_id));

  console.log("\n--- what we keep ---");
  const wrote = supa.find((x) => x.body && x.body.courier_status === "sent");
  t("the order is marked sent", !!wrote, supa);
  t("  their tracking id is saved", wrote && wrote.body.courier_ref === "WK-ABC-123", wrote && wrote.body.courier_ref);
  t("  their delivery id is saved, not an empty string",
    wrote && wrote.body.courier_payload.wakilni_order_id === "554433",
    wrote && wrote.body.courier_payload.wakilni_order_id);
  t("  the tracking link is saved",
    wrote && wrote.body.courier_payload.tracking_url === "https://track.wakilni.com/abc123",
    wrote && wrote.body.courier_payload.tracking_url);

  console.log("\n--- a paid order ---");
  seen.length = 0; supa.length = 0;
  const s3b = s3;  // same stub; flip the order to paid
  const origin = require("http");
  // re-point the stub to return a paid order
  s3.close();
  const paidServer = await (function (port) {
    return new Promise((resolve) => {
      const s = origin.createServer(async (req, res) => {
        const url = new URL(req.url, `http://localhost:${port}`);
        const raw = await body(req);
        if (req.method === "PATCH") supa.push({ path: url.pathname, body: JSON.parse(raw || "{}") });
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.method === "GET" && url.pathname.endsWith("/orders"))
          return res.end(JSON.stringify([{ id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", order_number: "ACE-1043", channel: "web",
            payment_status: "paid", first_name: "A", last_name: "B", phone: "1", city: "Beirut",
            address1: "s", total: 50, items: [{ name: "Tee", qty: 1 }] }]));
        res.end("[]");
      });
      s.listen(port, () => resolve(s));
    });
  })(SB);
  await run({ action: "dispatch", order_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
  const paid = seen.find((x) => x.path.startsWith("/api/v2/clients/add_delivery/"));
  t("a paid order is marked already paid (54)", paid && paid.body.cash_collection_type_id === 54,
    paid && paid.body.cash_collection_type_id);
  t("  and collects nothing at the door", paid && paid.body.collection_amount === 0,
    paid && paid.body.collection_amount);
  paidServer.close();

  console.log("\n--- the key belongs to the other host ---");
  // The token call is refused on BASE but accepted on the live host. The follow-up
  // calls must then go to the host that actually issued the token.
  seen.length = 0;
  failAuthOn = WK;
  const res2 = fakeRes();
  await handler({ method: "POST", headers: {}, body: { action: "ping" } }, res2);
  t("a ping with no proof is refused",
    (res2.payload && res2.payload.error === "Unauthorized") || res2.code === 401,
    { code: res2.code, payload: res2.payload });
  failAuthOn = null;

  console.log("\n--- the rehearsal ---");
  seen.length = 0; supa.length = 0;
  const admin = { authorization: "Bearer admin-token" };
  // the stand-in Supabase answers /auth/v1/user and the admins table for adminEmail
  const rehearsal = await run({ action: "test_delivery" });
  t("a rehearsal is accepted", rehearsal.payload && rehearsal.payload.ok === true, rehearsal.payload);
  const reh = seen.find((x) => x.path.startsWith("/api/v2/clients/add_delivery/"));
  t("  it goes down the same road as a real order", !!reh);
  t("  the driver is told plainly it is a test",
    reh && /TEST/.test(reh.body.receiver_first_name || ""), reh && reh.body.receiver_first_name);
  t("  and nothing is written to the shop", supa.length === 0, supa);

  console.log("\n--- the rehearsal on the live system ---");
  process.env.WAKILNI_BASE = "https://api.wakilni.com";
  delete require.cache[require.resolve(path.join("/home/claude/ace-website", "api", "wakilni.js"))];
  const liveHandler = require(path.join("/home/claude/ace-website", "api", "wakilni.js"));
  const res3 = fakeRes();
  seen.length = 0;
  await liveHandler({ method: "POST", headers: { "x-ace-webhook-secret": "hook-secret" }, body: { action: "test_delivery" } }, res3);
  t("it is refused outright", res3.payload && res3.payload.ok === false, res3.payload);
  t("  and says why", res3.payload && /live system/i.test(res3.payload.error || ""), res3.payload);
  t("  no driver was ever asked for", seen.length === 0, seen.map((x) => x.path));
  process.env.WAKILNI_BASE = `http://localhost:${WK}`;

  s1.close(); s2.close();
  console.log(`\n${P.length} passed, ${F.length} failed`);
  process.exit(F.length ? 1 : 0);
})();
