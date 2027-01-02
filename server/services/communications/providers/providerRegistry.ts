import { TenantDomainError } from '../../tenant/types.ts';
import {
  ConfigurableEmailProvider,
  IndiaDltSmsProvider,
  MetaWhatsAppProvider,
  MockCommunicationProvider,
  TelegramBotProvider,
} from './adapters.ts';
import { OpenWAGatewayCommunicationAdapter } from './openwaGatewayService.ts';
import {
  CommunicationProvider,
  DecryptedProviderRuntimeConfig,
  ExecutionChannelType,
  ProviderName,
} from './types.ts';

const PROVIDERS: Record<ProviderName, CommunicationProvider> = {
  meta_whatsapp: new MetaWhatsAppProvider(),
  openwa_gateway: new OpenWAGatewayCommunicationAdapter(),
  configurable_email: new ConfigurableEmailProvider(),
  india_dlt_sms: new IndiaDltSmsProvider(),
  telegram_bot: new TelegramBotProvider(),
  mock_whatsapp: new MockCommunicationProvider('mock_whatsapp', 'WHATSAPP_OFFICIAL'),
  mock_email: new MockCommunicationProvider('mock_email', 'EMAIL_SMTP'),
  mock_sms: new MockCommunicationProvider('mock_sms', 'SMS_DLT'),
  mock_telegram: new MockCommunicationProvider('mock_telegram', 'TELEGRAM_BOT'),
};

export const SUPPORTED_EXECUTION_CHANNELS: readonly ExecutionChannelType[] = [
  'WHATSAPP_OFFICIAL',
  'WHATSAPP_OPENWA',
  'EMAIL_SMTP',
  'SMS_DLT',
  'TELEGRAM_BOT',
] as const;

export function getProviderAdapter(providerName: string): CommunicationProvider {
  const adapter = (PROVIDERS as Record<string, CommunicationProvider | undefined>)[providerName];
  if (!adapter) {
    throw new TenantDomainError(400, 'UNKNOWN_PROVIDER', `Unsupported communication provider '${providerName}'.`);
  }
  return adapter;
}

export function listSupportedProviderCatalog() {
  return Object.values(PROVIDERS).map(p => ({
    providerName: p.providerName,
    channelType: p.channelType,
    isMock: p.isMock,
    capabilities: p.getCapabilities(),
  }));
}

export function resolveProviderForDispatch(cfg: DecryptedProviderRuntimeConfig, hasInjectedFetch = false): CommunicationProvider {
  if (!cfg.isEnabled) {
    throw new TenantDomainError(400, 'PROVIDER_DISABLED', `Provider '${cfg.providerName}' is disabled for this organization.`);
  }
  const adapter = getProviderAdapter(cfg.providerName);
  if (adapter.channelType !== cfg.channelType) {
    throw new TenantDomainError(
      400,
      'PROVIDER_CHANNEL_MISMATCH',
      `Provider '${cfg.providerName}' does not support channel '${cfg.channelType}'.`
    );
  }
  // Safe default: NEVER allow live external network dispatch during automated tests unless mock provider or injected mock fetchImpl is used!
  if (process.env.NODE_ENV === 'test' && !adapter.isMock && !hasInjectedFetch) {
    throw new TenantDomainError(
      403,
      'LIVE_DISPATCH_BLOCKED_IN_TEST',
      'Live external provider dispatch is strictly blocked in test mode. Use a mock provider or injected test fetch.'
    );
  }
  return adapter;
}
