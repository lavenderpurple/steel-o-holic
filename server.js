import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const app = express();
const PORT = process.env.PORT || 3000;
const TTL = 30 * 60 * 1000; // cache each upstream response for 30 minutes
const UA = "ForgeHub/1.0 (educational project)";
const cache = new Map();

async function cached(key, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const v = await loader();
  cache.set(key, { t: Date.now(), v });
  return v;
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

// ---------- Wikipedia: reference summary ----------
async function wiki(q) {
  const s = await getJSON(
    `https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(q)}&limit=1`
  );
  const page = s.pages?.[0];
  if (!page) return null;
  const d = await getJSON(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(page.key)}`
  );
  return {
    title: d.title,
    extract: d.extract,
    url: d.content_urls?.desktop?.page,
    source: "Wikipedia",
  };
}

// ---------- OpenAlex: peer-reviewed papers ----------
async function papers(q, recent) {
  const params = new URLSearchParams({
    search: q,
    "per-page": "8",
    select: "id,title,publication_year,doi,authorships,primary_location,cited_by_count",
    filter: "type:article" + (recent ? ",from_publication_date:2023-01-01" : ""),
    sort: recent ? "publication_date:desc" : "relevance_score:desc",
  });
  const d = await getJSON(`https://api.openalex.org/works?${params}`);
  return (d.results || []).map((w) => ({
    title: w.title,
    year: w.publication_year,
    authors: (w.authorships || []).slice(0, 3).map((a) => a.author.display_name).join(", "),
    venue: w.primary_location?.source?.display_name || "",
    url: w.doi || w.id,
    cited: w.cited_by_count,
    source: "OpenAlex",
  }));
}

app.get("/api/topic", async (req, res) => {
  const q = String(req.query.q || "").slice(0, 150);
  const w = String(req.query.wiki || "").slice(0, 150);
  const recent = req.query.recent === "1";
  if (!q) return res.status(400).json({ error: "Missing q" });
  const [ref, pap] = await Promise.allSettled([
    w ? cached(`w:${w}`, () => wiki(w)) : null,
    cached(`p:${q}:${recent}`, () => papers(q, recent)),
  ]);
  res.json({
    reference: ref.status === "fulfilled" ? ref.value : null,
    papers: pap.status === "fulfilled" ? pap.value : [],
    error: pap.status === "rejected" ? "Could not reach the paper index." : null,
  });
});

// ---------- Google News RSS: recent news ----------
const decode = (s = "") =>
  s
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const tag = (x, t) => decode((x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1] || "");

async function news(q) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q + " when:14d")}&hl=en-IN&gl=IN&ceid=IN:en`;
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error("news " + r.status);
  const xml = await r.text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 18).map((m) => {
    const x = m[1];
    const outlet = tag(x, "source");
    return {
      title: tag(x, "title").replace(new RegExp(`\\s-\\s${outlet.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), ""),
      url: tag(x, "link"),
      date: tag(x, "pubDate"),
      source: outlet || "Google News",
    };
  });
}

app.get("/api/news", async (req, res) => {
  const q = String(req.query.q || "steel industry").slice(0, 150);
  try {
    res.json({ items: await cached(`n:${q}`, () => news(q)) });
  } catch {
    res.status(502).json({ items: [], error: "Could not reach the news feed." });
  }
});

const dir = path.dirname(fileURLToPath(import.meta.url));
// Serve index.html from /public, or from the repo root if it was uploaded there
const home = ["public/index.html", "index.html"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
app.get("/", (req, res) =>
  home ? res.sendFile(home) : res.status(500).send("index.html not found. Put it in a folder named public.")
);
app.use(express.static(path.join(dir, "public")));
app.listen(PORT, () => console.log(`Forge Hub running on http://localhost:${PORT}`));
