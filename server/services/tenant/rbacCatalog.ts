import { PermissionKey, SystemRoleKey, TenantDomainError } from './types.ts';

export interface PermissionDefinition {
  readonly key: PermissionKey;
  readonly description: string;
}

export interface SystemRoleTemplate {
  readonly key: SystemRoleKey;
  readonly displayName: string;
  readonly permissions: readonly PermissionKey[];
}

export const PERMISSION_CATALOG: readonly PermissionDefinition[] = Object.freeze([
  { key: 'org:read', description: 'View organization profile, settings, and workspace metadata' },
  { key: 'org:manage', description: 'Update organization settings, lifecycle state, and workspace configuration' },
  { key: 'members:read', description: 'View organization memberships and member role assignments' },
  { key: 'members:manage', description: 'Invite, activate, suspend, revoke, and manage organization memberships' },
  { key: 'roles:read', description: 'View organization roles and permission mappings' },
  { key: 'roles:manage', description: 'Create organization roles and assign or remove role permissions' },
  { key: 'projects:read', description: 'View organization real-estate projects, layouts, and health metrics' },
  { key: 'projects:write', description: 'Create, update, configure, and publish organization projects and layouts' },
  { key: 'properties:read', description: 'View organization inventory, units, and draft property states' },
  { key: 'properties:write', description: 'Create, update, stage, and archive organization properties' },
  { key: 'imports:apply', description: 'Upload, preview, and apply bulk Excel/document inventory imports' },
  { key: 'drafts:publish', description: 'Publish or discard staged inventory and layout draft changes' },
  { key: 'audit:read', description: 'View immutable organization audit trails and activity logs' },
  { key: 'connect:read', description: 'View Shared Business Inbox conversations, teams, and internal notes' },
  { key: 'connect:reply', description: 'Send customer replies and update conversation statuses in Shared Inbox' },
  { key: 'connect:assign', description: 'Assign conversations to agents or teams in Shared Inbox' },
  { key: 'connect:manage', description: 'Configure VIYAAN CONNECT teams, routing rules, and inbox administration' },
]);

export const KNOWN_PERMISSIONS: ReadonlySet<string> = new Set(PERMISSION_CATALOG.map(item => item.key));

export const SYSTEM_ROLE_TEMPLATES: readonly SystemRoleTemplate[] = Object.freeze([
  {
    key: 'OWNER',
    displayName: 'Owner',
    permissions: Object.freeze(PERMISSION_CATALOG.map(item => item.key)),
  },
  {
    key: 'ADMIN',
    displayName: 'Administrator',
    permissions: Object.freeze<PermissionKey[]>([
      'org:read',
      'org:manage',
      'members:read',
      'members:manage',
      'roles:read',
      'projects:read',
      'projects:write',
      'properties:read',
      'properties:write',
      'imports:apply',
      'drafts:publish',
      'audit:read',
      'connect:read',
      'connect:reply',
      'connect:assign',
      'connect:manage',
    ]),
  },
  {
    key: 'INVENTORY_EDITOR',
    displayName: 'Inventory Editor',
    permissions: Object.freeze<PermissionKey[]>([
      'org:read',
      'projects:read',
      'projects:write',
      'properties:read',
      'properties:write',
      'imports:apply',
      'drafts:publish',
      'connect:read',
      'connect:reply',
      'connect:assign',
    ]),
  },
  {
    key: 'SALES',
    displayName: 'Sales Representative',
    permissions: Object.freeze<PermissionKey[]>([
      'org:read',
      'projects:read',
      'properties:read',
      'properties:write',
      'connect:read',
      'connect:reply',
      'connect:assign',
    ]),
  },
  {
    key: 'ANALYST',
    displayName: 'Business Analyst',
    permissions: Object.freeze<PermissionKey[]>([
      'org:read',
      'projects:read',
      'properties:read',
      'audit:read',
      'connect:read',
    ]),
  },
  {
    key: 'VIEWER',
    displayName: 'Viewer',
    permissions: Object.freeze<PermissionKey[]>([
      'org:read',
      'projects:read',
      'properties:read',
      'connect:read',
    ]),
  },
]);

export const SYSTEM_ROLE_TEMPLATE_MAP: ReadonlyMap<string, SystemRoleTemplate> = new Map(
  SYSTEM_ROLE_TEMPLATES.map(template => [template.key, template])
);

export function isKnownPermission(permission: unknown): permission is PermissionKey {
  return typeof permission === 'string' && KNOWN_PERMISSIONS.has(permission);
}

export function assertKnownPermissions(permissions: readonly string[]): PermissionKey[] {
  if (!Array.isArray(permissions) || permissions.length === 0) {
    throw new TenantDomainError(400, 'INVALID_PERMISSIONS', 'At least one valid permission is required.');
  }
  const normalized: PermissionKey[] = [];
  const seen = new Set<string>();
  for (const permission of permissions) {
    if (!isKnownPermission(permission)) {
      throw new TenantDomainError(400, 'UNKNOWN_PERMISSION', `Unknown permission '${String(permission)}' is denied.`);
    }
    if (!seen.has(permission)) {
      seen.add(permission);
      normalized.push(permission);
    }
  }
  return normalized;
}
