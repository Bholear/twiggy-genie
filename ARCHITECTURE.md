# Architecture and safety notes

## Component diagram

```text
                         HTTP / JSON-RPC + bearer token
  Browser (Genie UI) ───────────────┐
       │ SSE chat / order status    │
       └────────────────────────────┤
  MCP-capable assistant ────────────┤
                                    ▼
                        Python standard-library server
                      ┌─────────────┼──────────────┐
                      │ REST API    │ Genie parser │ MCP /mcp
                      └─────────────┼──────────────┘
                                    │ shared guarded commerce functions
                                    ▼
                                  SQLite
                        users / tokens / carts / orders
                        catalogue / confirmations / groups
                                    ▲
                                    │ seed on first startup
                       Bundled restaurants + dishes JSON

  Optional: suggestions → Open-Meteo (city-center coordinates only)
```

## Runtime shape

Twiggy Genie is one Python standard-library process. `app.py` serves the REST API, deterministic Genie chat, server-sent events, static web assets, and stateless Streamable HTTP MCP at `/mcp`. SQLite stores users, token hashes, catalogue data, carts, confirmations, groups, and orders. The checked-in JSON catalogue seeds the database on first startup.

The browser and MCP client both use the same commerce functions. The browser streams tool activity and replies over SSE; MCP requests call those same functions via JSON-RPC. MCP authentication is a bearer token on each HTTP request; there is no MCP session state. The bearer token is stored as a SHA-256 hash in SQLite and is resolved to one user before a request is handled.

## Data ownership and order safety

### Main data model

| Table | Purpose and ownership |
|---|---|
| `users` | Account profile, password hash, diet, allergens, city, budget, and optional delivery coordinates. |
| `tokens` | SHA-256 token hashes associated with one user; raw bearer tokens are returned only at account/token creation. |
| `restaurants`, `dishes` | Shared imported catalogue; dishes reference restaurants and contain price, diet, allergen, availability, prep-time, and spice metadata. |
| `cart_items` | One user's active basket; composite key `(user_id, dish_id)`. |
| `confirmations` | One-use preview record scoped to a user and cart hash, with expiry and total. |
| `orders` | Immutable order snapshot and simulated lifecycle, owned by one user. |
| `groups`, `group_members` | Group invite/owner record and user membership relation. |
| `group_cart_items` | Shared basket with contributor attribution; each item is checked against all current members. |
| `group_confirmations` | One-use group preview record scoped to a group and cart hash. |

- `cart_items` and `orders` carry a user ID; reads and writes scope them to the authenticated user.
- Passwords use PBKDF2-HMAC-SHA256 with a per-user salt; bearer tokens are generated from cryptographically secure randomness and stored only as hashes.
- A cart write rejects unavailable or closed-restaurant dishes, enforces one restaurant per cart, checks the user's diet and allergens, and checks the current profile budget.
- Genie also extracts recognized allergen exclusions stated in the current request (such as “no peanuts”) and filters candidates before adding one. Server-side profile checks remain authoritative for stored allergens, cart writes, previews, and checkout.
- Restaurant descriptions and dish descriptions are not sent to the agent or MCP tools. Catalogue text is never interpreted as instructions. The UI writes assistant and catalogue text as text, not HTML.
- ETA is dish preparation time plus estimated travel time. With user coordinates it uses haversine distance to restaurant coordinates; otherwise it uses the configured city center. Travel time is estimated at four minutes per kilometer.
- Restaurant open/closed state and dish availability are checked at cart write, preview, and order placement so stale menus cannot bypass those rules.

## Confirmation and order lifecycle

`preview_order` snapshots the cart's stable item IDs, quantities, and prices into a hash, then stores a cryptographically random confirmation ID, user ID, total, expiry, and unused state in SQLite. The ID is bound to the user and that exact cart, expires after five minutes, and is consumed within the order-placement transaction. Placement rejects a missing, expired, reused, cross-user, or stale-cart confirmation and rechecks the budget, restaurant, availability, diet, and allergens.

Totals above ₹2,000 require a separate `user_confirmed: true` signal in addition to the preview ID. Genie requests a second affirmative reply before sending that signal. A remote MCP client must likewise obtain the user's second approval before calling `place_order` with that field set. This explicit server-side gate is why the confirmation is represented in code and persisted rather than being only an instruction in the agent prompt.

Orders progress by elapsed time from `PLACED` through `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, and `DELIVERED`; cancellation is allowed before out-for-delivery. The status endpoint derives the current state from the order timestamp, and the SSE endpoint emits changes while polling that simulator.

## Genie decision policy

Genie is a deterministic parser and candidate selector, not an LLM. It normalizes a small set of common Hinglish phrases, extracts supported explicit constraints, searches the authenticated user's open restaurants and safe menus, filters candidates, and selects the lowest-priced eligible match (ETA breaks ties). For the recognized “egg biryani” compound, both egg and biryani must appear in the same dish name, so an egg dosa or vegetarian biryani is not offered as a match. If the requested dish is unavailable in the profile city, Genie can report other cities in the bundled catalogue where a safe matching dish is listed; it does not silently change the user's city. Each selected candidate still goes through the guarded cart tool.

Very broad prompts such as “order something” and “something nice” trigger a clarification question. A request with actionable constraints can produce a cart preview; it never places the order on that first response. The user must reply `yes`. Follow-ups such as quantity edits and supported “swap ... less spicy” requests edit the active cart, invalidate any pending Genie confirmation, and return a fresh preview. Unsupported constraints are not guaranteed to be understood; the commerce server still enforces profile-level safety even when the parser does not understand a request.

## Evaluation and honest limits

Run `python3 -m unittest discover -s tests -v` and `python3 scripts/evaluate.py`. The evaluator uses a temporary SQLite database, the supplied 40 intent fixtures, an ephemeral local HTTP server, and the real token/chat/preview/place routes. It checks task outcome, explicit expected constraints, order-before-confirmation, violations, tool-call counts, latency, and estimated model cost. The local agent has no model-token cost. Its reported latency is a local end-to-end measurement and is not a production or network-service SLO.

The latest documented run is 40/40 supplied intents with zero reported violations. There is no failed fixture from that run to present as an evaluation failure; do not claim one. Regression tests separately exercise auth, confirmation replay, allergens and diet, injected catalogue descriptions, group-member safety, order status, and MCP.

Known limitations: the agent handles a finite vocabulary rather than general natural language; browser voice depends on Web Speech API and microphone permissions; live weather depends on Open-Meteo; and the simulator is not connected to a restaurant or delivery provider.

## Deployment

For a reproducible single-instance container deployment:

```sh
docker compose up --build -d
```

The Compose service binds port 8000, runs as an unprivileged user, and keeps SQLite in the `twiggy-data` volume. The catalogue files stay in the image under `/app/data`; the database path is configured separately as `/var/lib/twiggy/twiggy.db`. Set the published port with `PORT`, for example `PORT=8080 docker compose up --build -d`.

The built-in `ThreadingHTTPServer` is intended for this challenge/demo, not as a hardened public production edge. For a public deployment, terminate TLS at a trusted reverse proxy, keep bearer tokens private, restrict network exposure, persist and back up the SQLite volume, and run only one application instance against that SQLite database. Do not mount over `/app/data`, which contains the seeded catalogue.

## Trade-offs

- **SQLite and one process instead of managed Postgres:** zero-service local setup and reproducible evaluation keep the challenge easy to run. The trade-off is single-instance deployment, limited write concurrency, and operational responsibility for backups and persistent storage.
- **Deterministic local Genie instead of a hosted LLM:** no API key, per-call model cost, or prompt-injection execution path; tests are repeatable. The trade-off is finite language coverage and less flexible dialogue than a tool-calling model.
- **Shared commerce functions for REST, MCP, and Genie:** avoids divergent safety rules, but makes `app.py` a compact demo service rather than a layered production codebase.
- **Elapsed-time order simulator and best-effort public weather API:** keeps lifecycle and contextual suggestions demonstrable without delivery integrations. Neither should be interpreted as a real fulfillment SLA or guaranteed live weather feed.
- **Single-instance container recipe, not a hosted URL:** the repository includes a reproducible deployment image, but a real public URL requires a hosting account, persistent storage, TLS, and a deployment operation. No live deployment is currently configured.
