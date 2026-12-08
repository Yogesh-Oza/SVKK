import {
  renewalStatusPresentation,
  type PolicyRenewalStatus,
} from "@/lib/svkk/renewal-status";

export type PolicyOperationalStatus =
  | "RENEWED"
  | "ACTIVE"
  | "DEACTIVE"
  | "DISCONTINUED";

const LABELS: Record<PolicyOperationalStatus, string> = {
  RENEWED: "Renewed",
  ACTIVE: "Active",
  DEACTIVE: "Deactive",
  DISCONTINUED: "Discontinued",
};

const BADGE_CLASS: Record<PolicyOperationalStatus, string> = {
  RENEWED: "border-slate-200 bg-slate-50 text-slate-700",
  ACTIVE: "border-emerald-200 bg-emerald-50 text-emerald-700",
  DEACTIVE: "border-orange-200 bg-orange-50 text-orange-800",
  DISCONTINUED: "border-rose-200 bg-rose-50 text-rose-800",
};

export const OPERATIONAL_STATUS_OPTIONS: Array<{
  value: PolicyOperationalStatus;
  label: string;
  auto: boolean;
}> = [
  { value: "RENEWED", label: "Renewed", auto: true },
  { value: "ACTIVE", label: "Active", auto: true },
  { value: "DEACTIVE", label: "Deactive", auto: false },
  { value: "DISCONTINUED", label: "Discontinued", auto: false },
];

export function operationalStatusPresentation(
  status: PolicyOperationalStatus | null | undefined,
): { label: string; className: string } {
  if (!status || !(status in LABELS)) {
    return {
      label: "—",
      className: "border-muted bg-muted/40 text-muted-foreground",
    };
  }
  return { label: LABELS[status], className: BADGE_CLASS[status] };
}

/**
 * One visible status. Deactive / Discontinued override the renewal badge.
 * Otherwise show renewal (Active, Renewed, Expired, No End Date).
 */
export function mergedPolicyStatusPresentation(
  renewal: PolicyRenewalStatus | null | undefined,
  operational: PolicyOperationalStatus | string | null | undefined,
): { label: string; className: string } {
  if (operational === "DEACTIVE" || operational === "DISCONTINUED") {
    return operationalStatusPresentation(operational);
  }
  if (renewal) return renewalStatusPresentation(renewal);
  return operationalStatusPresentation(operational as PolicyOperationalStatus | null | undefined);
}
