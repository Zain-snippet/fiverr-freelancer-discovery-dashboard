# Fiverr Finder — Freelancer Discovery Dashboard

A local Node.js dashboard for searching Fiverr through Fiverr's **official read-only MCP server**. It includes a category/subcategory picker, project brief builder, seller-country and seller filters, published Gig price checks, a saved shortlist, a local outreach tracker, and inquiry drafting.

## Run it

Requirements: Node.js 20 or newer. No npm packages are required.

1. Extract this folder.
2. Copy `.env.example` to `.env` (optional; see AI drafting below).
3. Open a terminal in this folder.
4. Run:

   ```bash
   npm start
   ```

5. Open <http://127.0.0.1:4173>.

The app connects to `https://mcp.fiverr.com/mcp` by default. Fiverr's official MCP search is free and does not require a Fiverr login or API key. The machine running the app must have internet access to reach that endpoint.

## What is implemented

- **Category/subcategory selector:** a local taxonomy snapshot seeded from Fiverr's public marketplace navigation. Edit `data/taxonomy.json` to add or adjust entries.
- **Natural-language marketplace search:** category, subcategory, keywords and the project description are combined into the brief sent to `find_freelancers`.
- **Seller filters:** country, seller level, language and delivery time are sent to Fiverr MCP when the tool schema supports them.
- **Published Gig price range:** after the search, the app calls `list_seller_gigs` for the returned sellers, calculates each seller's lowest published Gig price, and applies the min/max filter locally.
- **Profile links:** uses a profile URL from MCP when supplied; otherwise constructs the normal Fiverr seller URL from the returned username.
- **Shortlist and tracker:** saved freelancers, marked-contacted status and tracker updates are stored in this browser's `localStorage`.
- **Inquiry drafts:** a built-in draft works without an AI key. To use an OpenAI-compatible chat-completions API, set `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL` in `.env`, then restart the app. The key stays on the local server and is not sent to browser JavaScript.

## Important limits

1. Fiverr MCP currently documents **up to five freelancer cards per search**. This app does not scrape Fiverr pages or crawl the marketplace to build a larger hidden directory. Run focused searches with different briefs/categories to explore other matches.
2. Fiverr MCP's `find_freelancers` search is based on the project brief. The category and subcategory fields in this dashboard add context to that brief; they are **not guaranteed to be strict category filters**, because the documented MCP interface does not expose a complete category-tree search API.
3. The dashboard's category list is a local snapshot, not a live mirror or automatically synchronized copy of Fiverr's taxonomy. Marketplace categories can change.
4. Gig price filters are evaluated against published Gig data retrieved for the small set of sellers returned by a search. If Fiverr does not return readable prices for a seller, that seller is flagged as unknown rather than silently excluded.
5. Seller location filtering is country-level through the documented MCP filter. City/state-level filtering is not implemented because the documented search interface does not guarantee it.
6. This app does **not** automate Fiverr messaging, browser clicks, bulk outreach, or send-timing. Open the profile and handle legitimate, relevant communication directly on Fiverr. The local “Mark contacted” button only updates your own tracker.

## API routes

- `GET /api/health` — local server health.
- `GET /api/taxonomy` — category/subcategory data and country list.
- `GET /api/mcp-status` — connects to Fiverr MCP and lists its advertised tools.
- `POST /api/search` — performs one official Fiverr MCP search and enriches up to five sellers with published Gig data.
- `POST /api/draft` — creates a relevant inquiry draft (local template or optional configured AI provider).

## Project structure

```text
fiverr-finder-dashboard/
├── data/
│   ├── countries.json
│   └── taxonomy.json
├── public/
│   ├── app.js
│   ├── index.html
│   └── styles.css
├── .env.example
├── package.json
├── README.md
└── server.mjs
```

## References

- Fiverr MCP docs: <https://www.fiverr.com/mcp/documentation>
- Fiverr marketplace categories: <https://www.fiverr.com/categories>
- Fiverr Terms of Service: <https://www.fiverr.com/legal-portal/legal-terms/terms-of-service>
