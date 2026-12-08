import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const app = express();
app.use(express.json({ limit: "100kb" }));
const PORT = process.env.PORT || 3000;
const KEY = process.env.ANTHROPIC_API_KEY; // optional: enables "In plain words"
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const TTL = 30 * 60 * 1000;
const UA = "ForgeHub/1.0 (educational project)";
const cache = new Map();

async function cached(key, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const v = await loader();
  cache.set(key, { t: Date.now(), v });
  return v;
}
const get = async (url, json = true) => {
  const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return json ? r.json() : r.text();
};
const decode = (s = "") =>
  s.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
const tag = (x, t) => decode((x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1] || "");
const clip = (s, n = 320) => (s.length > n ? s.slice(0, n).replace(/\s\S*$/, "") + "…" : s);

// ---------- Wikipedia: summary, picture, related reading ----------
async function wiki(q) {
  const s = await get(`https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(q)}&limit=4`);
  const pages = s.pages || [];
  if (!pages.length) return null;
  const d = await get(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pages[0].key)}`);
  return {
    title: d.title, extract: d.extract, url: d.content_urls?.desktop?.page, image: d.thumbnail?.source,
    related: pages.slice(1).map((p) => ({ title: p.title, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.key)}` })),
    source: "Wikipedia",
  };
}

// ---------- Research papers: OpenAlex, Crossref, arXiv ----------
const abs = (inv) => { if (!inv) return ""; const w = []; for (const [k, ps] of Object.entries(inv)) ps.forEach((p) => (w[p] = k)); return clip(w.join(" ")); };

async function openalex(q, recent) {
  const p = new URLSearchParams({
    search: q, "per-page": "6", sort: recent ? "publication_date:desc" : "relevance_score:desc",
    select: "id,title,publication_year,doi,authorships,primary_location,abstract_inverted_index",
    filter: "type:article" + (recent ? ",from_publication_date:2023-01-01" : ""),
  });
  const d = await get(`https://api.openalex.org/works?${p}`);
  return (d.results || []).map((w) => ({
    title: w.title, year: w.publication_year, url: w.doi || w.id, abstract: abs(w.abstract_inverted_index),
    authors: (w.authorships || []).slice(0, 3).map((a) => a.author.display_name).join(", "),
    venue: w.primary_location?.source?.display_name || "", source: "OpenAlex",
  }));
}
async function crossref(q, recent) {
  const p = new URLSearchParams({ query: q, rows: "5", select: "DOI,title,author,issued,container-title,URL,abstract", sort: recent ? "published" : "relevance", order: "desc" });
  p.set("filter", "type:journal-article" + (recent ? ",from-pub-date:2023-01-01" : ""));
  const d = await get(`https://api.crossref.org/works?${p}`);
  return (d.message?.items || []).filter((w) => w.title?.[0]).map((w) => ({
    title: w.title[0], year: w.issued?.["date-parts"]?.[0]?.[0], url: w.URL, abstract: clip(decode(w.abstract || "")),
    authors: (w.author || []).slice(0, 3).map((a) => [a.given, a.family].filter(Boolean).join(" ")).join(", "),
    venue: w["container-title"]?.[0] || "", source: "Crossref",
  }));
}
async function arxiv(q, recent) {
  const x = await get(`https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(q)}&max_results=4&sortBy=${recent ? "submittedDate" : "relevance"}&sortOrder=descending`, false);
  return [...x.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => ({
    title: tag(m[1], "title"), year: tag(m[1], "published").slice(0, 4), url: tag(m[1], "id"), abstract: clip(tag(m[1], "summary")),
    authors: [...m[1].matchAll(/<name>([^<]+)<\/name>/g)].slice(0, 3).map((a) => a[1]).join(", "), venue: "arXiv preprint", source: "arXiv",
  }));
}

app.get("/api/topic", async (req, res) => {
  const q = String(req.query.q || "").slice(0, 150), w = String(req.query.wiki || "").slice(0, 150), recent = req.query.recent === "1";
  if (!q) return res.status(400).json({ error: "Missing q" });
  const job = [
    w ? cached(`w:${w}`, () => wiki(w)) : Promise.resolve(null),
    ...[["o", openalex], ["c", crossref], ["a", arxiv]].map(([k, f]) => cached(`${k}:${q}:${recent}`, () => f(q, recent))),
  ];
  const [ref, ...lists] = await Promise.allSettled(job);
  const ok = lists.filter((l) => l.status === "fulfilled").map((l) => l.value);
  const seen = new Set(), papers = [];
  for (let i = 0; i < 6; i++) for (const l of ok) {
    const p = l[i]; if (!p) continue;
    const k = p.title.toLowerCase().replace(/\W/g, "").slice(0, 60);
    if (!seen.has(k)) { seen.add(k); papers.push(p); }
  }
  res.json({
    reference: ref.status === "fulfilled" ? ref.value : null, papers,
    sources: [...new Set([ref.value?.source, ...papers.map((p) => p.source)].filter(Boolean))],
    error: papers.length ? null : "Could not reach the paper sources.",
  });
});

// ---------- News: Google News + Bing News RSS ----------
const direct = (u) => { try { return new URL(u).searchParams.get("url") || u; } catch { return u; } };
const items = (xml, srcTag, fix = (u) => u) =>
  [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const x = m[1], outlet = tag(x, srcTag);
    return { title: tag(x, "title").replace(new RegExp(`\\s-\\s${outlet.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), ""), url: fix(tag(x, "link")), date: tag(x, "pubDate"), source: outlet || "News" };
  });
const gnews = async (q) => items(await get(`https://news.google.com/rss/search?q=${encodeURIComponent(q + " when:14d")}&hl=en-IN&gl=IN&ceid=IN:en`, false), "source");
const bnews = async (q) => items(await get(`https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss`, false), "News:Source", direct);

app.get("/api/news", async (req, res) => {
  const q = String(req.query.q || "steel industry").slice(0, 150);
  const r = await cached(`n:${q}`, async () => {
    const all = (await Promise.allSettled([gnews(q), bnews(q)])).flatMap((x) => (x.status === "fulfilled" ? x.value : []));
    const seen = new Set();
    return all.filter((n) => { const k = n.title.toLowerCase().slice(0, 50); return !seen.has(k) && seen.add(k); })
      .sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 24);
  });
  res.status(r.length ? 200 : 502).json({ items: r, error: r.length ? null : "Could not reach the news feeds." });
});

// ---------- Optional: plain-language explainer (needs ANTHROPIC_API_KEY) ----------
app.post("/api/explain", async (req, res) => {
  const topic = String(req.body?.topic || "").slice(0, 150), ctx = String(req.body?.context || "").slice(0, 6000);
  if (!KEY || !topic || !ctx) return res.json({ text: null });
  try {
    const text = await cached(`e:${topic}`, async () => {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", signal: AbortSignal.timeout(30000),
        headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, max_tokens: 450,
          system: "You explain forged steel topics to a curious beginner. Use only the supplied sources and never invent figures. Reply with one short plain-language paragraph (max 3 sentences, no jargon without a quick explanation), then exactly 3 bullets starting with '- ' on why it matters in cars or how it is used. No headings.",
          messages: [{ role: "user", content: `Topic: ${topic}\n\nSources:\n${ctx}` }] }),
      });
      const d = await r.json();
      return d.content?.[0]?.text || null;
    });
    res.json({ text });
  } catch { res.json({ text: null }); }
});

const dir = path.dirname(fileURLToPath(import.meta.url));
const home = ["public/index.html", "index.html"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
app.get("/", (req, res) => (home ? res.sendFile(home) : res.status(500).send("index.html not found. Put it in a folder named public.")));
app.use(express.static(path.join(dir, "public")));
app.listen(PORT, () => console.log(`Forge Hub running on http://localhost:${PORT}`));
