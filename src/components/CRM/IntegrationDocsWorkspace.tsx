import React, { useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ExternalLink,
  Mail,
  MessageSquare,
  Send,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';

interface IntegrationDocsWorkspaceProps {
  initialGuide?: string;
  onOpenIntegrations?: () => void;
}

interface ProviderDocGuide {
  id: string;
  category: 'WHATSAPP' | 'EMAIL' | 'SMS' | 'TELEGRAM';
  title: string;
  registerUrl: string;
  accountRequired: string;
  credentials: string[];
  steps: string[];
  webhookPath: string;
  webhookHeader: string;
  commonErrors: Array<{ error: string; fix: string }>;
  securityNotes: string;
  limitationsAndPricing: string;
  checklist: string[];
}

const PROVIDER_GUIDES: ProviderDocGuide[] = [
  {
    id: 'meta_whatsapp',
    category: 'WHATSAPP',
    title: 'Meta WhatsApp Business Cloud API',
    registerUrl: 'https://developers.facebook.com/',
    accountRequired: 'Meta Business Portfolio + WhatsApp Business Account (WABA) + Dedicated Phone Number.',
    credentials: [
      'Phone Number ID (WhatsApp → API Setup)',
      'WhatsApp Business Account ID (WABA ID)',
      'Permanent System User Access Token (Business Settings → System Users → whatsapp_business_messaging + whatsapp_business_management)',
      'Meta App Secret (App Settings → Basic, used for X-Hub-Signature-256 webhook verification)',
    ],
    steps: [
      'Register in Meta Developers, create a Business app, and add the WhatsApp product.',
      'In Meta Business Settings → System Users, create an Admin system user, assign the WhatsApp account, and generate a non-expiring token.',
      'Open VIYAAN AI → Integrations → WhatsApp card, paste Phone Number ID, WABA ID, Access Token, and Meta App Secret, then click Save & Encrypt.',
      'Click Test Connection to verify live credentials against Meta Graph API, then click Sync Meta Templates to pull APPROVED templates.',
      'In Meta Developers → WhatsApp → Configuration, set the Callback URL to the webhook URL shown in VIYAAN AI and subscribe to messages and message_template_status_update.',
    ],
    webhookPath: '/api/webhooks/communications/meta_whatsapp',
    webhookHeader: 'X-Hub-Signature-256 (HMAC-SHA256)',
    commonErrors: [
      { error: 'HTTP 401 / OAuthException 190', fix: 'Temporary 24-hour test token expired; replace with a Permanent System User token.' },
      { error: 'Template required for marketing', fix: 'Meta blocks free-form outbound messages outside an active 24h customer reply window; select an APPROVED template.' },
      { error: 'Webhook verification failed (403)', fix: 'Ensure WHATSAPP_WEBHOOK_VERIFY_TOKEN on the server matches Meta Verify Token.' },
    ],
    securityNotes: 'Never share your Permanent System User token. Always configure Meta App Secret so VIYAAN AI validates X-Hub-Signature-256 over raw webhook bytes.',
    limitationsAndPricing: 'Service conversations initiated by customers include a monthly free allowance from Meta; business-initiated marketing and utility conversations are billed per conversation by Meta.',
    checklist: ['Meta Business Portfolio verified', 'Permanent System User token generated', 'Phone Number ID & WABA ID saved', 'Test Connection returns Verified', 'At least 1 APPROVED template synced', 'Webhook configured & subscribed'],
  },
  {
    id: 'resend',
    category: 'EMAIL',
    title: 'Email — Resend API',
    registerUrl: 'https://resend.com/',
    accountRequired: 'Resend account + owned sending domain with DNS access (SPF & DKIM).',
    credentials: ['Resend API Key (re_... from API Keys → Create API Key)', 'Verified Sender Email (e.g. updates@yourdomain.com)'],
    steps: [
      'Sign up at Resend, open Domains → Add Domain, and publish the provided SPF/DKIM DNS records.',
      'Create an API Key with Sending Access.',
      'In VIYAAN AI → Integrations → Email, choose Resend (API), enter Verified Sender Email, Sender Name, and paste the API key.',
      'Click Save & Encrypt, then click Test Connection (probes https://api.resend.com/domains live) and send a Test Email.',
    ],
    webhookPath: '/api/webhooks/communications/configurable_email',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: 'HTTP 403 domain not verified', fix: 'Complete DNS verification in Resend Domains before sending to non-account addresses.' },
      { error: 'HTTP 429 rate limit', fix: 'VIYAAN AI retries automatically with exponential backoff.' },
    ],
    securityNotes: 'Scope the Resend API key to your specific sending domain and rotate keys periodically using the Rotate field.',
    limitationsAndPricing: 'Resend free tier supports limited daily/monthly emails (typically 100/day, 3,000/month); larger campaigns require a paid Resend plan.',
    checklist: ['Domain DNS (SPF/DKIM/DMARC) verified', 'API key created & encrypted in VIYAAN AI', 'Test Connection passed', 'Test Email received cleanly'],
  },
  {
    id: 'brevo',
    category: 'EMAIL',
    title: 'Email — Brevo (formerly Sendinblue)',
    registerUrl: 'https://www.brevo.com/',
    accountRequired: 'Brevo account + verified sender email or authenticated sending domain.',
    credentials: ['Brevo API v3 Key (SMTP & API → API Keys)', 'Verified Sender Email & Sender Name'],
    steps: [
      'Create a Brevo account and verify your sending domain under Senders, Domains & Dedicated IPs.',
      'Open SMTP & API → API Keys and generate an API v3 key.',
      'In VIYAAN AI → Integrations → Email, select Brevo (API), enter Sender Email/Name and API key, then click Save & Encrypt.',
      'Click Test Connection (verifies via https://api.brevo.com/v3/account) and send a Test Email.',
    ],
    webhookPath: '/api/webhooks/communications/configurable_email',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: 'HTTP 401 unauthorized', fix: 'Ensure you pasted a Brevo API v3 key (not an SMTP key).' },
      { error: 'Unverified sender rejected', fix: 'Authenticate your domain or sender address inside Brevo.' },
    ],
    securityNotes: 'Keep Brevo transactional webhooks signed and monitor bounce/spam suppressions inside VIYAAN AI.',
    limitationsAndPricing: 'Brevo free plan includes up to ~300 emails/day; higher daily volume requires a paid plan.',
    checklist: ['Sender domain authenticated in Brevo', 'API v3 key stored encrypted', 'Test Connection returns Verified', 'Test Email delivered'],
  },
  {
    id: 'sendgrid',
    category: 'EMAIL',
    title: 'Email — SendGrid API',
    registerUrl: 'https://sendgrid.com/',
    accountRequired: 'Twilio SendGrid account + Domain Authentication or Single Sender Verification.',
    credentials: ['SendGrid API Key (SG.... with Mail Send + User Profile Read scopes)', 'Verified Sender Email'],
    steps: [
      'Register in SendGrid and authenticate your domain under Settings → Sender Authentication.',
      'Create a Restricted API Key with Mail Send enabled.',
      'In VIYAAN AI → Integrations → Email, choose SendGrid (API), fill Sender Email and API Key, click Save & Encrypt.',
      'Click Test Connection and Send Test Message to verify end-to-end submission.',
    ],
    webhookPath: '/api/webhooks/communications/configurable_email',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: 'HTTP 403 From address does not match verified Sender Identity', fix: 'Verify the exact sender address or parent domain in SendGrid.' },
    ],
    securityNotes: 'Use a Restricted API Key rather than Full Access.',
    limitationsAndPricing: 'SendGrid pricing is subscription-based after trial limits; review SendGrid plan quotas for bulk campaigns.',
    checklist: ['Domain authentication complete', 'Restricted API key saved', 'Test Connection passed', 'Test Email verified'],
  },
  {
    id: 'ses',
    category: 'EMAIL',
    title: 'Email — Amazon SES (SMTP)',
    registerUrl: 'https://aws.amazon.com/ses/',
    accountRequired: 'AWS Account with Amazon SES Verified Identity (production access requested out of SES Sandbox).',
    credentials: ['SES SMTP Host (e.g. email-smtp.ap-south-1.amazonaws.com)', 'SMTP Port (587 STARTTLS or 465 TLS)', 'SES SMTP Username & SMTP Password (generated in SES → SMTP Settings)', 'Verified Sender Email'],
    steps: [
      'In AWS SES, verify your sending domain (Easy DKIM + SPF) and request Production Access to leave the SES Sandbox.',
      'Open SES → SMTP Settings → Create SMTP Credentials to obtain your SMTP Username and Password.',
      'In VIYAAN AI → Integrations → Email, choose Amazon SES (SMTP), enter Host, Port (587), SMTP Username, Verified Sender, and paste SMTP Password.',
      'Click Save & Encrypt, then click Test Connection (performs live authenticated SMTP handshake).',
    ],
    webhookPath: '/api/webhooks/communications/configurable_email',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: '554 Message rejected: Email address is not verified', fix: 'Account is still in AWS SES Sandbox; either verify recipient or request SES Production Access.' },
      { error: '535 Authentication Credentials Invalid', fix: 'Use SES SMTP credentials (not raw IAM Access Key / Secret Key).' },
    ],
    securityNotes: 'Always use STARTTLS (587) or TLS (465). Monitor SES bounce (<5%) and complaint (<0.1%) rates closely.',
    limitationsAndPricing: 'AWS SES is pay-as-you-go (~$0.10 per 1,000 emails) with low-cost scalability; Sandbox restricts sending to verified emails only.',
    checklist: ['SES domain verified & out of Sandbox', 'SMTP credentials generated', 'Test Connection SMTP handshake passed', 'Test Email delivered'],
  },
  {
    id: 'smtp',
    category: 'EMAIL',
    title: 'Email — Custom SMTP Server',
    registerUrl: 'https://www.nodemailer.com/',
    accountRequired: 'Company mail server or workspace SMTP relay (Google Workspace SMTP Relay, Zoho Mail, Microsoft 365, etc.).',
    credentials: ['SMTP Host', 'SMTP Port (587 or 465)', 'SMTP Username', 'SMTP App Password', 'Verified Sender Address'],
    steps: [
      'Obtain SMTP host, port, username, and an App Password from your email provider.',
      'In VIYAAN AI → Integrations → Email, select Custom SMTP Server, enter connection details, and click Save & Encrypt.',
      'Click Test Connection to run an authenticated SMTP handshake (`transporter.verify()`).',
    ],
    webhookPath: '/api/webhooks/communications/configurable_email',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: '535 Username and Password not accepted', fix: 'Use a dedicated App Password if MFA is enabled on the mailbox.' },
    ],
    securityNotes: 'SMTP submission confirms acceptance by your mail server (SENT), not inbox delivery. Publish SPF, DKIM, and DMARC records.',
    limitationsAndPricing: 'Standard mailbox SMTP servers impose strict daily send limits (often 100–500/day); use Resend/Brevo/SendGrid/SES for large campaigns.',
    checklist: ['SPF/DKIM/DMARC published', 'App Password encrypted in VIYAAN AI', 'SMTP handshake verified', 'Test Email received'],
  },
  {
    id: 'twilio',
    category: 'SMS',
    title: 'SMS — Twilio Programmable Messaging',
    registerUrl: 'https://www.twilio.com/',
    accountRequired: 'Twilio account + purchased SMS-capable phone number or Messaging Service SID.',
    credentials: ['Account SID (AC...)', 'Auth Token', 'From Number (+1...) or Messaging Service SID (MG...)'],
    steps: [
      'Register in Twilio Console, copy Account SID and Auth Token, and obtain an SMS-capable From number.',
      'In VIYAAN AI → Integrations → SMS, choose Twilio Programmable SMS, enter Account SID, From Number, and Auth Token.',
      'Click Save & Encrypt, then click Test Connection (verifies Account SID + Auth Token live against Twilio API).',
      'Use Send Test Message to verify delivery to an authorized test number.',
    ],
    webhookPath: '/api/webhooks/communications/india_dlt_sms',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: 'HTTP 21608 Unverified number', fix: 'Twilio Trial accounts can only send to verified caller IDs; upgrade account for production.' },
      { error: 'India +91 SMS blocked', fix: 'India commercial SMS requires TRAI DLT registration and compliant route configuration.' },
    ],
    securityNotes: 'Rotate Twilio Auth Tokens or use scoped API keys; never commit Account SID/Auth Token to Git.',
    limitationsAndPricing: 'Twilio SMS is paid per segment (160 GSM-7 chars or 70 Unicode chars). Trial credits restrict recipients to verified numbers.',
    checklist: ['Account SID & Auth Token saved', 'From Number / Messaging Service set', 'Test Connection verified', 'Test SMS delivered'],
  },
  {
    id: 'msg91',
    category: 'SMS',
    title: 'SMS — MSG91 (India DLT Ready)',
    registerUrl: 'https://msg91.com/',
    accountRequired: 'MSG91 account + active India TRAI DLT registration (Entity ID, Header, Template ID).',
    credentials: ['MSG91 Authkey', '6-Char Approved DLT Sender ID', 'TRAI DLT Principal Entity ID (PE ID)', 'Approved Flow / DLT Template ID'],
    steps: [
      'Complete TRAI DLT registration (Jio/Airtel/Vilpower/BSNL portal) for your Entity ID, 6-char Header, and message templates, plus PE-TM binding with MSG91.',
      'Create a Flow in MSG91 matching your approved DLT Template ID and copy your Authkey.',
      'In VIYAAN AI → Integrations → SMS, select MSG91, enter 6-char Sender ID, PE ID, check PE-TM Chain Bound, paste Authkey, and click Save & Encrypt.',
      'Click Test Connection to verify the MSG91 Authkey live.',
    ],
    webhookPath: '/api/webhooks/communications/india_dlt_sms',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: 'DLT_SCRUBBED / Carrier rejection', fix: 'Ensure exact match between DLT Template wording/variables, PE ID, Sender ID, and active PE-TM chain binding.' },
    ],
    securityNotes: 'Enable IP/header controls where available and keep MSG91 Authkey strictly in the encrypted vault.',
    limitationsAndPricing: 'Paid per SMS credit in India; no unrestricted free commercial SMS route exists under TRAI regulations.',
    checklist: ['TRAI DLT PE ID & Header approved', 'PE-TM chain bound to MSG91', 'DLT Template/Flow IDs registered', 'Authkey verified in VIYAAN AI'],
  },
  {
    id: 'india_dlt',
    category: 'SMS',
    title: 'SMS — India TRAI DLT Compliance & Generic Gateway',
    registerUrl: 'https://trai.gov.in/',
    accountRequired: 'TRAI DLT Principal Entity registration + any HTTPS SMS gateway supporting PE ID & Template ID.',
    credentials: ['Gateway HTTPS Endpoint URL', 'API Key', '6-Char Approved Sender Header', 'Principal Entity ID (PE ID)'],
    steps: [
      'Register your business as a Principal Entity (PE) on an authorized Indian DLT operator portal.',
      'Register your 6-character alphanumeric Header (Sender ID) and exact message templates (Promotional / Service Explicit / Service Implicit).',
      'Bind your Principal Entity to your Telemarketer / SMS gateway (PE-TM chain binding).',
      'Enter Gateway URL, Header, PE ID, and API Key in VIYAAN AI → Integrations → SMS (Generic India TRAI DLT Gateway), save, and run Test Connection.',
    ],
    webhookPath: '/api/webhooks/communications/india_dlt_sms',
    webhookHeader: 'x-comm-signature-256',
    commonErrors: [
      { error: 'Unicode Tamil SMS splits into multiple segments', fix: 'UCS-2 Unicode SMS allows 70 chars (single) or 67 chars/segment (concatenated); watch the live segment counter in Campaign Wizard.' },
    ],
    securityNotes: 'VIYAAN AI enforces HTTPS and SSRF protection on custom gateway URLs — private/local IPs are strictly blocked.',
    limitationsAndPricing: 'TRAI DLT registration carries a statutory operator registration fee plus per-SMS gateway charges.',
    checklist: ['Principal Entity registered on DLT', '6-char Header approved', 'Templates approved & mapped', 'PE-TM chain active', 'Gateway verified'],
  },
  {
    id: 'telegram_bot',
    category: 'TELEGRAM',
    title: 'Telegram Bot API',
    registerUrl: 'https://t.me/BotFather',
    accountRequired: 'A Telegram account and a bot created through @BotFather (free).',
    credentials: ['Bot Token from @BotFather (format: 123456:ABC-DEF...)', 'Bot Username (@YourCompanyBot)', 'Webhook Secret Token (any strong random string)'],
    steps: [
      'Open Telegram, start a chat with @BotFather, send /newbot, choose a display name and username ending in "bot", and copy the Bot Token.',
      'In VIYAAN AI → Integrations → Telegram, paste the Bot Token, Bot Username, and a Webhook Secret Token, then click Save & Encrypt.',
      'Click Test Connection — VIYAAN AI runs a live Telegram getMe verification and returns your verified bot handle.',
      'Have customers open https://t.me/<YourBotUsername> and press Start (or add the bot as an admin to your company channel) to capture their authorized numeric chat_id.',
    ],
    webhookPath: '/api/webhooks/communications/telegram_bot',
    webhookHeader: 'X-Telegram-Bot-Api-Secret-Token',
    commonErrors: [
      { error: 'HTTP 403 Forbidden: bot was blocked by the user', fix: 'User blocked the bot or never clicked Start; Telegram prohibits bots from messaging phone numbers directly.' },
      { error: 'TELEGRAM_MISSING_CHAT_ID', fix: 'Provide a numeric chat_id (e.g. 123456789 or group -100...) or @channel handle where the bot is an admin.' },
    ],
    securityNotes: 'Never publish your Bot Token. If leaked, immediately run /revoke in @BotFather and rotate the token in VIYAAN AI.',
    limitationsAndPricing: 'Telegram Bot API is free (~30 messages/second broadcast ceiling). Bots can ONLY message users/groups/channels that explicitly authorized the bot.',
    checklist: ['Bot created via @BotFather', 'Bot Token saved encrypted', 'Live getMe Test Connection passed', 'Test chat_id / channel verified'],
  },
];

export const IntegrationDocsWorkspace: React.FC<IntegrationDocsWorkspaceProps> = ({
  initialGuide = 'meta_whatsapp',
  onOpenIntegrations,
}) => {
  const [selectedId, setSelectedId] = useState<string>(initialGuide);
  const [checkedItems, setCheckedItems] = useState<Record<string, boolean>>({});
  const guide = PROVIDER_GUIDES.find(g => g.id === selectedId) || PROVIDER_GUIDES[0];
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-domain';

  const catIcon = (cat: ProviderDocGuide['category']) => {
    if (cat === 'WHATSAPP') return <MessageSquare size={14} />;
    if (cat === 'EMAIL') return <Mail size={14} />;
    if (cat === 'SMS') return <Smartphone size={14} />;
    return <Send size={14} />;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%' }}>
      <div className="card" style={{ padding: '1.1rem 1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <BookOpen size={19} color="var(--brand-gold)" />
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1.15rem' }}>Integration Documentation Center</h3>
          </div>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.83rem', color: 'var(--text-muted)' }}>
            Step-by-step self-service setup manuals, exact webhook URLs, troubleshooting guides, and readiness checklists for every supported channel.
          </p>
        </div>
        {onOpenIntegrations && (
          <button type="button" className="btn btn-primary btn-sm" onClick={onOpenIntegrations}>
            Open Integration Center
          </button>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(220px, 260px) minmax(0, 1fr)', gap: '1rem', alignItems: 'start' }}>
        {/* Left Guide Navigation */}
        <nav className="card" aria-label="Provider Setup Guides" style={{ padding: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
          {PROVIDER_GUIDES.map(g => {
            const active = g.id === guide.id;
            return (
              <button
                key={g.id}
                type="button"
                onClick={() => setSelectedId(g.id)}
                style={{
                  textAlign: 'left',
                  padding: '0.55rem 0.7rem',
                  borderRadius: 6,
                  border: `1px solid ${active ? 'var(--brand-gold)' : 'transparent'}`,
                  background: active ? 'rgba(212,175,55,0.14)' : 'transparent',
                  color: active ? '#fff' : 'var(--text-secondary)',
                  fontSize: '0.8rem',
                  fontWeight: active ? 700 : 500,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  cursor: 'pointer',
                }}
              >
                <span style={{ color: active ? 'var(--brand-gold)' : 'var(--text-muted)' }}>{catIcon(g.category)}</span>
                <span>{g.title}</span>
              </button>
            );
          })}
        </nav>

        {/* Right Guide Content */}
        <article className="card" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1.05rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.85rem' }}>
            <div>
              <span style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--brand-gold)', textTransform: 'uppercase' }}>{guide.category} SETUP GUIDE</span>
              <h4 style={{ margin: '0.2rem 0 0', color: '#fff', fontSize: '1.15rem' }}>{guide.title}</h4>
            </div>
            <a href={guide.registerUrl} target="_blank" rel="noopener noreferrer" className="btn btn-outline-gold btn-sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', textDecoration: 'none' }}>
              Provider Portal <ExternalLink size={13} />
            </a>
          </div>

          <div style={{ background: 'var(--bg-surface-raised)', padding: '0.8rem 0.95rem', borderRadius: 8, fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
            <strong style={{ color: '#fff' }}>Required Provider Account:</strong> {guide.accountRequired}
          </div>

          <div>
            <h5 style={{ margin: '0 0 0.45rem', color: 'var(--brand-gold)', fontSize: '0.85rem' }}>Credentials You Will Need</h5>
            <ul style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.82rem', color: '#e2e8f0', lineHeight: 1.6 }}>
              {guide.credentials.map((c, i) => <li key={i}>{c}</li>)}
            </ul>
          </div>

          <div>
            <h5 style={{ margin: '0 0 0.45rem', color: 'var(--brand-gold)', fontSize: '0.85rem' }}>Step-by-Step Configuration</h5>
            <ol style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.82rem', color: '#e2e8f0', lineHeight: 1.65 }}>
              {guide.steps.map((s, i) => <li key={i}>{s}</li>)}
            </ol>
          </div>

          <div style={{ background: 'var(--bg-surface-raised)', padding: '0.8rem 0.95rem', borderRadius: 8, border: '1px solid var(--border-subtle)', fontSize: '0.8rem' }}>
            <div><strong style={{ color: '#fff' }}>Webhook Endpoint URL:</strong> <code style={{ color: '#7dd3fc' }}>{`${origin}${guide.webhookPath}`}</code></div>
            <div style={{ marginTop: '0.3rem' }}><strong style={{ color: '#fff' }}>Signature Verification Header:</strong> <code style={{ color: '#fcd34d' }}>{guide.webhookHeader}</code></div>
          </div>

          <div>
            <h5 style={{ margin: '0 0 0.45rem', color: '#fca5a5', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
              <AlertTriangle size={14} /> Common Errors &amp; Troubleshooting
            </h5>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              {guide.commonErrors.map((ce, i) => (
                <div key={i} style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.22)', borderRadius: 6, padding: '0.6rem 0.8rem', fontSize: '0.8rem' }}>
                  <div style={{ color: '#fca5a5', fontWeight: 700 }}>{ce.error}</div>
                  <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{ce.fix}</div>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem' }}>
            <div style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)', borderRadius: 8, padding: '0.8rem', fontSize: '0.79rem', color: '#d1fae5' }}>
              <div style={{ fontWeight: 700, marginBottom: '0.3rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                <ShieldCheck size={14} /> Security Precautions
              </div>
              {guide.securityNotes}
            </div>
            <div style={{ background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)', borderRadius: 8, padding: '0.8rem', fontSize: '0.79rem', color: '#fef3c7' }}>
              <div style={{ fontWeight: 700, marginBottom: '0.3rem' }}>Limitations &amp; Pricing Considerations</div>
              {guide.limitationsAndPricing}
            </div>
          </div>

          {/* Interactive Channel Readiness Checklist */}
          <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '0.85rem' }}>
            <h5 style={{ margin: '0 0 0.5rem', color: '#fff', fontSize: '0.86rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
              <CheckCircle2 size={15} color="#34d399" /> {guide.title} — Readiness Checklist
            </h5>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.45rem' }}>
              {guide.checklist.map((item, idx) => {
                const key = `${guide.id}:${idx}`;
                return (
                  <label key={key} style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.79rem', color: checkedItems[key] ? '#34d399' : '#cbd5e1', cursor: 'pointer', padding: '0.35rem 0.5rem', borderRadius: 6, background: 'var(--bg-surface-raised)' }}>
                    <input
                      type="checkbox"
                      checked={Boolean(checkedItems[key])}
                      onChange={e => setCheckedItems(prev => ({ ...prev, [key]: e.target.checked }))}
                      style={{ width: 'auto' }}
                    />
                    <span>{item}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </article>
      </div>
    </div>
  );
};
