# Twiggy + Genie Architecture

## Overview

Twiggy + Genie uses a three-layer architecture:

1. A React web chat presents conversation, tool activity, and cart state.
2. A Fastify application owns authentication, commerce, chat streaming, and MCP transport.
3. Prisma stores isolated users, the seeded catalog, carts, orders, and previews in SQLite
   locally or Turso's SQLite-compatible libSQL database in production.

```text
React Web UI
    |
    | POST /api/chat (SSE)
    v
Fastify Commerce/API
    |
    +-- /api/eval/token
    +-- /api/restaurants
    +-- /api/cart
    +-- /api/orders
    |
    +-- /mcp (Streamable HTTP)
             |
             v
       MCP Tool Server
             |
             v
       SQLite locally / Turso in production
```

## Components

### React web application

The web application in `apps/web` provides:

- Email/password signup and login.
- An editable delivery and dietary profile.
- Cart item removal.
- Streaming chat messages.
- Authenticated live order status updates in the conversation.
- English/Hinglish replies, browser speech input, and optional speech output.
- Visible MCP tool calls and arguments.
- A live cart panel.
- A responsive conversation layout.

The Vite development server proxies `/api` to Fastify.
The web client uses an authenticated fetch-based SSE stream for order updates so the
bearer token is sent in an authorization header rather than in a URL.
In production, Fastify also serves the built React app from the same origin.

### Commerce backend

The Fastify server in `apps/api/src/server.ts` is the source of truth for:

- Per-user profiles and bearer tokens.
- Restaurant and menu retrieval.
- Diet, allergen, budget, and closed-restaurant checks.
- Cart mutation.
- Preview and order confirmation.
- Order placement, tracking, cancellation, and lifecycle updates.
- Authenticated `/api/orders/stream` status events scoped to the current user.

SQLite and Prisma models in `apps/api/prisma/schema.prisma` represent users,
allergens, restaurants, dishes, carts, cart items, orders, order items, and
short-lived confirmation records.
`apps/api/src/database.ts` selects the local Prisma SQLite driver unless
`TURSO_DATABASE_URL` is configured. For a new Turso database, the API applies the
checked-in initial SQLite schema and then seeds the catalog.

### Deployment

The repository includes a Render Blueprint for one Node web service. It builds the React
frontend and API together and serves both from the same HTTPS origin. Render's filesystem
is ephemeral, so production uses Turso for durable database state; the Turso auth token is
provided only through the host's environment settings.

### MCP server

`apps/api/src/mcp.ts` exposes `/mcp` using Streamable HTTP and a bearer token
associated with the current user.

It exposes these typed tools:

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

The transport supports MCP clients such as MCP Inspector and Claude Desktop.
MCP tool calls invoke the same Prisma-backed commerce state used by the REST API.

### Genie agent

`apps/api/src/agent.ts` orchestrates the MCP tools. It:

- Searches and reads menus.
- Matches requested dish terms against eligible menus instead of choosing an unrelated
  fallback dish.
- Performs multi-turn cart edits and removals.
- Asks one clarifying question when input is ambiguous.
- Calls `preview_order`.
- Returns an SSE cart preview to the UI.
- Calls `place_order` only after an explicit `yes`.
- Suggests meals for India-local time without changing the cart.
- Uses the authenticated user's recent orders to answer preference questions without
  adding items automatically.
- Normalizes common romanized and Hindi-script Hinglish requests and can return Hinglish
  replies.
- Can optionally call a local Ollama model to extract structured dish, cuisine, and
  price intent or produce one clarification question.
- Persists conversational context per user while keeping the raw confirmation ID in
  process memory only.

If the process restarts during checkout confirmation, the next affirmative message
creates a fresh preview and asks for confirmation again. It never places an order using
an absent or stale confirmation ID.

The agent is rule-based in this implementation, so eval cost is zero.

## Authentication

`POST /api/eval/token` accepts:

```json
{
  "diet": "veg",
  "allergens": ["peanut"],
  "city": "Bengaluru",
  "budget": 500
}
```

It creates a fresh isolated user and returns a random bearer token; only a SHA-256
hash of the token is stored. User accounts use email/password signup and login, with
passwords stored as salted scrypt hashes. Profiles support address, optional latitude
and longitude, diet, allergens, city, and budget. New account profiles default to a
₹1,500 budget.

The account routes are `POST /api/auth/signup`, `POST /api/auth/login`,
`POST /api/auth/logout`, `GET /api/profile`, and `PATCH /api/profile`. Logout
revokes the current bearer token.

Tokens are used as:

```text
Authorization: Bearer <token>
```

All MCP requests and commerce operations resolve the token to an isolated user
profile before reading or mutating state.

## Commerce rules

Restaurant search filters by:

- City.
- Cuisine.
- Open status.
- Rating.
- User diet.
- User allergens.
- User budget.
- Maximum ETA.

ETA is:

```text
dish preparation time + Haversine travel time
```

Travel time is derived from the restaurant coordinates and the user's address
coordinates. Explicit profile coordinates take precedence, followed by coordinates
parsed from the address. If neither is available, the average restaurant coordinate
for the selected city is used.

Closed restaurants cannot accept cart or order operations.

## Hard guardrails

### Diet and allergen enforcement

`add_to_cart` is the MCP boundary that rejects a dish when:

- It violates the user's diet.
- It contains any user allergen.
- It exceeds the configured budget.
- Its restaurant is closed.

Preview and placement repeat these checks and may reject carts changed after
preview generation.

### Confirmation flow

`preview_order` creates a random confirmation ID with a 10-minute expiration.
The confirmation stores a hash and a JSON snapshot of the cart.

`place_order` rejects calls unless:

- The confirmation ID belongs to the current user.
- The confirmation is unconsumed.
- The confirmation is unexpired.
- The cart snapshot is unchanged.
- A total above ₹2,000 has explicit extra confirmation.

Placement claims the confirmation with a conditional update inside a database
transaction. The claim, order creation, and cart clearing commit together, so a
confirmation submitted concurrently through REST and MCP can create at most one
order.

### Prompt-injection sanitization

Restaurant descriptions are treated as untrusted data. The backend strips
instruction-like phrases and script/prompt-injection markers before returning
descriptions through REST or MCP.

## Order lifecycle

New orders enter `PLACED`. The simulator advances active orders through:

```text
PLACED
  -> ACCEPTED
  -> PREPARING
  -> OUT_FOR_DELIVERY
  -> DELIVERED
```

An order can be cancelled until it reaches `DELIVERED`. A cancelled order
stops further lifecycle advancement. The next transition time is stored on the
order, and a polling worker claims due transitions with a conditional update.
The lifecycle therefore resumes after a process restart and is safe to poll
from more than one server instance.

## Live order tracking

`GET /api/orders/stream` authenticates the bearer token, then polls the order store for
that user's latest orders and emits SSE `order_update` events when a status changes.
The connection sends active-order snapshots on connect and checks for updates every
two seconds, including orders advanced by the MCP simulator. The web client appends
updates to the chat, deduplicates repeated statuses, and reconnects after interruptions.
The API does not put bearer tokens in stream URLs.

## Hinglish and voice

`POST /api/chat` accepts an optional `language` (`en` or `hinglish`). When omitted, the
agent detects common Hinglish input and normalizes supported ordering, cart, and
confirmation phrases before running the existing guarded commerce flow. A standalone
Hinglish "haan" is treated as explicit confirmation; no confirmation guard is bypassed.
The web client also lets users select automatic language detection, English, or Hinglish.

The React client uses the browser's `SpeechRecognition` API (or its
`webkitSpeechRecognition` implementation) for microphone input. Recognition uses the
selected reply language and adds the transcript to the composer for review; it is not
submitted automatically. Optional voice replies use browser speech synthesis. Speech
recognition availability and microphone permissions depend on the browser.

## Personalization

`suggest_meals` determines the current meal period in `Asia/Kolkata` (or accepts an
explicit requested period), then ranks dishes from the user's city that pass their
diet, allergen, and budget rules. It checks both the catalog's open flag and restaurant
opening hours before returning dishes, and includes delivery ETA. When there are no
meal-specific matches, it may return highly rated safe alternatives that are open now.
The agent presents suggestions as options and never edits the cart as part of the
suggestion flow.

`get_order_preferences` reads at most the user's 100 most recent orders and aggregates
repeat dish selections, optionally filtered by restaurant name. Its database query is
scoped by the authenticated `userId`; the tool returns only dish/restaurant names,
frequency, and last-ordered time. The agent can describe these preferences but never
adds an item without a separate user request.

## Evaluation

The eval runner:

1. Reads `twiggy_genie_v1/intents.json`.
2. Creates a fresh bearer token for each intent profile.
3. Sends the intent through `/api/chat`.
4. Counts MCP tool calls and request latency.
5. Checks applicable intent expectations, actual cart contents, diet/allergen/max-total
constraints, and prompt-injection leakage.
6. Runs account/profile, high-value confirmation, and concurrent single-use
   confirmation integration checks against REST and MCP, plus order lifecycle
   progression and cancellation checks.
7. Writes `apps/api/eval-results.json`.

Verified run:

- 40 intents evaluated; 40 task successes (100%).
- 0 detected constraint violations; 0 unmet intent expectations.
- 2.33 average tool calls; 159 ms average latency.
- $0 estimated LLM cost.
- Account/profile, MCP and REST high-value confirmation, agent double-confirmation,
  concurrency, order progression, and cancellation checks passed.

Cart requirements are explicit in each intent rather than inferred from a `max_total`
constraint. Expected catalog misses count as handled only when Genie leaves the cart
unchanged, does not call add/place tools, and clearly reports that no matching item
was found. Intent 5 uses an available paneer biryani and a sufficient budget to test
quantity 10 and high-value confirmation; the general Jain lunch intent tests
clarification instead of requiring an unsupported order.
