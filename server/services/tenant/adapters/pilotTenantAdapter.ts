// Explicit First-Tenant / Pilot Adapter Configuration
// Isolates NOVA Life Space (the first real-estate tenant adapter) from VIYAAN AI's universal core.
// Universal core services MUST NEVER hardcode tenant UUIDs, slugs, cities, or brand names directly.

export interface PilotTenantAdapterConfig {
  organizationId: string;
  slug: string;
  displayName: string;
  businessCategory: 'real_estate' | 'general';
  country: string;
  branding: {
    brandName: string;
    tagline: string;
    logoUrl: string;
    websiteUrl: string;
    accentColor: string;
  };
  customConfig: {
    cities: string[];
    pilotTenant: boolean;
    supportsCadLayouts: boolean;
  };
}

export function getPilotTenantAdapterConfig(): PilotTenantAdapterConfig {
  const websiteUrl =
    process.env.PILOT_TENANT_WEBSITE_URL ||
    process.env.NOVA_OFFICIAL_WEBSITE_URL ||
    'https://novalifespace.in';

  return {
    organizationId: process.env.PILOT_TENANT_ORG_ID || '00000000-0000-4000-8000-000000000001',
    slug: process.env.PILOT_TENANT_SLUG || 'nova',
    displayName: process.env.PILOT_TENANT_NAME || 'NOVA Life Space',
    businessCategory: (process.env.PILOT_TENANT_CATEGORY as 'real_estate' | 'general') || 'real_estate',
    country: process.env.PILOT_TENANT_COUNTRY || 'India',
    branding: {
      brandName: process.env.PILOT_TENANT_BRAND_NAME || 'NOVA Life Space',
      tagline: process.env.PILOT_TENANT_TAGLINE || 'Verified Plots, Villas & Apartments',
      logoUrl: process.env.PILOT_TENANT_LOGO_URL || '/nova-logo.png',
      websiteUrl,
      accentColor: process.env.PILOT_TENANT_ACCENT_COLOR || '#d4af37',
    },
    customConfig: {
      cities: (process.env.PILOT_TENANT_CITIES || 'Chennai,Coimbatore,Thiruvallur')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean),
      pilotTenant: true,
      supportsCadLayouts: true,
    },
  };
}
