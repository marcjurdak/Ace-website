// ACE — staff sign-ins. Adding someone's email to the staff list never gave
// them a way in; this makes the account itself. Creating an account needs the
// service-role key, which must never reach a browser, so it is done here.
//
// Everything is scoped to people on the staff list. The owner cannot use this
// to take over a customer's website account: an account that belongs to a real
// email address is never touched, only reported on.
const env = (k) => (process.env[k] || "").trim();
const log = (lvl, msg, extra) => console[lvl](`[staff] ${msg}` + (extra ? " " + JSON.stringify(extra) : ""));

// Usernames become addresses on this domain. It receives no mail and is not
// meant to: the owner sets and resets these passwords from the admin.
const STAFF_DOMAIN = (env("STAFF_LOGIN_DOMAIN") || "staff.aceforathletes.com").replace(/^@/, "").toLowerCase();
const onStaffDomain = (email) => String(email || "").toLowerCase().endsWith("@" + STAFF_DOMAIN);
const username = (email) => (onStaffDomain(email) ? String(email).split("@")[0] : String(email || ""));

function sbHeaders(extra) {
  const k = env("SUPABASE_SERVICE_ROLE_KEY");
  const h = { apikey: k, "Content-Type": "application/json", ...extra };
  if (k.startsWith("eyJ")) h.Authorization = `Bearer ${k}`;
  return h;
}
async function sb(path, opts = {}) {
  const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/${path}`, { ...opts, headers: sbHeaders(opts.headers) });
  const text = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
// GoTrue's admin API. Errors come back as json; never log the body, it can
// carry the password that was sent.
async function auth(path, opts = {}) {
  const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/${path}`, { ...opts, headers: sbHeaders(opts.headers) });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!r.ok) {
    const code = (body && (body.error_code || body.code)) || "";
    const msg = (body && (body.msg || body.message || body.error_description)) || `auth ${r.status}`;
    const e = new Error(String(msg).slice(0, 200)); e.status = r.status; e.code = String(code); throw e;
  }
  return body;
}
const rpc = (name, args) => sb(`rpc/${name}`, { method: "POST", body: JSON.stringify(args || {}) });

// A login is either a username ("rami") or a whole email address.
function loginToEmail(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (!v) return "";
  if (v.includes("@")) return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : "";
  return /^[a-z0-9][a-z0-9._-]{1,29}$/.test(v) ? `${v}@${STAFF_DOMAIN}` : "";
}

// Who is asking: the owner, or a staff member who was given the staff switch.
async function caller(req) {
  const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`,
    { headers: { apikey: env("SUPABASE_SERVICE_ROLE_KEY"), Authorization: `Bearer ${m[1]}` } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  if (!u || !u.email) return null;
  const want = u.email.trim().toLowerCase();
  // Compared here rather than with a SQL pattern: a pattern lets "a_b@x.com"
  // match the owner "ab@x.com".
  const owners = (await sb("admins?select=email")) || [];
  if (owners.some((o) => String(o.email || "").trim().toLowerCase() === want)) return { email: want, owner: true };
  const mates = (await sb("staff?select=email,perms,active")) || [];
  const me = mates.find((s) => String(s.email || "").trim().toLowerCase() === want && s.active);
  if (me && (me.perms || {}).staff === true) return { email: want, owner: false };
  return null;
}

const NEW_STAFF = { sell: true, inventory_view: true };

module.exports = async function handler(req, res) {
  const send = (code, obj) => {
    res.statusCode = code;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(obj));
  };
  if (req.method !== "POST") return send(405, { error: "Method not allowed" });

  const missing = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"].filter((k) => !env(k));
  if (missing.length) { log("error", "missing environment variables", { missing }); return send(500, { error: "Server not set up: missing " + missing.join(", ") }); }

  let body = req.body;
  if (!body || typeof body === "string") body = await new Promise((r) => {
    let d = ""; req.on("data", (c) => (d += c));
    req.on("end", () => { try { r(JSON.parse(d || "{}")); } catch { r({}); } });
  });

  const who = await caller(req);
  if (!who) return send(401, { error: "Unauthorized" });

  const action = String((body && body.action) || "").toLowerCase();
  try {
    // ---- who on the list can sign in ----
    if (action === "status") {
      const state = (await rpc("staff_sign_in_state")) || {};
      return send(200, { ok: true, domain: STAFF_DOMAIN, accounts: state });
    }

    // ---- make an account for someone new ----
    if (action === "create") {
      const email = loginToEmail(body.login);
      const pass = String(body.password || "");
      const name = String(body.name || "").trim().slice(0, 60);
      if (!email) return send(400, { error: "Use a username with letters and numbers (at least 3), or a whole email address." });
      if (pass.length < 8) return send(400, { error: "The password needs at least 8 characters." });

      const owners = (await sb("admins?select=email")) || [];
      if (owners.some((o) => String(o.email || "").trim().toLowerCase() === email))
        return send(400, { error: "That is an owner's address. Owners sign in with their own password." });

      const already = (await sb(`staff?select=id&email=eq.${encodeURIComponent(email)}`)) || [];
      if (already.length) return send(400, { error: "That person is already on the staff list." });

      const existing = await rpc("staff_account_id", { p_email: email });
      if (existing && !onStaffDomain(email))
        return send(400, {
          error: "There is already an ACE website account on that email. Either give them a username instead, or add the email on its own and they sign in with the password they chose on the website.",
          reuse_email: true,
        });

      if (existing) {
        // A staff username that was removed before and is being set up again.
        await auth(`admin/users/${existing}`, { method: "PUT", body: JSON.stringify({ password: pass, email_confirm: true }) });
      } else {
        await auth("admin/users", {
          method: "POST",
          body: JSON.stringify({
            email, password: pass, email_confirm: true,
            user_metadata: { first_name: name || username(email), staff: true },
          }),
        });
      }

      const ins = await sb("staff", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ email, name: name || username(email), perms: NEW_STAFF, active: true }),
      });
      log("info", "staff account created", { login: username(email), by: who.owner ? "owner" : "staff" });
      return send(200, { ok: true, login: username(email), email, name: name || username(email), row: (ins || [])[0] || null });
    }

    // ---- set or change the password of someone already on the list ----
    if (action === "password") {
      const pass = String(body.password || "");
      if (pass.length < 8) return send(400, { error: "The password needs at least 8 characters." });

      const id = String(body.staff_id || "");
      const rowQ = id ? `staff?select=id,email,name&id=eq.${encodeURIComponent(id)}`
                      : `staff?select=id,email,name&email=eq.${encodeURIComponent(loginToEmail(body.login))}`;
      const row = ((await sb(rowQ)) || [])[0];
      if (!row) return send(404, { error: "That person is not on the staff list." });
      const email = String(row.email || "").toLowerCase();

      const owners = (await sb("admins?select=email")) || [];
      if (owners.some((o) => String(o.email || "").trim().toLowerCase() === email))
        return send(400, { error: "That is an owner's address, so its password is not changed from here." });

      const uid = await rpc("staff_account_id", { p_email: email });
      if (uid && !onStaffDomain(email))
        return send(400, {
          error: "That is their own ACE website account, so only they can change its password — from Forgot password on the sign-in screen.",
          their_own_account: true,
        });

      if (uid) {
        await auth(`admin/users/${uid}`, { method: "PUT", body: JSON.stringify({ password: pass, email_confirm: true }) });
      } else {
        // On the list but never had an account: this is what gives them one.
        await auth("admin/users", {
          method: "POST",
          body: JSON.stringify({
            email, password: pass, email_confirm: true,
            user_metadata: { first_name: row.name || username(email), staff: true },
          }),
        });
      }
      log("info", "staff password set", { login: username(email), created: !uid, by: who.owner ? "owner" : "staff" });
      return send(200, { ok: true, login: username(email), email, created: !uid });
    }

    return send(400, { error: "Unknown action" });
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    log("error", action + " failed", { error: msg, code: (e && e.code) || "" });
    if (e && (e.code === "email_exists" || e.status === 422))
      return send(400, { error: "There is already an account on that address. Try another username." });
    if (e && e.code === "weak_password")
      return send(400, { error: "That password is too weak — use a longer one." });
    return send(500, { error: msg });
  }
};
