# VIYAAN AI — Business Setup Guide

This guide separates the functions that are already in the application from the accounts and infrastructure a business must configure before it can communicate with real customers.

## What is ready in the application

- **Data Manager:** upload supported spreadsheet data, review progress and problems, recover stalled imports, cancel an active import, download the original file, and remove eligible imports safely.
- **Safe import removal:** a deletion preview identifies affected and protected records. The service removes only provenance and records exclusively owned by the selected import; manually created, shared, and protected records remain intact.
- **Campaigns:** create, review, approve, schedule, pause, resume, cancel, and inspect campaign delivery work from the existing Campaigns workspace.
- **Customer portal and internal messaging:** the portal, shared inbox, and team chat work without WhatsApp.
- **Messaging adapters:** SMTP email, an authorised SMS gateway, Telegram Bot API, and the official WhatsApp Cloud API are separately configurable. None is enabled by default.

Local regression evidence is recorded in the engineering test suite: `npm test` completed with **603 passed, 0 failed** after the Data Manager implementation was committed. This does not prove live delivery, production deployment, or production database safety.

## Everyday use

### Import customer or business data

1. Open **Data Manager** and choose **Upload**.
2. Select an `.xlsx`, `.xls`, or `.csv` file. The system checks the file type, size, rows, columns, and values before importing.
3. Review the preview, field mapping, warnings, and invalid rows. Correct mappings before approving the import.
4. Follow **Import Progress**. If a job is genuinely stalled, use **Recover**; if it should not continue, use **Cancel**.
5. Use the import history to download the original source file or open its problem details.

### Remove imported data safely

1. In **Data Manager → Import history**, select one or more imports.
2. Choose the removal action and read the preview carefully: it lists selected imports, affected records, protected records, and dependencies.
3. Confirm only if the preview matches the intended outcome.
4. If the import contains a manually maintained customer, a record shared by another import, or a record already used elsewhere, VIYAAN AI keeps the protected record and removes only the safe provenance link.

There is deliberately no destructive “clear everything” action that silently removes operational CRM data. Administrators need the appropriate organisation permission to remove import data.

### Run a campaign

1. Open **Campaigns** and create a campaign draft.
2. Choose an approved messaging channel and an eligible audience. Contacts that are suppressed or lack the required consent are excluded.
3. Check the recipient preview and message content.
4. Submit the campaign for review; an authorised user approves it before it is scheduled or sent.
5. Use **Delivery & Activity** to review results, failures, retries, and cancellations.

Campaign execution is idempotent: retrying a worker does not intentionally send the same campaign message twice. Live delivery still requires a configured external channel.

## Required before a business goes live

### 1. Domain, server, and HTTPS

1. Register or use a business domain.
2. Point its DNS record to the production server.
3. Deploy the reviewed Docker/Caddy configuration in `deploy/viyaan-connect/` with `VIYAAN_DOMAIN` set to that domain.
4. Open `https://your-domain/` and confirm the browser shows HTTPS without a certificate warning.

### 2. Secure application and database configuration

1. On the server, copy `.env.production.example` to a private `.env.production` file. Do not commit it and do not send its contents in chat.
2. Generate unique values for `JWT_SECRET` and `COMM_CREDENTIAL_MASTER_KEY` and create separate PostgreSQL credentials for migrations and runtime traffic.
3. Set the restricted application database URL (`DATABASE_APP_URL`) for the runtime process; keep migration credentials only for migration operations.
4. Run the documented PostgreSQL backup, restore, migration, and verification procedures in `docs/viyaan-connect/VIYAAN_CONNECT_OPERATIONS_AND_PILOT_GUIDE.md` before importing real business data.

Production schema discovery, backup-restore rehearsal, a staging acceptance run, and approved production migration remain separate release gates. Local tests do not approve a production cutover.

### 3. Email (needed for real email campaigns)

1. Obtain SMTP credentials from your email provider or self-hosted mail server.
2. In VIYAAN AI, configure the organisation’s **Email SMTP** channel. The application stores tenant channel credentials in its encrypted credential vault; do not put them in frontend code.
3. Add the provider’s SPF and DKIM DNS records, then add a DMARC policy for your sending domain.
4. Use **Test SMTP Connection** and send an authorised test message to an address you control.
5. Confirm delivery, bounce handling, unsubscribe links, and suppression behaviour before sending a campaign.

### 4. SMS (only if the business needs SMS)

1. Contract an authorised SMS/SMPP or HTTP gateway provider, or operate an approved gateway such as Jasmin behind the built-in adapter boundary.
2. For India, complete TRAI/DLT registration, sender/header registration, approved message templates, consent requirements, and operator onboarding.
3. Enter the gateway settings in the organisation’s SMS channel configuration.
4. Send a consented test message to a number you control and verify delivery reporting if the provider supplies it.

Open-source gateway software does not include carrier network access or make SMS free.

### 5. Telegram (only if the business needs Telegram)

1. In Telegram, open **@BotFather**, choose `/newbot`, and create the business bot.
2. Keep the token private and enter it only in the tenant Telegram channel configuration.
3. Configure the verified webhook URL and webhook secret on the deployed domain.
4. Ask a test user to start the bot, then verify both an incoming message and an authorised outgoing reply.

Customers must initiate or otherwise authorise Telegram communication; the platform cannot message arbitrary Telegram users.

## Optional: official WhatsApp Business

1. Create or use a Meta Business account and set up the official WhatsApp Business Platform / Cloud API.
2. Obtain approved templates, customer opt-in, the phone number ID, access token, and application webhook secret.
3. Configure those values only in protected server-side channel settings.
4. Test templates, webhook signatures, delivery statuses, and rate limits with authorised test recipients.

VIYAAN AI intentionally does not use unofficial WhatsApp Web automation, QR-session scraping, browser bots, or reverse-engineered APIs. The customer portal is the independent business communication channel when WhatsApp is not configured.

## What needs your decision or setup

| Status | Item | What success looks like |
|---|---|---|
| NEEDS MY SETUP | Production host and domain | The app is reachable through HTTPS and health/readiness checks succeed. |
| NEEDS MY SETUP | Restricted PostgreSQL database and backups | A tested restore exists and production discovery/migration approvals are complete. |
| NEEDS MY SETUP | SMTP | A controlled test email delivers and bounces/suppressions are recorded. |
| OPTIONAL | SMS provider or gateway | A consented test SMS and provider delivery report are visible. |
| OPTIONAL | Telegram bot | A customer-started test conversation reaches the shared inbox. |
| OPTIONAL | Official WhatsApp Cloud API | A template-based, opted-in test message completes through Meta. |
| NOT VERIFIED | Public production deployment | Requires the controlled release, staging/UAT, and operator checks above. |

## Safety reminders

- Use individual staff accounts and organisation roles; do not share administrator passwords.
- Review an import-deletion preview before confirming it.
- Keep real credentials in the private server environment or encrypted tenant channel settings, never in source control.
- Do not send campaigns until consent, opt-out/suppression rules, and the delivery channel have been tested.
- Do not treat a local mock-adapter test as proof that an external provider will deliver production messages.

