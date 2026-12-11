export type CommChannelType = 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT';

export interface ChannelRuntimeConfig {
  channelType: CommChannelType;
  senderIdentifier?: string | null;
  businessAccountId?: string | null;
  isEnabled: boolean;
  providerName?: string;
}

export interface ChannelDispatchInput {
  channel: ChannelRuntimeConfig;
  recipientAddress: string;
  subject?: string | null;
  bodyText: string;
  providerTemplateName?: string | null;
  languageCode?: string;
  fetchImpl?: typeof fetch;
}

export interface ChannelDispatchResult {
  sent: boolean;
  providerMessageId: string | null;
  errorCode?: string;
  errorMessage?: string;
  liveConfigured: boolean;
}

/**
 * Checks whether server-side credentials are actually present for a channel.
 * Secrets are NEVER returned to the browser or stored in public config.
 */
export function isChannelLiveConfigured(channel: ChannelRuntimeConfig): boolean {
  if (!channel.isEnabled) return false;
  if (channel.channelType === 'WHATSAPP_OFFICIAL') {
    return Boolean(process.env.WHATSAPP_ACCESS_TOKEN && (channel.senderIdentifier || process.env.WHATSAPP_PHONE_NUMBER_ID));
  }
  if (channel.channelType === 'EMAIL_SMTP') {
    return Boolean((process.env.EMAIL_RELAY_URL || process.env.SMTP_HOST) && (channel.senderIdentifier || process.env.EMAIL_FROM_ADDRESS));
  }
  return false;
}

/**
 * Provider-independent dispatch adapter.
 * Uses ONLY the official WhatsApp Business Platform Cloud API or configured Email relay.
 * Never claims a message was sent unless the official provider endpoint confirms delivery acceptance.
 */
export async function dispatchChannelMessage(input: ChannelDispatchInput): Promise<ChannelDispatchResult> {
  const { channel, recipientAddress, bodyText, subject, providerTemplateName, languageCode = 'en' } = input;
  const doFetch = input.fetchImpl || fetch;

  if (!channel.isEnabled) {
    return {
      sent: false,
      providerMessageId: null,
      liveConfigured: false,
      errorCode: 'CHANNEL_DISABLED',
      errorMessage: `${channel.channelType} channel is disabled for this organization.`,
    };
  }

  if (channel.channelType === 'WHATSAPP_OFFICIAL') {
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN || '';
    const phoneNumberId = (channel.senderIdentifier || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
    if (!accessToken || !phoneNumberId) {
      return {
        sent: false,
        providerMessageId: null,
        liveConfigured: false,
        errorCode: 'CHANNEL_NOT_CONFIGURED',
        errorMessage: 'Official WhatsApp Business Platform credentials (WHATSAPP_ACCESS_TOKEN and Phone Number ID) are not configured on the server.',
      };
    }

    const endpoint = `https://graph.facebook.com/v20.0/${encodeURIComponent(phoneNumberId)}/messages`;
    const payload = providerTemplateName
      ? {
          messaging_product: 'whatsapp',
          to: recipientAddress.replace(/[^0-9]/g, ''),
          type: 'template',
          template: {
            name: providerTemplateName,
            language: { code: languageCode },
          },
        }
      : {
          messaging_product: 'whatsapp',
          to: recipientAddress.replace(/[^0-9]/g, ''),
          type: 'text',
          text: { body: bodyText.slice(0, 4000) },
        };

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          sent: false,
          providerMessageId: null,
          liveConfigured: true,
          errorCode: `WHATSAPP_HTTP_${res.status}`,
          errorMessage: `WhatsApp API rejected message (HTTP ${res.status}): ${errText.slice(0, 180)}`,
        };
      }
      const data = (await res.json()) as any;
      const msgId = data?.messages?.[0]?.id || null;
      if (!msgId) {
        return {
          sent: false,
          providerMessageId: null,
          liveConfigured: true,
          errorCode: 'WHATSAPP_INVALID_RESPONSE',
          errorMessage: 'WhatsApp API did not return a valid message ID.',
        };
      }
      return { sent: true, providerMessageId: String(msgId), liveConfigured: true };
    } catch (err: any) {
      return {
        sent: false,
        providerMessageId: null,
        liveConfigured: true,
        errorCode: err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
        errorMessage: err?.message || 'WhatsApp API request failed.',
      };
    }
  }

  // EMAIL_SMTP / configured company email relay
  const relayUrl = (process.env.EMAIL_RELAY_URL || '').trim();
  const fromAddress = (channel.senderIdentifier || process.env.EMAIL_FROM_ADDRESS || '').trim();
  if (!relayUrl || !fromAddress) {
    return {
      sent: false,
      providerMessageId: null,
      liveConfigured: false,
      errorCode: 'CHANNEL_NOT_CONFIGURED',
      errorMessage: 'Company email relay (EMAIL_RELAY_URL and sender address) is not configured on the server.',
    };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const res = await doFetch(relayUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.EMAIL_RELAY_API_KEY ? { Authorization: `Bearer ${process.env.EMAIL_RELAY_API_KEY}` } : {}),
      },
      body: JSON.stringify({
        from: fromAddress,
        to: recipientAddress,
        subject: subject || 'Update from our team',
        text: bodyText,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return {
        sent: false,
        providerMessageId: null,
        liveConfigured: true,
        errorCode: `EMAIL_HTTP_${res.status}`,
        errorMessage: `Email provider returned HTTP ${res.status}.`,
      };
    }
    const data = (await res.json().catch(() => ({}))) as any;
    return {
      sent: true,
      providerMessageId: String(data?.id || data?.messageId || `email_${Date.now()}`),
      liveConfigured: true,
    };
  } catch (err: any) {
    return {
      sent: false,
      providerMessageId: null,
      liveConfigured: true,
      errorCode: err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
      errorMessage: err?.message || 'Email dispatch failed.',
    };
  }
}
