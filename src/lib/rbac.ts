export type OrgRole = 'admin' | 'controller' | 'ap_reviewer' | 'ap_clerk' | 'viewer';

export type OrgPermission =
  | 'read'
  | 'ingest_document'
  | 'edit_extraction'
  | 'run_matching'
  | 'manage_uom'
  | 'resolve_exception'
  | 'override_exception'
  | 'approve_document'
  | 'approve_high_value'
  | 'export_accounting'
  | 'reconcile_export'
  | 'manage_governance'
  | 'delete_document';

const ROLE_PERMISSIONS: Record<OrgRole, ReadonlySet<OrgPermission>> = {
  viewer: new Set<OrgPermission>(['read']),
  ap_clerk: new Set<OrgPermission>([
    'read',
    'ingest_document',
    'edit_extraction',
    'run_matching',
    'manage_uom',
  ]),
  ap_reviewer: new Set<OrgPermission>([
    'read',
    'ingest_document',
    'edit_extraction',
    'run_matching',
    'manage_uom',
    'resolve_exception',
    'approve_document',
    'export_accounting',
  ]),
  controller: new Set<OrgPermission>([
    'read',
    'ingest_document',
    'edit_extraction',
    'run_matching',
    'manage_uom',
    'resolve_exception',
    'override_exception',
    'approve_document',
    'approve_high_value',
    'export_accounting',
    'reconcile_export',
    'manage_governance',
  ]),
  admin: new Set<OrgPermission>([
    'read',
    'ingest_document',
    'edit_extraction',
    'run_matching',
    'manage_uom',
    'resolve_exception',
    'override_exception',
    'approve_document',
    'approve_high_value',
    'export_accounting',
    'reconcile_export',
    'manage_governance',
    'delete_document',
  ]),
};

export function normalizeOrgRole(role: string | null | undefined): OrgRole {
  const normalized = (role ?? '').trim().toLowerCase();
  if (
    normalized === 'admin' ||
    normalized === 'controller' ||
    normalized === 'ap_reviewer' ||
    normalized === 'ap_clerk' ||
    normalized === 'viewer'
  ) {
    return normalized;
  }
  return 'viewer';
}

export function hasOrgPermission(role: string | null | undefined, permission: OrgPermission): boolean {
  const normalized = normalizeOrgRole(role);
  return ROLE_PERMISSIONS[normalized].has(permission);
}

export function assertOrgPermission(role: string | null | undefined, permission: OrgPermission): void {
  if (!hasOrgPermission(role, permission)) {
    const err = new Error(`INSUFFICIENT_ROLE:${permission}`);
    err.name = 'InsufficientRoleError';
    throw err;
  }
}
