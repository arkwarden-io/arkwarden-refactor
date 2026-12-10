/** The collaborator-permission response fields a role is read from. */
export type PermissionLevelData = { permission?: string | null; role_name?: string | null };

/** GitHub's own repository roles, lowest to highest. */
const KNOWN_ROLES: ReadonlySet<string> = new Set(["read", "triage", "write", "maintain", "admin"]);
const WRITE_ROLES: ReadonlySet<string> = new Set(["write", "maintain", "admin"]);

/**
 * The repository role a collaborator holds, read one way everywhere a permission decides
 * something (a binding review verdict, `@arkwarden apply`, whose text the run may trust, who
 * may trigger a privileged run). `role_name` is the role itself; a custom role carries its own
 * name there, so it is read by the legacy `permission` it builds on. A value that is neither a
 * role GitHub defines nor the base of a custom one (`none`, an empty or unfamiliar string, a
 * missing field) is no role, so it can never grant write access.
 */
export function repositoryRole(data: PermissionLevelData): string | undefined {
  const role = data.role_name?.toLowerCase();
  if (role !== undefined && KNOWN_ROLES.has(role)) return role;
  const base = data.permission?.toLowerCase();
  return base !== undefined && KNOWN_ROLES.has(base) ? base : undefined;
}

/** Whether the collaborator can push: write, maintain or admin, or a custom role built on one. */
export function hasWriteRole(data: PermissionLevelData): boolean {
  const role = repositoryRole(data);
  return role !== undefined && WRITE_ROLES.has(role);
}
