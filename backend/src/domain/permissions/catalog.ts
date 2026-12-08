/**
 * Canonical permission catalog — single source of truth for seed and runtime checks.
 */
export interface PermissionCatalogEntry {
  key: string;
  label: string;
  group: string;
  groupOrder: number;
  description?: string;
  isScope?: boolean;
  sortOrder?: number;
}

export const PERMISSION_CATALOG: readonly PermissionCatalogEntry[] = [
  { key: "dashboard:read", label: "View dashboard", group: "Dashboard", groupOrder: 10, sortOrder: 1 },
  { key: "dashboard:scope_all", label: "Full dashboard scope", group: "Dashboard scope", groupOrder: 11, isScope: true, sortOrder: 1 },
  { key: "dashboard:scope_village", label: "Village dashboard scope", group: "Dashboard scope", groupOrder: 11, isScope: true, sortOrder: 2 },
  { key: "policy:create", label: "Create policies", group: "Policies", groupOrder: 20, sortOrder: 1 },
  { key: "policy:read", label: "List & view policies", group: "Policies", groupOrder: 20, sortOrder: 2 },
  { key: "policy:update", label: "Update policies", group: "Policies", groupOrder: 20, sortOrder: 3 },
  { key: "policy:delete", label: "Delete policies", group: "Policies", groupOrder: 20, sortOrder: 4, description: "Move policies to the Recycle Bin (soft delete)." },
  { key: "policy:restore", label: "Restore archived policies", group: "Policies", groupOrder: 20, sortOrder: 5, description: "Restore policies from the Recycle Bin." },
  { key: "policy:purge", label: "Permanently delete archived policies", group: "Policies", groupOrder: 20, sortOrder: 6, description: "Permanently delete policies from the Recycle Bin." },
  { key: "policy:export", label: "Export policies", group: "Policies", groupOrder: 20, sortOrder: 7, description: "Download policy exports and export metadata." },
  { key: "policy:commission", label: "Commission fields", group: "Policies", groupOrder: 20, sortOrder: 8, description: "Show and edit Commission and VKK Commission fields. Commission is always calculated and saved; this only controls visibility and manual editing." },
  { key: "policy:status:deactivate", label: "Set policy status to Deactive", group: "Policies", groupOrder: 20, sortOrder: 9, description: "Allow setting or clearing Deactive operational status on policies." },
  { key: "policy:status:discontinue", label: "Set policy status to Discontinued", group: "Policies", groupOrder: 20, sortOrder: 10, description: "Allow setting or clearing Discontinued operational status on policies (manual). Dishonoured cheques still auto-discontinue." },
  { key: "policy:scope_all", label: "All policies (scope)", group: "Policy scope", groupOrder: 21, isScope: true, sortOrder: 1 },
  { key: "policy:scope_village", label: "Village-scoped policies", group: "Policy scope", groupOrder: 21, isScope: true, sortOrder: 2 },
  { key: "policy:scope_own", label: "Own policies only", group: "Policy scope", groupOrder: 21, isScope: true, sortOrder: 3 },
  { key: "claim:create", label: "Create claims", group: "Claims", groupOrder: 30, sortOrder: 1 },
  { key: "claim:read", label: "List & view claims", group: "Claims", groupOrder: 30, sortOrder: 2 },
  { key: "claim:update", label: "Update claims", group: "Claims", groupOrder: 30, sortOrder: 3 },
  { key: "claim:delete", label: "Delete claims", group: "Claims", groupOrder: 30, sortOrder: 4 },
  { key: "claim:import", label: "Import claims (CSV/XLSX)", group: "Claims", groupOrder: 30, sortOrder: 5 },
  { key: "claim:export", label: "Export claims", group: "Claims", groupOrder: 30, sortOrder: 6 },
  { key: "claim:scope_all", label: "All claims (scope)", group: "Claim scope", groupOrder: 31, isScope: true, sortOrder: 1 },
  { key: "claim:scope_village", label: "Village-scoped claims", group: "Claim scope", groupOrder: 31, isScope: true, sortOrder: 2 },
  { key: "mis:policy:read", label: "Policy MIS reports", group: "MIS — Policy", groupOrder: 40, sortOrder: 1 },
  { key: "mis:policy:scope_all", label: "Full Policy MIS scope", group: "Policy MIS scope", groupOrder: 41, isScope: true, sortOrder: 1 },
  { key: "mis:policy:scope_village", label: "Village Policy MIS scope", group: "Policy MIS scope", groupOrder: 41, isScope: true, sortOrder: 2 },
  { key: "mis:claim:read", label: "Claim MIS reports", group: "MIS — Claim", groupOrder: 42, sortOrder: 1 },
  { key: "mis:claim:scope_all", label: "Full Claim MIS scope", group: "Claim MIS scope", groupOrder: 43, isScope: true, sortOrder: 1 },
  { key: "mis:claim:scope_village", label: "Village Claim MIS scope", group: "Claim MIS scope", groupOrder: 43, isScope: true, sortOrder: 2 },
  { key: "future:read", label: "Future Premium", group: "Future", groupOrder: 44, sortOrder: 1 },
  { key: "future:lookup", label: "Policy lookup", group: "Future", groupOrder: 44, sortOrder: 2 },
  { key: "future:scope_all", label: "Full Future scope", group: "Future scope", groupOrder: 45, isScope: true, sortOrder: 1 },
  { key: "future:scope_village", label: "Village Future scope", group: "Future scope", groupOrder: 45, isScope: true, sortOrder: 2 },
  { key: "wallet:read", label: "View wallet / CD balance", group: "Wallet", groupOrder: 46, sortOrder: 1 },
  { key: "wallet:opening", label: "Set opening wallet balance", group: "Wallet", groupOrder: 46, sortOrder: 2 },
  { key: "wallet:topup", label: "Top-up wallet", group: "Wallet", groupOrder: 46, sortOrder: 3 },
  { key: "wallet:debit", label: "Manual wallet deduction", group: "Wallet", groupOrder: 46, sortOrder: 4 },
  { key: "wallet:import", label: "Import wallet usage CSV", group: "Wallet", groupOrder: 46, sortOrder: 5 },
  { key: "wallet:export", label: "Export wallet data", group: "Wallet", groupOrder: 46, sortOrder: 6 },
  { key: "wallet:clear", label: "Clear wallet data", group: "Wallet", groupOrder: 46, sortOrder: 7 },
  { key: "calculation:live", label: "Use premium calculator", group: "Calculator", groupOrder: 50, sortOrder: 1 },
  { key: "admin:charts", label: "Edit calculator charts", group: "Calculator", groupOrder: 50, sortOrder: 2 },
  { key: "receipt:create", label: "Create receipts", group: "Receipts", groupOrder: 60, sortOrder: 1 },
  { key: "upload:csv", label: "CSV policy import", group: "Uploads", groupOrder: 70, sortOrder: 1 },
  { key: "upload:google-drive", label: "Google Drive upload", group: "Uploads", groupOrder: 70, sortOrder: 2 },
  { key: "upload:one-drive", label: "OneDrive upload", group: "Uploads", groupOrder: 70, sortOrder: 3 },
  { key: "admin:dropdowns:read", label: "View dynamic form dropdowns", group: "Admin", groupOrder: 80, sortOrder: 1 },
  { key: "admin:dropdowns:create", label: "Create dynamic form dropdowns", group: "Admin", groupOrder: 80, sortOrder: 2 },
  { key: "admin:dropdowns:update", label: "Update dynamic form dropdowns", group: "Admin", groupOrder: 80, sortOrder: 3 },
  { key: "admin:dropdowns:delete", label: "Delete dynamic form dropdowns", group: "Admin", groupOrder: 80, sortOrder: 4 },
  { key: "settings:read", label: "View receipt settings", group: "Other", groupOrder: 81, sortOrder: 1 },
  { key: "settings:update", label: "Update receipt settings", group: "Other", groupOrder: 81, sortOrder: 2 },
  { key: "emailTemplates:read", label: "View email templates", group: "Other", groupOrder: 82, sortOrder: 1 },
  { key: "emailTemplates:update", label: "Update email templates", group: "Other", groupOrder: 82, sortOrder: 2 },
  { key: "emailTemplates:send_test", label: "Send test email templates", group: "Other", groupOrder: 82, sortOrder: 3 },
  { key: "categoryForm:read", label: "View category form", group: "Other", groupOrder: 83, sortOrder: 1 },
  { key: "categoryForm:update", label: "Update category form", group: "Other", groupOrder: 83, sortOrder: 2 },
  { key: "categoryForm:send_test", label: "Send category form test email", group: "Other", groupOrder: 83, sortOrder: 3 },
  { key: "categoryForm:send", label: "Send category form emails", group: "Other", groupOrder: 83, sortOrder: 4 },
  { key: "notifications:read", label: "View notifications", group: "Notifications", groupOrder: 85, sortOrder: 1 },
  { key: "notifications:update", label: "Mark notifications read", group: "Notifications", groupOrder: 85, sortOrder: 2 },
  { key: "notifications:delete", label: "Delete notifications", group: "Notifications", groupOrder: 85, sortOrder: 3 },
  { key: "logs:read", label: "Activity logs", group: "Admin", groupOrder: 80, sortOrder: 5 },
  { key: "users:read", label: "View users", group: "Users & RBAC", groupOrder: 90, sortOrder: 1 },
  { key: "users:create", label: "Create users", group: "Users & RBAC", groupOrder: 90, sortOrder: 2 },
  { key: "users:update", label: "Update users", group: "Users & RBAC", groupOrder: 90, sortOrder: 3 },
  { key: "users:delete", label: "Delete users", group: "Users & RBAC", groupOrder: 90, sortOrder: 4 },
  { key: "roles:read", label: "View roles & permissions", group: "Users & RBAC", groupOrder: 90, sortOrder: 5 },
  { key: "roles:create", label: "Create roles", group: "Users & RBAC", groupOrder: 90, sortOrder: 6 },
  { key: "roles:update", label: "Update roles", group: "Users & RBAC", groupOrder: 90, sortOrder: 7 },
  { key: "roles:clone", label: "Clone roles", group: "Users & RBAC", groupOrder: 90, sortOrder: 8 },
  { key: "roles:toggle", label: "Enable or disable roles", group: "Users & RBAC", groupOrder: 90, sortOrder: 9 },
  { key: "roles:delete", label: "Delete roles", group: "Users & RBAC", groupOrder: 90, sortOrder: 10 },
] as const;

export const WILDCARD_PERMISSION = "*:*";

export type PermissionKey = (typeof PERMISSION_CATALOG)[number]["key"] | typeof WILDCARD_PERMISSION;

export const CATALOG_KEYS = PERMISSION_CATALOG.map((p) => p.key);

export function getCatalogEntry(key: string): PermissionCatalogEntry | undefined {
  return PERMISSION_CATALOG.find((p) => p.key === key);
}
