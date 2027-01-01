# Twiggy + Genie

Twiggy + Genie is an AI-native food-ordering application built with Fastify, SQLite/Prisma,
the Model Context Protocol (MCP), and React.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for component boundaries and guardrail flows.

## Prerequisites

- Windows 10 or 11
- Node.js 22 or newer
- npm 10 or newer

## Install

From the project root:

```powershell
npm install
```

## Configure the database

Local development uses SQLite. Set the Prisma database URL before database commands
and API startup:

```powershell
$env:DATABASE_URL = "file:./dev.db"
```

Create the schema:

```powershell
npm run db:push --workspace=@twiggy/api
```

This creates `apps/api/dev.db`. The API seeds the restaurant and dish catalog
automatically when it starts and the restaurant table is empty.

To reseed explicitly:

```powershell
npm run db:seed --workspace=@twiggy/api
```

## Run the application

Start the commerce API and Streamable HTTP MCP server:

```powershell
$env:DATABASE_URL = "file:./dev.db"
npm run dev:api
```

The API listens on `http://127.0.0.1:3000`.

Start the web app in a second terminal:

```powershell
npm run dev:web
```

Open `http://127.0.0.1:5173`.

## Optional local Ollama integration

The chat agent can use an Ollama model for intent parsing and ambiguous requests. Ollama
is optional: when `OLLAMA_MODEL` is not set, Genie uses the deterministic parser and no
local model is needed.

Ollama must run on the same machine as the API:

```powershell
ollama serve
ollama pull qwen3:4b
$env:OLLAMA_MODEL = "qwen3:4b"
$env:OLLAMA_BASE_URL = "http://127.0.0.1:11434"
npm run dev:api
```

The current verified local model is `qwen3:4b`. A cloud Ollama model and remote or
credential-bearing Ollama endpoints are rejected. Ollama receives only the user's
chat text and is instructed to return one structured intent. Its output can improve
dish-term extraction or produce one clarifying question, but it cannot add to a cart,
place an order, or bypass MCP/database guardrails.

For a public Render deployment, leave `OLLAMA_MODEL` unset. Render cannot reach the
Ollama process installed on a user's Windows computer. The deployed agent continues
to use the deterministic parser. To expose Ollama on another computer or server,
proxy it through a private HTTPS service and enable it explicitly; do not expose
the Ollama API anonymously or as an unauthenticated public endpoint.

## Public demo deployment

Live demo: [https://twiggy-genie-8kxe.onrender.com/](https://twiggy-genie-8kxe.onrender.com/)

The app is configured for a single Render web service with a persistent Turso database.
This keeps the Fastify API, MCP endpoint, SSE order tracking, and production-built React
UI on one origin. Local development continues to use the existing SQLite file.

1. Create a free Turso database and generate a database auth token in the Turso dashboard.
   Choose Singapore as its primary location to keep it near the Render service.
2. In Render, create a new Blueprint from
   [the public GitHub repository](https://github.com/Rebba-Charan/twiggy-genie). Render
   reads [`render.yaml`](./render.yaml) and configures the free web service.
3. Set `TURSO_DATABASE_URL` to the database URL and `TURSO_AUTH_TOKEN` to the token in
   Render's environment settings. Do not commit the token or paste it into source files.
4. Deploy the service. On first start it creates the SQLite-compatible schema in Turso
   and seeds the restaurant and dish catalog if the database is empty. The Render
   service is configured for the Singapore region and serves the frontend and API over
   HTTPS.
   Render deploys commits pushed to the GitHub `main` branch automatically.

`TURSO_DATABASE_URL` is only used when set; otherwise Prisma uses local SQLite.
`DATABASE_URL` remains the Prisma CLI/local development URL. No LLM API key is required.
Voice input uses the browser's SpeechRecognition API; HTTPS is provided by Render.

## Production security and observability

- Fastify applies security headers and a one-minute global request limit.
  Set `RATE_LIMIT_MAX` to tune the limit; the default is 180 requests per minute.
- `/health` reports process liveness and `/ready` verifies database access. `/metrics`
  reports uptime and lightweight request, chat, MCP, and Ollama counters.
- Catalog restaurant and menu responses are cached in memory for 60 seconds. The cache
  is process-local and never stores user tokens or checkout confirmations.
- `POST /api/auth/rotate` creates a new bearer token and revokes the current token.
- Chat and tracking streams are resilient to browser reconnect delays. The UI shows an
  offline banner, has a skip-link, visible keyboard focus, reduced-motion support, and
  an accessible voice composer.
- Export Turso database backups regularly from the Turso dashboard and verify the
  current schema after each deploy. Free-hosting operators should add an external uptime
  monitor for `/health` and alerting for `/ready` or elevated `/metrics` error counts.

### Free-plan and maintenance notes

- Render's free web service sleeps after 15 minutes without inbound traffic; the first
  visit after sleeping can take about a minute to wake. Free services have no uptime SLA
  and Render advises against using them for production workloads.
- Render includes 750 free web-service hours per workspace per calendar month. The quota
  is shared with other free services in the workspace.
- Render's free filesystem is temporary, so all user accounts, carts, and orders are
  stored in Turso, not on the Render instance.
- Turso's free plan currently includes 5 GB storage, 500 million row reads, and 10 million
  row writes per month. Check the provider dashboard for current limits and usage.
- To keep the demo available through **31 January 2027**, keep the Render service and
  Turso database; don't delete either. Push changes to `main` for Render to redeploy, and
  check `https://<your-render-service>.onrender.com/health` after deployments.

## Accounts and profile

The web app supports email/password signup and login. The corresponding API endpoints are:

- `POST /api/auth/signup` and `POST /api/auth/login`
- `GET /api/profile` and `PATCH /api/profile`
- `POST /api/auth/logout`

Profiles include an address, optional delivery coordinates, diet (`veg`, `eggetarian`,
`jain`, or `nonveg`), allergens, city, and budget. New accounts default to a ₹1,500
budget. Coordinates can be entered in the profile to calculate distance-based delivery
ETA; without coordinates, the service uses its city fallback.

Use the visible **Sign in** tab to return to an existing account. Account and profile
data persist in the local SQLite database or production Turso database; passwords are
stored as salted hashes, not plain text.

Use **Remove** beside a cart item, or ask Genie to remove a named item. Genie only adds
dishes matching the request and reports unavailable menu items instead of substituting
an unrelated dish. The seed catalog currently contains no naan.

## Personalized suggestions and order memory

Ask Genie **“What should I eat now?”** or **“Suggest something for lunch.”** Suggestions
use India time (`Asia/Kolkata`), and only include dishes from restaurants marked open and
currently within their opening hours. Diet, allergen, and per-dish budget rules are
applied before ranking. If no meal-specific dish is available, Genie may show popular
safe alternatives that are open now. Suggestions never change the cart.

Ask **“What’s my usual from Meghana’s?”** or **“What do I usually order?”** to see
frequent dishes derived from your 100 most recent orders. This history is scoped to the
signed-in user; Genie reports preferences and asks before adding anything. A new account
with no order history receives an explanation rather than a guessed preference.

## Live tracking, Hinglish, and voice

After signing in, Genie keeps an authenticated live connection open for your orders.
Updates such as `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, and `DELIVERED` appear in
the chat as they happen. The stream is scoped to your account and reconnects if the
connection drops. The simulator stores each order's next transition time in the
database, so pending status updates resume after an API restart.

Use **Reply language** to choose Auto-detect, English, or Hinglish. In Auto-detect,
Hinglish text requests such as **“Mujhe paneer dosa chahiye”**, **“cart dikhao”**, and
**“cart se dosa hatao”** receive Hinglish replies. Order placement still requires the
same explicit confirmation as English. Some common Hindi-script requests are also
understood.

Press **Mic** and speak; the browser's speech recognition puts the transcript in the
composer for review. Press **Stop** to finish early, or let recognition stop when you
pause. The **Reply language** setting selects English or Hindi recognition; Auto-detect
uses English recognition. Microphone access requires browser support and permission;
Chrome and Edge provide the `SpeechRecognition` API used by the mic button. **Voice
replies** remain optional and use browser speech synthesis.

## API health check

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

## Create an eval user and bearer token

```powershell
$profile = @{
  diet = "veg"
  allergens = @("peanut")
  city = "Bengaluru"
  budget = 500
} | ConvertTo-Json

$result = Invoke-RestMethod `
  -Method Post `
  -Uri "http://127.0.0.1:3000/api/eval/token" `
  -ContentType "application/json" `
  -Body $profile

$token = $result.token
```

Use the token for authenticated API and MCP requests:

```text
Authorization: Bearer <token>
```

The token represents a fresh isolated user and is required by `/mcp`.

## MCP connection

MCP endpoint:

```text
http://127.0.0.1:3000/mcp
```

Send JSON-RPC requests over Streamable HTTP with both accept types:

```text
Accept: application/json, text/event-stream
Authorization: Bearer <token>
Content-Type: application/json
```

The server exposes:

- `search_restaurants`
- `get_menu`
- `add_to_cart`
- `view_cart`
- `preview_order`
- `place_order`
- `track_order`
- `cancel_order`
- `edit_cart`
- `suggest_meals`
- `get_order_preferences`

For MCP Inspector, use the remote HTTP transport and enter the `/mcp` URL.
Configure a Bearer authorization header with a token obtained from
`POST /api/eval/token`.

`place_order` requires an unexpired `confirmation_id` returned by `preview_order`.
Orders over ₹2,000 also require explicit extra confirmation. The chat agent asks for
confirmation before ordering and requires a second “yes” for high-value orders.
The backend consumes each confirmation atomically with order creation, so concurrent
REST and MCP submissions cannot place duplicate orders. Conversation context is
persisted per user; if the API restarts while a checkout awaits confirmation, Genie
creates a fresh preview and asks again rather than reusing an old confirmation.

## Example MCP initialization

```powershell
$headers = @{
  Authorization = "Bearer $token"
  Accept = "application/json, text/event-stream"
}

$initialize = @{
  jsonrpc = "2.0"
  id = 1
  method = "initialize"
  params = @{
    protocolVersion = "2025-11-25"
    capabilities = @{}
    clientInfo = @{ name = "mcp-client"; version = "1.0" }
  }
} | ConvertTo-Json -Depth 6

Invoke-RestMethod `
  -Method Post `
  -Uri "http://127.0.0.1:3000/mcp" `
  -Headers $headers `
  -ContentType "application/json" `
  -Body $initialize
```

## Build and test

```powershell
npm run build
npm run test
npm audit
```

## Phase 5 evaluation

Start the API in one terminal:

```powershell
$env:DATABASE_URL = "file:./dev.db"
npm run dev:api
```

Run all 40 sample intents in a second terminal:

```powershell
npm run eval
```

The runner evaluates all 40 dataset intents and writes
`apps/api/eval-results.json`. The report includes task success rate,
constraint violations, average tool calls, average latency, and estimated
LLM cost (zero for the rule-based Genie agent).

Verified result:

```text
Intents evaluated: 40
Task success: 40/40
Success rate: 100%
Constraint violations: 0
Unmet expected behaviors: 0
Average tool calls: 2.33
Average latency: 159 ms
Estimated cost: $0
```

The runner checks explicit cart expectations instead of treating every `max_total`
constraint as a requirement to add an item. Catalog-miss intents pass only when the
cart stays empty, no add/place tool is called, and Genie explains that no matching
item was found. It exits non-zero on unmet expectations or constraint violations.

Intent 5 now uses a city and budget with paneer biryani available, and tests ordering
10 items above ₹2,000. The agent recognizes plural “biryanis” and requests both
confirmations before placement. The Jain lunch intent checks for clarification, while
known unavailable chicken-biryani and dessert requests verify a safe no-match reply.
The account, high-value MCP/REST, double-confirmation, concurrency, lifecycle, and
cancellation checks all pass. The machine-readable report is in `apps/api/eval-results.json`.

## Dataset

The local seed data is in `twiggy_genie_v1`:

- `restaurants.json`: 120 restaurants
- `dishes.json`: 3,000 dishes
- `intents.json`: 40 evaluation intents

Restaurant and dish IDs are preserved because MCP and API clients use values such as
`R001` and `D0001`.
