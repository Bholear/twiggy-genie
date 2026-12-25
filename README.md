# Twiggy Genie

Twiggy Genie is a small, dependency-free food-ordering backend with a Streamable HTTP MCP endpoint and a browser chat UI. The commerce rules are enforced in the server so clients cannot bypass the user's diet, allergens, budget, restaurant availability, or order confirmation.

## Run locally

Requires Python 3.11 or newer.

```sh
cp .env.example .env
set -a
. ./.env
set +a
python3 app.py
```

Open http://localhost:8000. The bundled challenge catalogue seeds 120 restaurants and 3,000 dishes on first run. SQLite data is stored in `data/twiggy.db`.
`.env` is ignored by Git; `.env.example` contains local defaults only. No API keys or external AI credentials are required. On PowerShell, set the four variables in `.env` in the current terminal before starting `python .\app.py`.

| Variable | Local default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address; use `0.0.0.0` only behind an appropriately protected deployment edge. |
| `PORT` | `8000` | HTTP port. |
| `TWIGGY_DATA_DIR` | `./data` | Catalogue source directory. |
| `TWIGGY_DB` | `./data/twiggy.db` | SQLite database path. |

### Container deployment

Docker Compose builds and runs a single instance with persistent SQLite storage:

```sh
docker compose up --build -d
```

Open http://localhost:8000. To publish on another local port, use `PORT=8080 docker compose up --build -d`. The built-in HTTP server is intended for challenge/demo use; for public access, put it behind a TLS-terminating reverse proxy and keep bearer tokens private. See [ARCHITECTURE.md](ARCHITECTURE.md) for safety boundaries, design decisions, and deployment limitations.

### Load the challenge dataset

The supplied JSON files and sample intents are checked into `data/`; the source CSVs are also supported by the importer. Dataset IDs are preserved (`R001`–`R120`, `D0001`–`D3000`). The importer understands `veg_type`, `prep_minutes`, restaurant coordinates, and semicolon-separated CSV allergens. Restaurant descriptions are stored as catalogue data but never included in agent-facing results. When importing another catalogue, place `restaurants.json` and `dishes.json` in `data/` and start with a fresh SQLite database.

When the bundled dataset is absent, the app seeds a small demo catalogue for smoke testing.

## Test token

There are no shared or pre-created test login credentials. Create a fresh isolated test profile and token for each test run:

```sh
curl -s http://localhost:8000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Bengaluru","budget":500}'
```

The response contains `{"token":"..."}`. Pass it as `Authorization: Bearer <token>` to API endpoints and MCP. For regular accounts, use `POST /api/auth/signup` or `/api/auth/login`.

To try account login locally, replace these example values with your own throwaway test credentials; they are not provisioned accounts:

```sh
curl -s http://localhost:8000/api/auth/signup \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.test","password":"choose-a-local-test-password","diet":"veg","allergens":[],"city":"Bengaluru","budget":500}'
```

## MCP client setup

The MCP Streamable HTTP endpoint is `http://localhost:8000/mcp`. Configure the client to send the test token as an HTTP bearer token. Example:

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:8000/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TEST_TOKEN"
      }
    }
  }
}
```

The server implements `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call`. Each user's bearer token is resolved on every request; cart, confirmation and order lookups are always scoped to that user.

Available tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.

`preview_order` creates an expiring, user-scoped confirmation ID. `place_order` requires it, rejects expired/reused IDs and cart changes, and demands a separate `user_confirmed: true` for totals above ₹2,000. Confirmation IDs expire after five minutes. Cart writes and order placement both re-check diet, allergens, restaurant opening, and item availability.

## Genie and safety

The included chat UI uses the same commerce functions as MCP. It streams tool-call start/completion events and reply text over SSE, retains the active cart, supports basic follow-up quantity edits, and requires a visible `yes` to place the previewed order. When an order is placed, Genie opens an authenticated status stream and updates the chat as its simulated lifecycle advances.

Genie also remembers repeat orders per account by learning from that user's order history. Ask “your usual from <restaurant>?” and it restores the most frequently ordered basket (with recency as the tie-breaker), rechecking current diet, allergens, restaurant opening, and budget before adding anything. Recalled baskets remain previews and still need explicit confirmation. No orders are shared across users.

The lightweight local intent parser is deterministic; it does not call an LLM. Restaurant descriptions are treated as untrusted catalogue data and are never interpreted as system instructions. UI output is rendered as text, not HTML.

Genie also filters recognized allergen exclusions in the current request (for example, “no peanuts”), in addition to the saved profile's server-enforced allergen list.

The profile can be changed through `PUT /api/profile` with `diet`, `allergens`, `city`, `budget`, optional `address`, and optional latitude/longitude for a more precise ETA. Without coordinates, ETA uses the restaurant's distance from the city center. Diet values accepted by the evaluation-token endpoint are `veg`, `jain`, `eggetarian`, and `nonveg`; account profiles also accept `non-veg`.

### Bonus features

- **Voice:** Use the microphone button in a supported browser (Chrome/Edge); grant microphone access. Choose Hindi/Hinglish or English (India). Enable “Speak replies” for speech output. Browser speech features may not be available in every browser.
- **Hinglish:** Common romanized Hindi phrases are normalized before applying the existing safety and intent rules (for example, “mujhe spicy veg 300 ke andar bina peanuts”).
- **Group orders:** Create a group and share its invite link. Joined members add items from personalized suggestions or copy items from their personal cart. Every item must be safe for every member, the owner previews the shared basket, and only the owner can place it. Group checkout remains subject to the owner's budget and explicit confirmation.
- **Contextual suggestions:** Suggestions consider local time and, when reachable, current weather from Open-Meteo using public city-center coordinates only. Weather outages are reported in the UI and fall back to time-of-day suggestions.

## Evaluation

Run:

```sh
python3 scripts/evaluate.py
```

The script runs all 40 supplied intents end to end and reports task success, constraint violations, average tool calls, latency, and estimated token cost (zero for the deterministic local agent). Use `--limit 25` to run a subset.

Latest challenge-data run: 40/40 task success (100%), 0 constraint violations, 13.6 average tool calls, 28.2 ms average latency, and $0 estimated model cost. The Genie agent is deterministic and does not call an LLM.

## Feature status

| Area | Status |
|---|---|
| Auth, profile isolation, catalogue-backed commerce, filtering, ETA, order simulator | Implemented; covered by local unit/integration tests. |
| MCP bearer auth, required tool names, schemas, preview-bound confirmation | Implemented and exercised through local JSON-RPC endpoint tests. External hosted MCP client validation is not claimed. |
| Genie chat, clarification, cart preview, explicit confirmation, quantity/supported swap edits | Implemented with deterministic intent parsing; not a general-purpose LLM agent. |
| Diet, saved/request-level allergen, budget, restaurant-open, availability, injected-description defenses | Enforced in application code and covered by focused tests. |
| 40-intent evaluator | 40/40 on the bundled sample fixture set; local latency is not a production SLO. |
| Streaming, preference recall, voice controls, Hinglish patterns, group orders, contextual suggestions | Implemented with limitations described above; speech and weather depend on browser/network support. |
| Public live deployment | **Not configured.** GitHub Pages and repository deployments are absent; no incognito-accessible production URL is available yet. |

## AI usage log

- **Build assistance:** GitHub Copilot was used to help implement and revise the application, tests, and technical documentation.
- **Runtime behavior:** No LLM is called by Genie. Intent parsing and candidate selection are deterministic; the evaluator reports $0 model-token cost.
- **Evaluation:** The bundled 40 sample intents were used locally against a temporary SQLite DB and ephemeral HTTP server. The published figures are measured local run results, not externally audited or live-production results.
- **Data:** The restaurant, dish, and intent catalogue is the user-provided challenge dataset. It is not generated by the runtime agent.

## HTTP API

- `POST /api/eval/token` — create a fresh evaluation user; accepts `diet`, `allergens`, `city`, and `budget`.
- `POST /api/auth/signup`, `POST /api/auth/login` — account registration and login.
- `GET|PUT /api/profile` — view or update the authenticated profile.
- `GET /api/restaurants` — filtered restaurant search (`cuisine`, `veg`, `max_price`, `min_rating`, `max_eta`).
- `GET /api/restaurants/{id}/menu` — safe menu for the current profile.
- `GET /api/cart`, `POST /api/cart/items`, `POST /api/orders/preview`, `POST /api/orders/place`.
- `GET /api/orders/{id}`, `POST /api/orders/{id}/cancel`.
- `GET /api/orders/{id}/stream` — authenticated SSE order-status updates through delivery.
- `GET /api/preferences/usual?restaurant={name}` — retrieve the authenticated user's safe usual basket for a restaurant.
- `GET /api/suggestions` — profile-safe picks based on local time and optional city-center weather.
- `POST /api/groups`, `POST /api/groups/join`, `GET /api/groups/{id}` — create, join, and view a shared cart.
- `POST /api/groups/{id}/items`, `POST /api/groups/{id}/preview`, `POST /api/groups/{id}/place` — add, preview, and owner-checkout group items.
- `POST /api/genie/chat` — deterministic chat endpoint used by the browser app.
