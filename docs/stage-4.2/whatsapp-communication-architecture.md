# Stage 4.2 — Communication & Official WhatsApp Business Platform Architecture

> **Implementation Status:** **DESIGNED & SPECIFIED (Planned for Next Increment — Not Yet Dispatched in Runtime)**  
> This document defines the complete, provider-independent communication architecture and official WhatsApp Business Platform integration contract built directly on top of the Stage 4.2 Customer Master (`customers`, `customer_contacts`, `customer_purchases`, `source_provenance`). No unofficial WhatsApp Web automation, scraping, or restriction bypasses are permitted.

---

## 1. Architectural Principles

1. **Provider-Independent Core**: Business workflows (audiences, segmentation, consent, opt-out, frequency caps, quiet hours, approvals, campaign scheduling, cost estimation, and audit logs) live behind a clean `CommunicationProviderAdapter` interface. The official Meta WhatsApp Cloud API (WhatsApp Business Platform) is the first concrete adapter; SMS, Email (SMTP/Resend/SES), and future channels plug into the same contract.
2. **Fail-Closed Communication Safety Engine**: Every outbound message must pass a deterministic pre-flight Safety Engine check before dispatch. Any missing consent, active opt-out, unapproved template, frequency cap breach, quiet-hour violation, or budget overrun blocks dispatch and logs a structured safety rejection reason.
3. **Consent Is Never Assumed**: Having a customer's phone number, enquiry, or past purchase history does **not** establish marketing consent. Consent must be explicitly recorded with purpose, source, timestamp, and revocability.
4. **Idempotent, Durable Dispatch**: Every campaign recipient row has a deterministic `idempotency_key` (`org_id:campaign_id:customer_id:contact_id:template_version`). Worker retries must never send duplicate messages.
5. **Tenant-Isolated & RLS-Protected**: All communication tables carry `organization_id UUID NOT NULL REFERENCES organizations(id)`, `ENABLE ROW LEVEL SECURITY`, and `FORCE ROW LEVEL SECURITY`, with grants restricted to `nova_app` and `nova_worker`.
6. **Transparent Messaging Economics**: WhatsApp Business Platform conversation/template fees are explicitly modeled in a pre-launch Cost Estimator and checked against per-organization campaign budgets. Messaging is never assumed to be free.

---

## 2. Target Database Schema (Planned Migration `0007_communication_safety_engine.sql`)

All tables below are organization-scoped (`organization_id UUID NOT NULL`) with `ENABLE` + `FORCE ROW LEVEL SECURITY`:

| Table | Purpose | Key Columns |
|---|---|---|
| `customer_consents` | Auditable opt-in / opt-out ledger per customer, channel, and purpose | `id`, `organization_id`, `customer_id`, `contact_id`, `channel` (`whatsapp`, `sms`, `email`), `purpose` (`transactional`, `service`, `marketing`), `status` (`GRANTED`, `REVOKED`, `OPTED_OUT`, `UNKNOWN`), `source`, `proof_reference`, `recorded_by_user_id`, `recorded_at`, `expires_at` |
| `communication_channel_configs` | Per-organization provider credentials reference, sender ID, rate limits, quiet hours, and monthly budget cap | `id`, `organization_id`, `channel`, `provider` (`whatsapp_cloud_api`, `smtp`), `sender_identifier`, `secret_ref` (vault/env key, never plaintext in logs), `quiet_hours_start`, `quiet_hours_end`, `timezone`, `max_messages_per_customer_7d`, `monthly_budget_minor`, `currency`, `is_active` |
| `message_templates` | Provider-approved templates (e.g., Meta WhatsApp HSM templates) with variable schema and category | `id`, `organization_id`, `channel`, `provider_template_id`, `name`, `language_code`, `category` (`MARKETING`, `UTILITY`, `AUTHENTICATION`), `body_text`, `variable_schema` (JSONB), `approval_status` (`DRAFT`, `SUBMITTED`, `APPROVED`, `REJECTED`, `PAUSED`), `estimated_unit_cost_minor` |
| `audience_segments` | Saved deterministic filter queries over `customers`, `customer_contacts`, `customer_purchases`, and `projects` | `id`, `organization_id`, `name`, `filter_definition` (JSONB), `last_evaluated_count`, `created_by_user_id` |
| `campaigns` | Campaign lifecycle, approval workflow, schedule, cost estimate, and pause/cancel controls | `id`, `organization_id`, `name`, `channel`, `purpose`, `template_id`, `segment_id`, `status` (`DRAFT`, `PENDING_APPROVAL`, `APPROVED`, `SCHEDULED`, `RUNNING`, `PAUSED`, `COMPLETED`, `CANCELLED`, `FAILED`), `scheduled_at`, `estimated_recipient_count`, `estimated_cost_minor`, `approved_by_user_id`, `approved_at`, `paused_at`, `cancelled_at` |
| `campaign_messages` | Durable, idempotent per-recipient dispatch ledger | `id`, `organization_id`, `campaign_id`, `customer_id`, `contact_id`, `destination_normalized`, `idempotency_key` (`UNIQUE`), `rendered_variables` (JSONB), `safety_status` (`ELIGIBLE`, `BLOCKED`), `safety_block_reason`, `dispatch_status` (`PENDING`, `QUEUED`, `SENT`, `DELIVERED`, `READ`, `FAILED`, `SKIPPED`), `provider_message_id`, `attempt_count`, `last_error`, `sent_at`, `delivered_at`, `read_at` |
| `communication_webhook_events` | Idempotent inbound status updates and customer replies (including STOP / opt-out keywords) | `id`, `organization_id`, `channel`, `provider_event_id` (`UNIQUE`), `provider_message_id`, `event_type` (`status`, `inbound_reply`, `opt_out`), `payload` (JSONB), `processed_at` |

---

## 3. Communication Safety Engine (Pre-Flight Validation Pipeline)

Before a campaign transitions from `APPROVED` → `RUNNING`, and again for each individual `campaign_messages` row immediately before calling the provider adapter, the **Communication Safety Engine** executes 10 mandatory checks in order:

1. **Authorization & Approval Check**: Confirm the launching user holds `communication.campaign.launch` (or `OWNER`/`ADMIN`), and that the campaign has an explicit `approved_by_user_id` distinct from draft state.
2. **Customer Consent & Purpose Check**: Verify an active `GRANTED` record in `customer_consents` for `(organization_id, customer_id, channel, purpose)`. If `status` is `UNKNOWN` or missing, **block** (`CONSENT_MISSING`).
3. **Opt-Out Check**: Verify no active `OPTED_OUT` or `REVOKED` entry exists for the customer or destination number (`CUSTOMER_OPTED_OUT`). Inbound `STOP` / `UNSUBSCRIBE` webhook replies automatically write an `OPTED_OUT` record immediately.
4. **Recipient Eligibility & Destination Validation**: Confirm `customer_contacts.normalized_value` is a valid E.164 phone number (`+91...`) and the customer is not `ARCHIVED` or `MERGED` (`INVALID_DESTINATION`).
5. **Recipient Deduplication**: Deduplicate by `(campaign_id, destination_normalized)` so a customer appearing in multiple source datasets or holding duplicate contacts receives at most one message per campaign (`DUPLICATE_RECIPIENT`).
6. **Frequency Cap Check**: Count messages sent to `(organization_id, customer_id, channel)` within the configured rolling window (e.g., `max_messages_per_customer_7d`) and block if exceeded (`FREQUENCY_CAP_EXCEEDED`).
7. **Quiet Hours Check**: Evaluate the organization's configured `timezone` and `[quiet_hours_start, quiet_hours_end]` (e.g., 21:00–09:00 local time). Defer or block non-urgent dispatches during quiet hours (`QUIET_HOURS_ACTIVE`).
8. **Approved Template Check**: For WhatsApp Business Platform messages outside the 24-hour customer service window, require `message_templates.approval_status === 'APPROVED'` and verify all required template variables resolve cleanly (`TEMPLATE_NOT_APPROVED`).
9. **Budget & Cost Estimate Check**: Compute `eligible_count * template.estimated_unit_cost_minor` and verify `current_month_spend + estimated_cost <= monthly_budget_minor` (`BUDGET_LIMIT_EXCEEDED`).
10. **Provider Rate Limit & Idempotency Check**: Acquire token-bucket allowance for the sender ID and verify `dispatch_status IN ('PENDING', 'QUEUED')` with `provider_message_id IS NULL` before calling the external API (`ALREADY_DISPATCHED` / `RATE_LIMITED`).

---

## 4. Provider Adapter Interface & Official WhatsApp Cloud API Integration

```ts
export interface CommunicationProviderAdapter {
  readonly channel: 'whatsapp' | 'sms' | 'email';
  readonly providerName: string;
  sendTemplateMessage(input: {
    idempotencyKey: string;
    senderIdentifier: string;
    destinationE164: string;
    providerTemplateId: string;
    languageCode: string;
    variables: Record<string, string>;
  }): Promise<{ providerMessageId: string; acceptedAt: string }>;
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string): boolean;
  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[];
}
```

### Official Meta WhatsApp Cloud API Requirements
- Requires a verified Meta Business Manager account, WhatsApp Business Account (WABA), registered Phone Number ID, permanent System User Access Token (stored in server secrets/vault, never in Git or frontend), and Webhook Verify Token + App Secret (`X-Hub-Signature-256` HMAC verification).
- All outbound marketing and utility campaigns must use Meta-approved templates via `POST https://graph.facebook.com/v21.0/{phone_number_id}/messages`.
- Webhook endpoint (`POST /api/webhooks/whatsapp`) verifies `X-Hub-Signature-256`, deduplicates by `provider_event_id`, updates `campaign_messages` delivery states (`SENT` → `DELIVERED` → `READ` / `FAILED`), stores inbound replies, and auto-enforces opt-out keywords (`STOP`, `OPT OUT`, `UNSUBSCRIBE`).

---

## 5. Planned Workspace UI Surface (`Communication Centre`)

When implemented in the next increment, the `Communication Centre` tab in `CrmDashboardView` will expose:
- **Overview & Safety Status**: Active channel status, monthly spend vs. budget cap, opt-in coverage %, delivery/read/reply rates.
- **Consent & Opt-Out Manager**: View/record explicit customer consent with proof/source, inspect opt-outs.
- **Template Manager**: Sync and inspect Meta-approved templates and variable mappings.
- **Audience Segments**: Filter Stage 4.2 `customers` & `customer_purchases` (e.g., by project, purchase date, verification status, consent status).
- **Campaign Builder & Safety Pre-Flight**: Select segment + template, preview personalized messages, view exact Safety Engine block breakdown (`Eligible` vs `Blocked: Missing Consent`, `Opted Out`, `Frequency Cap`), review cost estimate, submit for approval, launch, pause, or cancel.
- **Delivery Monitor & Reply Inbox**: Real-time per-recipient status table and customer reply log.
