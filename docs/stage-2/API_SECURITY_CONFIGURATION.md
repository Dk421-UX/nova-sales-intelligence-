# API security configuration

Required production settings:

- `NODE_ENV=production`
- `JWT_SECRET` (32+ random characters)
- `CORS_ALLOWED_ORIGINS` (comma-separated exact HTTPS origins)
- `TRUST_PROXY=true` only when the deployment proxy correctly sets client IP forwarding headers

Optional local limiter controls: `LOGIN_RATE_LIMIT` (default 10 / 15 min/IP), `PUBLIC_RATE_LIMIT` (120 / min/IP), `AI_RATE_LIMIT` (30 / min/IP), `UPLOAD_RATE_LIMIT` (20 / min/IP). These process-local limits protect a single instance. A shared Redis/provider/edge limiter is required for coordinated limits across replicas.

CORS permits requests without an `Origin` header and explicitly configured browser origins. It permits `GET, POST, PUT, DELETE, OPTIONS` and `Content-Type, Authorization`; unknown browser origins receive a rejected CORS response. Production has no wildcard fallback.
