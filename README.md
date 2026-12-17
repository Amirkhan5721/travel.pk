# Travel.pk Flight Booking Assessment

A runnable synthetic flight-hold, payment, ticket-issuance and cancellation service. It uses Express, EJS, MySQL and Node.js built-ins for cryptographic operations. All flight, passenger and payment-provider data in this project is fictional; no real airline, payment service or customer is contacted.

## Technology

- Node.js 20+, CommonJS JavaScript
- Express 4 and EJS
- MySQL 8 with `mysql2`
- `dotenv`
- `node:test` and Node's `crypto`

## Install and run

1. Install Node.js 20+ and MySQL 8. Create a local MySQL account that can create a database.
2. From this folder, install dependencies and create environment settings:

   ```sh
   npm install
   cp .env.example .env
   ```

   In PowerShell, use `Copy-Item .env.example .env`. Change the development token and secret values in `.env`; do not commit it. The application refuses to start if either secret is blank.
3. Set `DB_HOST`, `DB_PORT`, `DB_USER`, and `DB_PASSWORD` for your local MySQL instance. `DB_NAME` must remain `travel_pk` to match the supplied schema.
4. Initialize the database, tables and six synthetic flight offers:

   ```sh
   npm run db:init
   ```

   This executes `database/schema.sql`. It creates `travel_pk` automatically and uses `INSERT IGNORE` for repeat-safe seeds; rerunning it does not reset seat inventory.
5. Start the server:

   ```sh
   npm start
   ```

   Open `http://localhost:3000`. `npm start` is the one-command run step after the one-time setup above. For development, `npm run dev` restarts on file changes.

Tests need no running MySQL server:

```sh
npm test
```

The tests use an in-memory implementation of the store contract for booking concurrency/state tests; the seed test inspects the actual SQL seed. They do not claim to verify MySQL engine behavior or execute integration tests against a live database.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | Runtime environment |
| `PORT` | HTTP port (default `3000`) |
| `BASE_URL` | Public base URL used by the PSP stub to call the webhook |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` | MySQL connection settings |
| `DB_NAME` | Must be `travel_pk` for this schema |
| `PARTNER_ID` | Partner identity seeded into the local database |
| `PARTNER_API_TOKEN` | Partner bearer token; only its SHA-256 hash is stored |
| `PSP_WEBHOOK_SECRET` | Local HMAC secret for PSP stub callbacks |
| `PSP_SUCCESS_RATE` | Success probability from `0` to `1` (default `0.85`) |
| `PSP_DUPLICATE_WEBHOOK_RATE` | Probability of a duplicate webhook (default `0.1`) |
| `AIRLINE_MODE` | `normal`, `slow`, `timeout` or `flaky`; slow/timeout take six seconds |
| `AIRLINE_FAILURE_RATE` | Failure probability when `AIRLINE_MODE=flaky` |
| `AIRLINE_TIMEOUT_MS` | Backend airline request timeout (default `3000`) |
| `HOLD_TTL_MINUTES` | Hold period (default `20`) |

Use long random values for the local partner token and webhook secret. The example values are placeholders, not production credentials. The app registers/revokes the configured partner token hash at startup and grants the demo partner `holds:create` and `payments:create`.

## Booking states

See [STATES.md](./STATES.md) for all legal state transitions, database side effects and race/failure behavior.

## HTTP API

All JSON API errors have `{ "error": "...", "code": "..." }`. Partner endpoints require `Authorization: Bearer <PARTNER_API_TOKEN>`. Customer booking read/cancel endpoints require `X-Customer-Token`, returned when a hold is created. A customer token is random, stored only as a SHA-256 hash, valid for 24 hours, and scoped to exactly one booking. A token/booking mismatch intentionally returns 404.

### `POST /api/holds`

Partner scope: `holds:create`. Creates one traveler booking and atomically reserves one seat. The offer price and fare rules are snapshotted. The customer should review the returned fare, rules and expiry before proceeding.

Request:

```http
POST /api/holds
Authorization: Bearer local-demo-token
Content-Type: application/json

{
  "offerId": "offer-lhe-khi-001",
  "passenger": {
    "name": "Amina Example",
    "email": "amina@example.test",
    "phone": "+92 300 1234567"
  }
}
```

`201 Created` response (reference and token are generated per request):

```json
{
  "id": "46f9171e-1862-4c54-8813-5c0baac90001",
  "holdReference": "TPK-A1B2C3",
  "state": "HELD",
  "amountPaisa": 3465000,
  "offer": {
    "flightNumber": "PK-302",
    "origin": "LHE",
    "destination": "KHI",
    "baseFarePaisa": 2850000,
    "taxesPaisa": 615000,
    "fareRules": {
      "refundable": true,
      "cancellation_fee_paisa": 500000,
      "changes": "Changes allowed with fee before departure",
      "baggage": "20 kg checked baggage"
    }
  },
  "expiresAt": "2026-12-15T10:20:00.000Z",
  "customerToken": "<opaque-secret-returned-once>"
}
```

The API also returns the full offer snapshot, including departure and arrival times. Prices in the API are integer paisa (PKR 34,650.00 is `3465000` paisa).

### `POST /api/payments`

Partner scope: `payments:create`. Requires an `Idempotency-Key` of 8–128 characters. Replaying a matching request returns the original payment identifier; the same key with a different JSON body returns `409 IDEMPOTENCY_CONFLICT`. PSP acceptance is asynchronous and returns HTTP `202`.

```http
POST /api/payments
Authorization: Bearer local-demo-token
Idempotency-Key: booking-46f9171e-pay-01
Content-Type: application/json

{ "holdReference": "TPK-A1B2C3" }
```

```json
{
  "paymentId": "31a9cb0a-98d1-426f-a95a-c1254e441112",
  "providerReference": "PSP-...",
  "holdReference": "TPK-A1B2C3",
  "amountPaisa": 3465000,
  "status": "pending",
  "replayed": false
}
```

### `POST /api/webhooks/psp`

Called by the local PSP stub. The request body includes `eventId`, `providerReference`, `status` (`succeeded` or `failed`) and `amountPaisa`. It is signed over the exact raw body as HMAC-SHA256 of `<timestamp>.<rawBody>`, sent in `X-PSP-Timestamp` (Unix seconds) and `X-PSP-Signature` (hex). Signatures use constant-time comparison and timestamps older/newer than five minutes are rejected. Duplicate callbacks are acknowledged without repeating ticket issuance.

### `GET /api/bookings/:id`

Requires `X-Customer-Token`. Returns the booking state, snapshotted itinerary/fare rules, payment status and PNR (when issued). Missing, expired or cross-booking tokens receive `404 BOOKING_NOT_FOUND`.

### `POST /api/bookings/:id/cancel`

Requires `X-Customer-Token`. An unpaid hold is cancelled and its seat released. Cancellation during a pending payment marks the booking cancelled; a later successful payment is fully refunded and cannot trigger issuance. For a settled payment, refundable fares use the snapshotted cancellation fee; non-refundable fares return zero. The refund is capped at the collected amount and uniquely recorded per payment.

## PSP and airline stubs

- The PSP is local-only, accepts a charge with `202`, randomly succeeds/fails, then posts a signed webhook after a random delay of 0–2 seconds. It may deliver a duplicate event. Refund calls are simulated and idempotent while the process is running.
- The airline generates a synthetic PNR. `AIRLINE_MODE=slow` or `timeout` takes six seconds while the backend request times out after three seconds by default. A reconciliation worker retries with `airline:<booking-id>` as its idempotency key; a successful repeat returns the original PNR. `AIRLINE_MODE=flaky` can fail transiently.
- The worker periodically expires holds, retries pending issuance, and completes pending refunds. Provider-stub state itself is in process memory, not a durable external system.

## Security decisions and data captured

- Partner and customer bearer secrets are never persisted in plaintext. Customer tokens are high-entropy random values and customer access is booking-scoped.
- Amounts are integer paisa (MySQL `BIGINT`); decimal supplier amounts go through a strict string-to-integer converter.
- No card data, passport number, real PSP credentials or actual airline API calls are collected.
- The hold form captures one lead traveler name, email and phone. A production airline workflow may need additional passenger/document data, but this assessment does not invent a legal basis or collect it.
- The PSP webhook is authenticated by timestamped HMAC. Idempotency rows, payment rows, refund uniqueness and row locks protect critical state changes.
- This is a demo, not a production security review. HTTPS, CSRF protections for all browser actions, secrets management, rate limiting, PII retention/deletion controls and operational audit logging need production design.

## Public-page research and capture recommendations

Public pages reviewed for this assessment:

- [Travel.pk homepage](https://travel.pk/): observed copy says compare departure time, connections and total duration; inspect baggage/change/cancellation conditions; review passenger names, itinerary, price and payment method before confirming; it presents PKR pricing and booking support.
- [Flight search page](https://travel.pk/air/search/): observed text describes comparing prices and times and says not every airline is enabled for every account/market.
- [Privacy policy](https://travel.pk/privacy-policy/): observed categories include name, email, phone, passport information, travel preferences and payment information; it describes sharing information with travel-service providers. This is a description of published copy, not a finding about actual implementation.
- The guessed public [terms-and-conditions URL](https://travel.pk/terms-and-conditions/) returned 404 during this review; no terms were inferred from that failure.

**Not legal advice:** the pages do not establish which exact fields or disclosures legally make a hold binding, nor do they prove that every route/supplier behaves identically. No jurisdiction-specific legal requirement is asserted here. Before treating a hold as legally binding, the product/legal owner should confirm the applicable terms and the consent/acceptance moment. As an engineering record, this demo captures lead-traveler name/contact, exact itinerary, base fare, taxes/total, currency, baggage, refund/change rules and fee, hold expiry, and current availability before payment; a production flow should additionally show supplier/source, fare-change limitations, payment/refund timing and any required acceptance text as verified by counsel and the supplier contract.

This was a scoped public-page review, not a 20-minute legal or regulatory audit. No private data, credentials or real APIs were used.

## Design trade-offs and limitations

- The service uses a focused MySQL repository and a test-only in-memory contract implementation rather than an ORM. MySQL concurrency behavior still needs live-engine integration tests before production.
- Holds are for one traveler/seat per booking. There is no multi-passenger selection, user account, schedule search or airline inventory refresh.
- Expired inventory is reclaimed by a periodic worker and before listing, holding or paying. A process outage pauses reclamation until restart; a durable scheduled worker/outbox is needed for production.
- The local PSP refunds synchronously and the airline stub's idempotency cache is process-local. Database records permit reconciliation, but a real provider must guarantee durable idempotency and refund status lookup.
- Airline cancellation/void is not modeled. Refund calculations use the captured synthetic fare rule, with no airline-specific tax, service-fee, no-show or partial-refund logic. A cancellation after ticketing therefore cannot represent a real airline void/refund workflow.
- This demo intentionally does not collect passport data or card details.

### What breaks first at 50 bookings/minute on one VPS?

Likely first constraints are the single MySQL instance and its connection/lock contention, especially around repeated seat-row updates and synchronous transaction paths. The current ten-connection pool, process-local reconciliation worker, single Node process and PSP/airline callbacks also have no horizontal coordination or durable queue. Slow external callbacks could consume request capacity; indexes, query latency, lock waits and retry storms would be the first metrics to watch. Fifty bookings per minute is not a tested capacity claim.

### Production improvements

Run MySQL with backups, migrations, monitoring and transaction/deadlock retry policy; introduce a transactional outbox and durable queue for PSP events, refunds and issuance; enforce provider idempotency and webhook replay protections; add a proper supplier inventory/fare refresh; store immutable consent and quote snapshots; apply PII encryption, retention and deletion; add browser CSRF protection, rate limits, structured audit/metrics/tracing; and run concurrency/integration/load tests against the selected MySQL version and real provider contracts.

## Clarification questions for TechAbout

1. At what exact point is a hold a binding customer commitment, and what terms/acceptance record must be shown before that point?
2. Which supplier owns the authoritative fare/tax breakdown, baggage and cancellation policy, and how should fare changes between quote, hold and ticketing be handled?
3. What are the required payment settlement, late-payment refund, ticketing retry and post-ticket cancellation/void SLAs, including responsibility for fees and failed refunds?
