/* ACE — sitemap.xml for search engines: the homepage, the story, every
   category and every product that is on sale. Rebuilt from the shop's data,
   so a new product shows up here without redeploying. */

import { shopData } from "./page.js";

const SITE = "https://www.aceforathletes.com";

export default async function handler(req, res) {
  const urls = [{ loc: `${SITE}/` }, { loc: `${SITE}/story` }];
  try {
    const { products, cats } = await shopData();
    cats.forEach((c) => urls.push({ loc: `${SITE}/${c.slug}` }));
    products.filter((p) => !p.coming_soon)
      .forEach((p) => urls.push({ loc: `${SITE}/p/${p.slug}`, lastmod: (p.updated_at || "").slice(0, 10) }));
  } catch (e) { /* still send the fixed pages */ }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u.loc}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""}</url>`).join("\n")}
</urlset>
`;
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400");
  return res.status(200).send(xml);
}
