# Remaining risks

- No tenant isolation: do not onboard a second organization until Stage 3 tenant context/RLS work is complete.
- SQLite/Supabase split persistence remains; async sync failures remain a separate high-priority architecture issue from Stage 1.
- JWT is still held in browser localStorage; moving to an httpOnly-cookie or equivalent hardened session design is future work.
- Rate limits are per-process, not globally coordinated. Configure edge/shared limits for multiple instances.
- Upload filters are not antivirus or deep file inspection. Add private quarantine/scanning for untrusted documents.
- Production RLS, storage ACLs, headers/WAF, backup restore, secrets manager and deployed CORS values require operator verification.
- The existing custom suite has no full HTTP integration harness; add one without changing production data before public launch.
