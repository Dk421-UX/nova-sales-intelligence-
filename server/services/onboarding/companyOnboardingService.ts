/**
 * Phase 8 — Persistent 10-Step Universal Company Onboarding Service
 *
 * Combines live workspace inspection with persisted step completion/skip state
 * so any company across any industry can configure its workspace without engineers.
 */
import { getDb } from '../../db/database.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { resolveIndustryVocabulary } from '../intelligence/universalBusinessInsightsService.ts';
import { TenantDomainError } from '../tenant/types.ts';

export type OnboardingStepStatus = 'PENDING' | 'COMPLETED' | 'SKIPPED';

export interface OnboardingStepItem {
  stepNumber: number;
  key: string;
  title: string;
  description: string;
  required: boolean;
  status: OnboardingStepStatus;
  autoDetected: boolean;
  actionSection: string;
}

export interface CompanyOnboardingSnapshot {
  organizationId: string;
  industryKey: string;
  completionPercent: number;
  completedCount: number;
  skippedCount: number;
  totalSteps: number;
  coreReady: boolean;
  summaryMessage: string;
  steps: OnboardingStepItem[];
}

const STEP_DEFINITIONS = [
  {
    stepNumber: 1,
    key: 'create_organization',
    title: 'Create your organization',
    description: 'Set up your private company workspace, owner account, and country details.',
    required: true,
    actionSection: 'SETTINGS',
  },
  {
    stepNumber: 2,
    key: 'business_identity',
    title: 'Configure business identity',
    description: 'Add your company logo, brand name, industry category, website, and contact details.',
    required: true,
    actionSection: 'SETTINGS',
  },
  {
    stepNumber: 3,
    key: 'products_and_services',
    title: 'Configure products and services',
    description: 'Add your offerings, projects, properties, or service catalog tailored to your industry.',
    required: false,
    actionSection: 'PROPERTIES',
  },
  {
    stepNumber: 4,
    key: 'import_business_data',
    title: 'Import existing customer data',
    description: 'Upload Excel or CSV spreadsheets, or add your first customer records manually.',
    required: false,
    actionSection: 'DATA_HUB',
  },
  {
    stepNumber: 5,
    key: 'invite_employees',
    title: 'Invite employees and assign roles',
    description: 'Give each team member their own account with role-based permissions.',
    required: false,
    actionSection: 'SETTINGS',
  },
  {
    stepNumber: 6,
    key: 'activate_customer_relationships',
    title: 'Activate Customer Relationship Spaces',
    description: 'Enable secure, permanent customer links for updates, documents, and support.',
    required: false,
    actionSection: 'CUSTOMERS',
  },
  {
    stepNumber: 7,
    key: 'activate_notifications',
    title: 'Activate browser notifications',
    description: 'Turn on fast, low-cost browser alerts while keeping in-app notifications always available.',
    required: false,
    actionSection: 'SETTINGS',
  },
  {
    stepNumber: 8,
    key: 'optional_integrations',
    title: 'Connect optional communication channels',
    description: 'Optionally connect your company WhatsApp, SMS, Email, or Telegram accounts.',
    required: false,
    actionSection: 'SETTINGS',
  },
  {
    stepNumber: 9,
    key: 'configure_ai',
    title: 'Configure your AI assistant',
    description: 'Choose your preferred AI provider or run in company-records-only mode without external API keys.',
    required: false,
    actionSection: 'SETTINGS',
  },
  {
    stepNumber: 10,
    key: 'finish_setup',
    title: 'Review and start daily operations',
    description: 'Confirm what is ready and begin managing customers, insights, and campaigns.',
    required: false,
    actionSection: 'OVERVIEW',
  },
] as const;

const VALID_STEP_KEYS = new Set<string>(STEP_DEFINITIONS.map(s => s.key));

export const companyOnboardingService = {
  async getOnboardingStatus(ctx: ScopeContext): Promise<CompanyOnboardingSnapshot> {
    assertStaffContext(ctx);
    const db = getDb();
    const orgId = ctx.organizationId;

    const safeCount = (sql: string, params: unknown[]): number => {
      try {
        const r = db.prepare(sql).get(...params) as { c?: number } | undefined;
        return Number(r?.c || 0);
      } catch {
        return 0;
      }
    };

    let settingsRow: any = null;
    try {
      settingsRow = db.prepare(`SELECT * FROM saas_organization_settings WHERE organization_id = ?`).get(orgId);
    } catch {}

    const vocab = resolveIndustryVocabulary(settingsRow?.business_category || null);

    // Inspect real workspace signals without mutating any data
    const hasOrg = safeCount(`SELECT COUNT(*) AS c FROM saas_organizations WHERE id = ?`, [orgId]) > 0;
    const hasIdentity = Boolean(settingsRow?.business_category || settingsRow?.brand_name || settingsRow?.website_url || settingsRow?.support_email);
    const hasCatalog =
      safeCount(`SELECT COUNT(*) AS c FROM projects WHERE organization_id = ?`, [orgId]) > 0 ||
      safeCount(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ?`, [orgId]) > 0;
    const hasCustomers = safeCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`, [orgId]) > 0;
    const hasTeam =
      safeCount(`SELECT COUNT(*) AS c FROM saas_memberships WHERE organization_id = ? AND status = 'ACTIVE'`, [orgId]) > 1 ||
      safeCount(`SELECT COUNT(*) AS c FROM saas_invitations WHERE organization_id = ?`, [orgId]) > 0;
    const hasRelSpaces = safeCount(`SELECT COUNT(*) AS c FROM customer_relationship_spaces WHERE organization_id = ?`, [orgId]) > 0;
    const hasWebPush = safeCount(`SELECT COUNT(*) AS c FROM web_push_subscriptions WHERE organization_id = ? AND is_active = 1`, [orgId]) > 0;
    const hasExternalProviders = safeCount(`SELECT COUNT(*) AS c FROM comm_provider_configs WHERE organization_id = ? AND is_enabled = 1`, [orgId]) > 0;
    const hasAiConfig = safeCount(`SELECT COUNT(*) AS c FROM ai_organization_configs WHERE organization_id = ?`, [orgId]) > 0;

    const autoMap: Record<string, boolean> = {
      create_organization: hasOrg || true,
      business_identity: hasIdentity,
      products_and_services: hasCatalog,
      import_business_data: hasCustomers,
      invite_employees: hasTeam,
      activate_customer_relationships: hasRelSpaces,
      activate_notifications: hasWebPush,
      optional_integrations: hasExternalProviders,
      configure_ai: hasAiConfig,
      finish_setup: false,
    };

    const persistedRows = (() => {
      try {
        return db
          .prepare(`SELECT step_key, status FROM organization_onboarding_progress WHERE organization_id = ?`)
          .all(orgId) as Array<{ step_key: string; status: OnboardingStepStatus }>;
      } catch {
        return [];
      }
    })();
    const persisted = new Map<string, OnboardingStepStatus>(persistedRows.map(r => [r.step_key, r.status]));

    const steps: OnboardingStepItem[] = STEP_DEFINITIONS.map(def => {
      const savedStatus = persisted.get(def.key);
      const autoDetected = Boolean(autoMap[def.key]);
      let status: OnboardingStepStatus = 'PENDING';
      if (savedStatus === 'COMPLETED' || savedStatus === 'SKIPPED') {
        status = savedStatus;
      } else if (autoDetected) {
        status = 'COMPLETED';
      }

      // Adapt step 3 description to the company's industry
      const description =
        def.key === 'products_and_services'
          ? `Add your ${vocab.offeringPlural} and ${vocab.groupPlural} so your team can match customers and track availability.`
          : def.description;

      return {
        stepNumber: def.stepNumber,
        key: def.key,
        title: def.title,
        description,
        required: def.required,
        status,
        autoDetected,
        actionSection: def.actionSection,
      };
    });

    const completedCount = steps.filter(s => s.status === 'COMPLETED').length;
    const skippedCount = steps.filter(s => s.status === 'SKIPPED').length;
    const resolvedCount = completedCount + skippedCount;
    const completionPercent = Math.round((resolvedCount / steps.length) * 100);
    const coreReady = steps.filter(s => s.required).every(s => s.status === 'COMPLETED');

    const summaryMessage = coreReady
      ? completedCount === steps.length
        ? 'Your company workspace is fully configured and ready for daily operations.'
        : 'Your core workspace is ready to use right now. Optional steps can be completed or skipped anytime.'
      : 'Complete your business identity details to finish initial workspace setup.';

    return {
      organizationId: orgId,
      industryKey: vocab.industryKey,
      completionPercent,
      completedCount,
      skippedCount,
      totalSteps: steps.length,
      coreReady,
      summaryMessage,
      steps,
    };
  },

  async updateStepStatus(ctx: ScopeContext, stepKey: string, status: OnboardingStepStatus): Promise<CompanyOnboardingSnapshot> {
    assertStaffContext(ctx);
    const cleanKey = String(stepKey || '').trim();
    if (!VALID_STEP_KEYS.has(cleanKey)) {
      throw new TenantDomainError(400, 'INVALID_ONBOARDING_STEP', 'Unknown onboarding step.');
    }
    const def = STEP_DEFINITIONS.find(s => s.key === cleanKey)!;
    if (def.required && status === 'SKIPPED') {
      throw new TenantDomainError(400, 'REQUIRED_STEP_CANNOT_SKIP', 'This core setup step is required and cannot be skipped.');
    }

    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    getDb()
      .prepare(
        `INSERT INTO organization_onboarding_progress (organization_id, step_key, status, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (organization_id, step_key)
         DO UPDATE SET status = excluded.status, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
      )
      .run(ctx.organizationId, cleanKey, status, actor, now);

    return this.getOnboardingStatus(ctx);
  },
};
