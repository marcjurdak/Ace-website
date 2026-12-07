/* ACE — every page address except the homepage.
   The shop is one page (index.html) that draws each address in the browser.
   Link-preview robots and search engines often don't run JavaScript, so this
   sends that same page with the right title, description, photo and web
   address already filled in for /p/<product>, /<category> and /story, and
   answers 404 for an address the shop doesn't have.
   The homepage "/" is still the static index.html; it never comes here. */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const SITE = "https://www.aceforathletes.com";
const TTL = 5 * 60 * 1000;
const env = (k) => (process.env[k] || "").trim();

let page = "";
let cache = { at: 0, v: null };

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function html() {
  if (!page) page = readFileSync(join(process.cwd(), "index.html"), "utf8");
  return page;
}

/* The same public address and key the browser uses (config.js). */
function supa() {
  let url = env("SUPABASE_URL"), key = env("SUPABASE_ANON_KEY");
  if (!url || !key) {
    const c = readFileSync(join(process.cwd(), "config.js"), "utf8");
    url = url || (c.match(/SUPABASE_URL:\s*"([^"]+)"/) || [])[1] || "";
    key = key || (c.match(/SUPABASE_KEY:\s*"([^"]+)"/) || [])[1] || "";
  }
  return { url: url.replace(/\/+$/, ""), key };
}

async function get(path) {
  const { url, key } = supa();
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 5000);
  try {
    const r = await fetch(`${url}${path}`, {
      method: path.startsWith("/rest/v1/rpc/") ? "POST" : "GET",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: path.startsWith("/rest/v1/rpc/") ? "{}" : undefined,
      signal: ac.signal,
    });
    if (!r.ok) throw new Error(`${path} ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

export async function shopData() {
  if (cache.v && Date.now() - cache.at < TTL) return cache.v;
  const [products, cats, site] = await Promise.all([
    get("/rest/v1/products?select=slug,name,description,price,sale_price,colors,coming_soon,updated_at&active=eq.true&order=position"),
    get("/rest/v1/categories?select=slug,name,teaser&order=position"),
    get("/rest/v1/rpc/get_site").catch(() => ({})),
  ]);
  cache = { at: Date.now(), v: { products: products || [], cats: cats || [], site: site || {} } };
  return cache.v;
}

function swap(src, { title, desc, url, image, noindex, jsonld }) {
  // Replace with functions, never strings: a "$35" in a description would
  // otherwise be read as a capture-group reference.
  const attr = (re, v) => (s) => s.replace(re, (m, a, b) => a + esc(v) + b);
  const steps = [];
  if (title) steps.push(
    (s) => s.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${esc(title)}</title>`),
    attr(/(<meta property="og:title" content=")[^"]*(")/, title),
    attr(/(<meta name="twitter:title" content=")[^"]*(")/, title),
    attr(/(<meta property="og:image:alt" content=")[^"]*(")/, title));
  if (desc) steps.push(
    attr(/(<meta name="description" id="metaDesc" content=")[^"]*(")/, desc),
    attr(/(<meta property="og:description" content=")[^"]*(")/, desc),
    attr(/(<meta name="twitter:description" content=")[^"]*(")/, desc));
  if (url) steps.push(
    attr(/(<meta property="og:url" content=")[^"]*(")/, url),
    attr(/(<link rel="canonical" href=")[^"]*(")/, url));
  if (image) steps.push(
    attr(/(<meta property="og:image" content=")[^"]*(")/, image),
    attr(/(<meta property="og:image:secure_url" content=")[^"]*(")/, image),
    attr(/(<meta name="twitter:image" content=")[^"]*(")/, image),
    // a product photo isn't 1200x630, so don't claim it is
    (s) => s.replace(/<meta property="og:image:(width|height)" content="\d+">\s*/g, ""));
  let out = steps.reduce((s, f) => f(s), src);
  const extra = (noindex ? `<meta name="robots" content="noindex">\n` : "") +
    (jsonld ? `<script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, "\\u003c")}</script>\n` : "");
  if (extra) out = out.replace("</head>", () => extra + "</head>");
  return out;
}

const clip = (s, n = 155) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s; };

function productLd(p, url) {
  const colors = Array.isArray(p.colors) ? p.colors : [];
  const images = colors.flatMap((c) => c.images || []).slice(0, 6);
  const inStock = colors.some((c) => Object.values(c.stock || {}).some((n) => Number(n) > 0));
  const price = Number(p.sale_price ?? p.price);
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    description: p.description || undefined,
    image: images,
    url,
    brand: { "@type": "Brand", name: "ACE" },
    offers: {
      "@type": "Offer",
      url,
      priceCurrency: "USD",
      price: price.toFixed(2),
      availability: inStock ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
      itemCondition: "https://schema.org/NewCondition",
    },
  };
}

export default async function handler(req, res) {
  try { return await render(req, res); }
  catch (e) {
    // Never leave a visitor on an error page: the homepage can open any address itself.
    console.error("page", e);
    return res.redirect(302, "/");
  }
}

async function render(req, res) {
  // vercel.json rewrites every address here as /api/page?path=/<address>
  const raw = (req.query && req.query.path) || String(req.url || "/").split("?")[0];
  let path;
  try { path = decodeURIComponent(String(raw)); } catch (e) { path = String(raw); }
  path = ("/" + path.replace(/^\/+/, "")).replace(/\/+$/, "") || "/";
  let data;
  try { data = await shopData(); } catch (e) { data = null; }
  const brand = (data && data.site && data.site.seo && data.site.seo.title) || "ACE — Built for athletes";

  let status = 200, tags = {};
  const prod = path.match(/^\/p\/([^/]+)$/);
  if (!data) {
    // Supabase didn't answer: send the plain page rather than a wrong 404.
    tags = { url: SITE + path };
  } else if (prod) {
    const p = data.products.find((x) => x.slug === prod[1]);
    if (p) {
      const url = `${SITE}/p/${p.slug}`;
      const img = ((p.colors || [])[0] || {}).images?.[0];
      tags = { title: `${p.name} — ${brand}`, desc: clip(p.description) || undefined, url, image: img,
               jsonld: p.coming_soon ? null : productLd(p, url) };
    } else status = 404;
  } else if (path === "/story") {
    const s = (data.site && data.site.story) || {};
    tags = { title: `${s.title || "Our story"} — ${brand}`, desc: clip(s.text) || undefined, url: SITE + "/story" };
  } else {
    const slug = path.slice(1);
    const c = data.cats.find((x) => x.slug === slug);
    if (c) tags = { title: `${c.name} — ${brand}`, desc: clip((c.teaser || {}).text) || undefined, url: `${SITE}/${slug}` };
    else if (slug === "sale") tags = { title: `Sale — ${brand}`, url: `${SITE}/sale` };
    else status = 404;
  }
  if (status === 404) tags = { title: `Page not found — ${brand}`, noindex: true };

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", status === 200
    ? "public, max-age=0, s-maxage=300, stale-while-revalidate=86400"
    : "public, max-age=0, s-maxage=60");
  return res.status(status).send(swap(html(), tags));
}
