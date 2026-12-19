# VIYAAN CONNECT — Licence & Operating Cost Analysis

**Phase:** Phase 1 — Cost Analysis  
**Honesty Principle:** Software licence cost for the VIYAAN CONNECT stack is **₹0** (100% Tier 1 permissive open-source), while cloud hosting, domain DNS, offsite encrypted backups, and external carrier messaging (WhatsApp/SMS/high-volume email) carry real, unavoidable third-party operating costs that must be budgeted transparently.

---

## 1. Software Licence Costs (Target: ₹0)

| Component | Licence | Annual Licence Cost |
|---|---|---:|
| VIYAAN AI + VIYAAN CONNECT Core (React 19, Express 5, TypeScript) | First-Party / MIT | **₹0** |
| Real-Time WebSockets (`ws`), Web Push (`web-push`), SMTP (`nodemailer`) | MIT / MIT-0 | **₹0** |
| PostgreSQL 16 | PostgreSQL License | **₹0** |
| Caddy 2 (Auto-HTTPS TLS 1.3 Reverse Proxy) | Apache 2.0 | **₹0** |
| Valkey 8 *(optional prod scale)* | BSD-3-Clause | **₹0** |
| RustFS *(optional self-hosted S3)* | Apache 2.0 | **₹0** |
| Prometheus *(optional monitoring)* | Apache 2.0 | **₹0** |
| **Total Software Licence Cost** | **Permissive OSI** | **₹0 / year** |

*(Avoids SaaS helpdesk/omnichannel tools such as Intercom, Zendesk, Freshchat, or Chatwoot Enterprise/Cloud which typically cost ₹4,000–₹40,000+ per month per organization.)*

---

## 2. Unavoidable External Operating Costs (Estimated Ranges — India / INR & USD)

### 2.1 Local Development & Staging (Today)
- **Cost:** **₹0 / month** (runs locally on Windows 11 workstation using SQLite + optional local Docker PostgreSQL; Groq free developer tier / deterministic fallback).

### 2.2 Production Tier 1 — Pilot Launch (NOVA Life Space + First ~10–30 Organizations)
| Cost Item | Recommended Option | Est. Monthly Cost (USD) | Est. Monthly Cost (INR approx.) |
|---|---|---:|---:|
| **Cloud Linux VPS (2 vCPU, 4 GB RAM, 80 GB NVMe)** | Hetzner / DigitalOcean / Linode / AWS Lightsail (Mumbai/Singapore region) | $6 – $24 / mo | ₹500 – ₹2,000 / mo |
| **Domain Name (`.in` / `.com`) + Free DNS (Cloudflare Free)** | Registrar renewal amortized | ~$1 / mo | ₹80 – ₹100 / mo |
| **TLS Certificates (HTTPS)** | Let's Encrypt via Caddy 2 | $0 | ₹0 |
| **Offsite Encrypted Backups (20–50 GB)** | Cloudflare R2 / Backblaze B2 / S3 | $0 – $2 / mo | ₹0 – ₹170 / mo |
| **Customer Portal Web Messaging & Web Push** | Native VIYAAN CONNECT (`ws` + `web-push`) | **$0 per message** | **₹0 per message** |
| **Base Infrastructure Subtotal (Tier 1)** | | **$7 – $27 / mo** | **₹580 – ₹2,270 / mo** |

### 2.3 External Third-Party Messaging & AI Charges (Variable / Tenant-Paid or Pass-Through)
| Channel / Service | Pricing Structure | Cost Strategy for VIYAAN CONNECT |
|---|---|---|
| **VIYAAN Customer Web Portal** | **$0 per message** (only VPS bandwidth) | **Primary zero-per-message channel** for ongoing customer support, document sharing, and plot updates! |
| **Transactional Email (SMTP / API)** | Brevo / Mailgun / Resend / Amazon SES ($0 free starter tier up to ~3,000–9,000 emails/mo; SES ~$0.10 per 1,000 emails) | Very low cost (~₹10 per 1,000 emails on SES) — ideal for portal magic links, notifications, and updates. |
| **Meta WhatsApp Cloud API (Official)** | Meta per-template/message pricing in India (Utility ~₹0.11–₹0.15, Marketing ~₹0.78–₹0.88 per delivered message; customer-initiated service replies within 24h window are free per Meta policy — verify current Meta rate card before launch) | Use WhatsApp selectively for high-value approved alerts & opt-in campaigns; link customers into the free Customer Web Portal for ongoing multi-message conversations. |
| **India TRAI DLT SMS** | DLT PE registration (~₹5,900/yr paid by tenant to telecom operator) + aggregator ~₹0.12–₹0.20/SMS | Optional tenant-funded channel when customer lacks internet/email. |
| **Telegram Bot API** | Free per Telegram Bot API terms | Zero per-message cost for opted-in Telegram users. |
| **Groq AI API (Optional)** | Free developer tier (rate-limited) / low pay-as-you-go token pricing for Llama 3.3 70B | Optional; deterministic fallback keeps core platform 100% functional at ₹0 AI cost. |

---

## 3. Strategic Cost Advantage of VIYAAN CONNECT
By shifting ongoing two-way conversations, document viewing, and preference management to the **native Customer Web Portal (₹0/message)** and **Email (₹0.01/message)** while keeping official **WhatsApp Cloud API** strictly for high-intent alerts and approved outreach, a real-estate company like NOVA Life Space avoids both expensive per-seat SaaS inbox licences AND excessive per-message WhatsApp fees.
