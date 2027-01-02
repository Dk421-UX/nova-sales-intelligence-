/**
 * Plain Business Language Helpers
 *
 * Translates internal queue, database, worker, and delivery-status codes into
 * clear, ordinary business wording for everyday employees and customers.
 */

export const BUSINESS_TERM_MAP: Record<string, string> = {
  materialization: 'Preparing updates',
  outbox: 'Message queue',
  concurrency: 'Processing speed',
  'provider configuration': 'Connect WhatsApp',
  'audience snapshot': 'Selected customers',
  'delivery orchestration': 'Message delivery',
  webhook: 'Automatic delivery updates',
  'failed job': 'Message failed',
  'retry eligible': 'Try again',
};

export function formatDeliveryStatusLabel(rawStatus?: string | null): string {
  const key = String(rawStatus || '').trim().toUpperCase();
  const labels: Record<string, string> = {
    CREATED: 'Preparing',
    ELIGIBLE: 'Ready to send',
    EXCLUDED: 'Skipped (no consent or number)',
    QUEUED: 'Waiting to send',
    PENDING: 'Waiting to send',
    PROCESSING: 'Sending',
    MATERIALIZING: 'Preparing updates',
    MATERIALIZED: 'Ready in customer space',
    PREPARING: 'Preparing updates',
    RETRYING: 'Trying again',
    RETRY_WAIT: 'Try again soon',
    MANUAL_COMPOSER_OPENED: 'Opened in WhatsApp (not sent yet)',
    MANUALLY_CONFIRMED_SENT: 'Confirmed sent by team',
    PROVIDER_ACCEPTED: 'Sent to WhatsApp',
    SENT: 'Sent',
    DELIVERED: 'Delivered (confirmed)',
    READ: 'Read by customer',
    AVAILABLE_IN_PERSONAL_SPACE: 'Available in customer space',
    PUSH_QUEUED: 'Alert queued',
    PUSH_ACCEPTED: 'Alert sent to device service',
    SKIPPED: 'Skipped',
    FAILED: 'Message failed',
    EXPIRED: 'Expired',
    REJECTED: 'Not accepted',
    SUPPRESSED: 'Opted out',
    CANCELLED: 'Cancelled',
    PAUSED: 'Paused',
    COMPLETED: 'Completed',
    IDLE: 'Ready',
  };
  return labels[key] || (key ? key.replace(/_/g, ' ').toLowerCase().replace(/^\w/, c => c.toUpperCase()) : 'Pending');
}

export function formatWhatsAppModeLabel(channel?: string | null): string {
  switch (String(channel || '').toUpperCase()) {
    case 'WHATSAPP_OPENWA':
      return 'OpenWA WhatsApp';
    case 'WHATSAPP_CLOUD_API':
    case 'WHATSAPP_OFFICIAL':
      return 'Official WhatsApp';
    case 'WHATSAPP_MESSENGER':
      return 'Manual WhatsApp';
    case 'SMS':
    case 'SMS_DLT':
      return 'SMS';
    case 'EMAIL':
    case 'EMAIL_SMTP':
      return 'Email';
    default:
      return String(channel || 'WhatsApp');
  }
}

export function formatOpenWASessionLabel(state?: string | null): {
  label: string;
  connected: boolean;
  tone: 'success' | 'warning' | 'error' | 'neutral';
} {
  switch (String(state || '').toLowerCase()) {
    case 'ready':
      return { label: 'WhatsApp account connected', connected: true, tone: 'success' };
    case 'qr_ready':
      return { label: 'Waiting for QR code scan', connected: false, tone: 'warning' };
    case 'authenticating':
    case 'initializing':
    case 'created':
      return { label: 'Connecting WhatsApp…', connected: false, tone: 'warning' };
    case 'action_required':
      return { label: 'Phone needs re-linking', connected: false, tone: 'error' };
    case 'failed':
      return { label: 'Connection failed', connected: false, tone: 'error' };
    case 'disconnected':
      return { label: 'WhatsApp disconnected', connected: false, tone: 'neutral' };
    default:
      return { label: 'Not connected', connected: false, tone: 'neutral' };
  }
}
