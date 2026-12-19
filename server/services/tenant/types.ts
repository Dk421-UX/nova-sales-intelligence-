export type OrganizationStatus = 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
export type MembershipStatus = 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
export type TenantContextSource = 'staff' | 'public' | 'system';

export type PermissionKey =
  | 'org:read'
  | 'org:manage'
  | 'members:read'
  | 'members:manage'
  | 'roles:read'
  | 'roles:manage'
  | 'projects:read'
  | 'projects:write'
  | 'properties:read'
  | 'properties:write'
  | 'imports:apply'
  | 'drafts:publish'
  | 'audit:read'
  | 'connect:read'
  | 'connect:reply'
  | 'connect:assign'
  | 'connect:manage';

export type SystemRoleKey =
  | 'OWNER'
  | 'ADMIN'
  | 'SALES'
  | 'INVENTORY_EDITOR'
  | 'ANALYST'
  | 'VIEWER';

export interface TenantContext {
  readonly organizationId: string;
  readonly membershipId: string;
  readonly userId: string;
  readonly roleKeys: readonly string[];
  readonly permissions: readonly string[];
  readonly membershipVersion: number;
  readonly requestId: string;
  readonly source: TenantContextSource;
}

export interface PlatformUser {
  id: string;
  authSubject: string;
  email: string | null;
  displayName: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Organization {
  id: string;
  slug: string;
  displayName: string;
  status: OrganizationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationSettings {
  organizationId: string;
  branding: Record<string, unknown>;
  publicCatalogEnabled: boolean;
  locale: string;
  timezone: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationMembership {
  id: string;
  organizationId: string;
  userId: string;
  status: MembershipStatus;
  invitedBy: string | null;
  joinedAt: string | null;
  revokedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationRole {
  id: string;
  organizationId: string;
  key: string;
  displayName: string;
  isSystem: boolean;
  permissions: readonly string[];
  createdAt: string;
}

export interface OrganizationMemberSummary {
  membershipId: string;
  organizationId: string;
  userId: string;
  authSubject: string;
  email: string | null;
  displayName: string | null;
  status: MembershipStatus;
  version: number;
  joinedAt: string | null;
  revokedAt: string | null;
  roleKeys: string[];
}

export interface UserOrganizationSummary {
  organizationId: string;
  slug: string;
  displayName: string;
  organizationStatus: OrganizationStatus;
  membershipId: string;
  membershipStatus: MembershipStatus;
  membershipVersion: number;
  roleKeys: string[];
}

export class TenantDomainError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'TenantDomainError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const ROLE_KEY_REGEX = /^[A-Z][A-Z0-9_]{1,49}$/;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function assertValidUuid(value: unknown, label: string): string {
  if (!isValidUuid(value)) {
    throw new TenantDomainError(400, 'INVALID_UUID', `${label} must be a valid UUID.`);
  }
  return value.trim().toLowerCase();
}

export function normalizeSlug(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG_REGEX.test(value.trim());
}

export function assertValidSlug(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TenantDomainError(400, 'INVALID_SLUG', 'Organization slug is required.');
  }
  const normalized = normalizeSlug(value);
  if (!SLUG_REGEX.test(normalized)) {
    throw new TenantDomainError(
      400,
      'INVALID_SLUG',
      'Organization slug must be 2-63 characters using lowercase letters, digits, or internal hyphens.'
    );
  }
  return normalized;
}

export function assertValidRoleKey(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TenantDomainError(400, 'INVALID_ROLE_KEY', 'Role key is required.');
  }
  const normalized = value.trim().toUpperCase();
  if (!ROLE_KEY_REGEX.test(normalized)) {
    throw new TenantDomainError(
      400,
      'INVALID_ROLE_KEY',
      'Role key must be 2-50 uppercase alphanumeric or underscore characters starting with a letter.'
    );
  }
  return normalized;
}
