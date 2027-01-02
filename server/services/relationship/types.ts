/**
 * Phase 4 — Permanent Customer Relationship Spaces (Universal Core)
 * Industry-agnostic identity, opaque token security, strict public/verified DTOs,
 * and extensible domain adapter contract.
 */

export type RelationshipSpaceStatus = 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
export type RelationshipTokenStatus = 'ACTIVE' | 'ROTATED' | 'REVOKED';

export interface RelationshipSpaceRecord {
  id: string;
  organizationId: string;
  customerId: string;
  status: RelationshipSpaceStatus;
  activeTokenVersion: number;
  requiresVerification: boolean;
  lastAccessedAt: string | null;
  lastSharedAt?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface RelationshipTokenMetadata {
  id: string;
  relationshipSpaceId: string;
  tokenPrefix: string;
  tokenVersion: number;
  status: RelationshipTokenStatus;
  revokedAt: string | null;
  revokedReason: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface RelationshipEventRecord {
  id: string;
  relationshipSpaceId: string;
  customerId: string;
  idempotencyKey: string | null;
  eventType: string;
  actorType: 'STAFF' | 'SYSTEM' | 'CUSTOMER' | 'PUBLIC';
  actorId: string | null;
  deviceFingerprint: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

/**
 * STRICT PUBLIC DTO — returned on unauthenticated GET /api/r/:token.
 * Security invariant: NEVER exposes customer IDs, phone numbers, emails,
 * purchase values, internal notes, staff emails, or confidential documents.
 */
export interface PublicRelationshipSpaceOverviewDto {
  spaceStatus: RelationshipSpaceStatus;
  organization: {
    slug: string;
    displayName: string;
    shortName?: string;
    logoUrl?: string | null;
    icon192Url?: string;
    icon512Url?: string;
    notificationIconUrl?: string;
    tagline: string | null;
    primaryColor: string;
    secondaryColor?: string;
    accentColor?: string;
    backgroundColor?: string;
    surfaceColor?: string;
    textPrimaryColor?: string;
    textSecondaryColor?: string;
    buttonColor?: string;
    buttonTextColor?: string;
    themeColor?: string;
    supportEmail: string | null;
    supportPhone: string | null;
    websiteUrl: string | null;
    customerAppEnabled?: boolean;
    assetVersion?: string | null;
    attribution?: string;
  };
  greetingName: string; // First name only or generic "Valued Customer" — never full PII
  requiresVerification: boolean;
  portalLoginPath: string;
  summaryCounts: {
    hasPurchasesOrBookings: boolean;
    hasAuthorizedUpdates: boolean;
    hasAuthorizedDocuments: boolean;
  };
  securityNotice: string;
  /** Explicitly allowlisted customer-facing data carried by the personal URL. */
  dashboard?: Pick<VerifiedRelationshipSpaceDto,
    'organization' | 'profile' | 'relevantItems' | 'updates' | 'authorizedDocuments' | 'communicationHistory' | 'supportOptions'
  > & {
    relationshipStatus: RelationshipSpaceStatus;
    purchasesAndBookings: Array<
      Omit<RelationshipPurchaseDto, 'amount'> & {
        amount?: number | null;
      }
    >;
    privateDocuments?: Array<{
      id: string;
      title: string;
      description: string | null;
      category: string;
      originalFilename: string;
      mimeType: string;
      fileSizeBytes: number;
      versionNumber: number;
      status: 'ACTIVE' | 'REPLACED' | 'REVOKED' | 'EXPIRED';
      effectiveStatus: 'ACTIVE' | 'REPLACED' | 'REVOKED' | 'EXPIRED';
      isNew: boolean;
      isUpdated: boolean;
      canDownload: boolean;
      expiresAt: string | null;
      revokedAt: string | null;
      projectId: string | null;
      bookingId: string | null;
      firstViewedAt: string | null;
      lastDownloadedAt: string | null;
      downloadCount: number;
      uploadedAt: string;
      updatedAt: string;
    }>;
    activityTimeline?: Array<{
      id: string;
      activityType: string;
      title: string;
      occurredAt: string;
    }>;
    vapidPublicKey?: string;
    activePushDeviceCount?: number;
    notificationPreferences?: {
      webPushEnabled: boolean;
      optedOutAll: boolean;
      categoryPreferences: {
        companyUpdates: boolean;
        projectUpdates: boolean;
        bookingUpdates: boolean;
        appointmentReminders: boolean;
        announcements: boolean;
      };
    };
  };
}

export interface RelationshipPurchaseDto {
  id: string;
  referenceLabel: string;
  purchaseReference?: string | null;
  projectId?: string | null;
  projectOrGroupName: string;
  itemLabel: string | null;
  category: string | null;
  status: string;
  purchaseDate: string | null;
  amount: number | null;
  currency?: string;
  paymentStatus?: string | null;
  paymentMilestones?: Array<{
    id: string;
    label: string;
    dueDate: string | null;
    status: 'PENDING' | 'PAID' | 'OVERDUE' | 'WAIVED';
    amount?: number | null;
  }>;
  registrationStatus?: string | null;
  showAmountToCustomer?: boolean;
  customerNotes?: string | null;
}

export interface RelationshipCatalogDetailDto {
  id: string;
  catalogProjectId?: string | null;
  title: string;
  groupName: string;
  description?: string | null;
  location: string | null;
  city: string | null;
  category: string | null;
  status: string;
  progressPercent?: number;
  startDate?: string | null;
  expectedCompletionDate?: string | null;
  milestones?: Array<{
    id: string;
    title: string;
    status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED';
    targetDate: string | null;
    completedAt: string | null;
    note: string | null;
  }>;
  customerNotes?: string | null;
  media?: Array<{
    id: string;
    title: string;
    url: string;
    kind: 'IMAGE' | 'DOCUMENT';
  }>;
  updatedAt?: string | null;
  attributes: Record<string, string | number | null>;
}

export interface RelationshipDocumentDto {
  id: string;
  title: string;
  documentType: string;
  projectOrGroupName: string | null;
  url: string;
  publishedAt: string | null;
}

export interface RelationshipUpdateDto {
  id: string;
  title: string;
  summary: string;
  occurredAt: string;
  category: string;
  imageUrl?: string | null;
  attachmentUrl?: string | null;
  attachmentName?: string | null;
  isPublishedUpdate?: boolean;
  deliveryStatus?: string;
  openedAt?: string | null;
  viewedAt?: string | null;
  acknowledgedAt?: string | null;
}

export interface RelationshipPublicMessageDto {
  id: string;
  conversationId: string;
  subject: string;
  senderRole: 'CUSTOMER' | 'TEAM';
  bodyText: string;
  createdAt: string;
}

/**
 * STRICT VERIFIED DTO — returned ONLY after customer authentication/verification
 * bound to the exact (organizationId, customerId) of the resolved relationship space.
 * Explicit field allowlist: excludes internal staff notes, internal margins,
 * staff credentials/emails, other customers' records, and confidential docs.
 */
export interface VerifiedRelationshipSpaceDto {
  relationshipStatus: RelationshipSpaceStatus;
  organization: PublicRelationshipSpaceOverviewDto['organization'];
  profile: {
    displayName: string;
    city: string | null;
    preferredChannel: string | null;
    memberSince: string | null;
  };
  purchasesAndBookings: RelationshipPurchaseDto[];
  relevantItems: RelationshipCatalogDetailDto[];
  updates: RelationshipUpdateDto[];
  authorizedDocuments: RelationshipDocumentDto[];
  communicationHistory: RelationshipPublicMessageDto[];
  supportOptions: {
    portalPath: string;
    supportEmail: string | null;
    supportPhone: string | null;
    canStartConversation: boolean;
  };
}

export interface NotificationPreparationResult {
  status: 'PREPARED_DRAFT' | 'BLOCKED_SUPPRESSED' | 'BLOCKED_OPTED_OUT' | 'BLOCKED_NO_CONSENT' | 'BLOCKED_NO_CHANNEL';
  channel: string | null;
  reason: string;
  draftSubject: string | null;
  draftPreview: string | null;
}

export interface RelationshipDomainContext {
  organizationId: string;
  customerId: string;
}

/**
 * Universal domain adapter contract so real-estate (or any future industry)
 * populates purchases, relevant items, updates, authorized documents, and
 * public communication history without leaking industry rules into core.
 */
export interface RelationshipSpaceDomainAdapter {
  readonly industry: string;
  readonly adapterId: string;

  loadVerifiedDomainData(ctx: RelationshipDomainContext): Promise<{
    purchasesAndBookings: RelationshipPurchaseDto[];
    relevantItems: RelationshipCatalogDetailDto[];
    updates: RelationshipUpdateDto[];
    authorizedDocuments: RelationshipDocumentDto[];
    communicationHistory: RelationshipPublicMessageDto[];
  }>;
}
