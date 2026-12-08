# Forge Hub

Live study and reference site for forged steel in automotive.

## Run
    npm install
    npm start        # http://localhost:3000

## How it works
- `server.js` fetches live data and caches it for 30 min:
  - Wikipedia REST API (reference summaries)
  - OpenAlex API (research papers, free, no key)
  - Google News RSS (headlines; cards link to the original article)
- `public/index.html` is the minimal UI. Edit the `SECTIONS` object to add or change topics.

## Deploy
Needs Node 18+. Works on Render, Railway, Fly.io or any VPS (`npm start`, uses `PORT`).

## Deploy on Render (free tier)
1. Push this folder to a GitHub repo.
2. On render.com: New > Web Service > connect the repo.
3. Runtime: Node. Build command: `npm install`. Start command: `npm start`.
4. Deploy. Render sets `PORT` for you.
5. Optional: add your own domain under Settings > Custom Domains.

## Optional: "In plain words" explainer
Set an `ANTHROPIC_API_KEY` environment variable (Render: Environment tab) and each topic gets a short beginner-friendly
summary written from the fetched sources. Without the key the site works normally and the box is hidden.
