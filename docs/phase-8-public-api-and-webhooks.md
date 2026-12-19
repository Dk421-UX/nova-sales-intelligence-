# VIYAAN AI — Public API v1 & Outbound Webhooks Reference

All `/api/v1/*` endpoints are strictly tenant-scoped, rate-limited, and audited.

## 1. Authentication

Every `/api/v1/*` endpoint accepts **either**:

- **Tenant API Key** (recommended for server-to-server integrations):
  - Header: `X-API-Key: vyk_<token>` or `Authorization: ApiKey vyk_<token>`
  - Keys are 256-bit random values stored strictly as SHA-256 hashes.
  - Manage keys (create, rotate, revoke) via `GET/POST/DELETE /api/v1/api-keys` (or `/api/v1/communications/api-keys`) as an Organization Admin.
- **Authenticated Staff JWT** (`Authorization: Bearer <jwt>` + `X-Organization-Id: <orgId>`).

## 2. Available API Key Scopes

| Scope | Grants Access To |
|---|---|
| `customers:read` | `GET /api/v1/customers`, `GET /api/v1/purchases`, `GET /api/v1/relationship-spaces` |
| `catalog:read` | `GET /api/v1/catalog` |
| `campaigns:read` | `GET /api/v1/campaigns` |
| `analytics:read` | `GET /api/v1/insights/pulse` |
| `comm:send` | `POST /api/v1/communications/send`, `POST /api/v1/communications/messages/:id/cancel` |
| `comm:read` | `GET /api/v1/communications/messages`, `GET /api/v1/communications/messages/:id` |
| `comm:providers` | `GET /api/v1/communications/providers` |
| `comm:analytics` | `GET /api/v1/communications/analytics` |
| `notifications:write` | Notification APIs under `/api/v1/notifications` |
| `webhooks:manage` | `GET/POST/PATCH/DELETE /api/v1/webhooks/*` |

## 3. Core Endpoints

| Method | Path | Required Scope | Description |
|---|---|---|---|
| `GET` | `/api/v1/customers?limit=25&offset=0&search=` | `customers:read` | Paginated tenant customer list |
| `GET` | `/api/v1/catalog?limit=25&offset=0&status=` | `catalog:read` | Universal products/projects & items |
| `GET` | `/api/v1/purchases?customerId=&limit=25&offset=0` | `customers:read` | Paginated purchase history |
| `GET` | `/api/v1/relationship-spaces?limit=25&offset=0` | `customers:read` | Relationship Space metadata (never exposes tokens/hashes) |
| `GET` | `/api/v1/campaigns?search=&status=&includeArchived=` | `campaigns:read` | Managed campaign list (soft-deleted excluded) |
| `GET` | `/api/v1/insights/pulse?from=&to=` | `analytics:read` | Universal Business Pulse & proactive attention board |
| `POST` | `/api/v1/communications/send` | `comm:send` | Enqueue transactional/campaign message with idempotency |
| `GET` | `/api/v1/communications/messages/:id` | `comm:read` | Inspect message delivery status and event trail |
| `GET` | `/api/v1/onboarding/status` | Staff `org:read` | Persistent 10-step company setup progress |
| `PATCH` | `/api/v1/onboarding/steps/:stepKey` | Staff `org:manage` | Mark step `COMPLETED`, `SKIPPED` (optional only), or `PENDING` |
| `GET` | `/api/v1/operations/status` | Staff `org:manage` | Live workspace health, queue counts, alerts (zero secrets/PII) |

### Consistent Error Format

```json
{
  "error": {
    "code": "API_KEY_SCOPE_DENIED",
    "message": "This API key does not have permission for the requested scope."
  }
}
```

## 4. Outbound Webhooks

- `POST /api/v1/webhooks` — Register an HTTPS webhook endpoint (private/loopback IPs are blocked for SSRF protection). Returns `signingSecret` (`whsec_...`) **once**.
- `PATCH /api/v1/webhooks/:endpointId` — Set status (`ACTIVE`, `PAUSED`, `DISABLED`).
- `POST /api/v1/webhooks/:endpointId/rotate-secret` — Rotate signing secret immediately.
- `POST /api/v1/webhooks/:endpointId/test` — Dispatch a signed `webhook.test` event.
- `GET /api/v1/webhooks/:endpointId/deliveries` — Inspect delivery attempts, HTTP status, retry schedule, and dead-letter status.
- `DELETE /api/v1/webhooks/:endpointId` — Remove endpoint.

### Verifying Webhook Signatures

Every request includes:
- `X-Viyaan-Event`: Event type (e.g. `customer.created`, `purchase.recorded`, `webhook.test`)
- `X-Viyaan-Event-Id`: Unique event ID for idempotent processing
- `X-Viyaan-Signature-256`: `t=<unix_seconds>,v1=<hmac_sha256_hex>`

Compute `HMAC-SHA256(signingSecret, "${t}.${rawRequestBody}")` and compare using a constant-time equality check. Reject timestamps older than 5 minutes. Sensitive credential fields are stripped automatically before dispatch.
