import {
  ChequeStatus,
  PaymentStatus,
  PolicyOperationalStatus,
  PolicyOperationalStatusSource,
  type Prisma,
} from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import { hasPermissionInSet } from "../../services/rbac.service.js";
import { pickLatestPolicy, type PolicyRecencyFields } from "./renewal-pending.js";

export const POLICY_STATUS_DEACTIVATE_PERM = "policy:status:deactivate";
export const POLICY_STATUS_DISCONTINUE_PERM = "policy:status:discontinue";

export type PaymentForOperationalStatus = {
  id: string;
  status: PaymentStatus;
  transactionDate: Date | null;
  createdAt: Date;
  cheque?: { status: ChequeStatus } | null;
};

export type OperationalStatusState = {
  operationalStatus: PolicyOperationalStatus;
  operationalStatusSource: PolicyOperationalStatusSource;
};

export type OperationalStatusSyncResult = OperationalStatusState & {
  statusRemark?: string | null;
};

/** True when the payment (or linked cheque) is treated as dishonoured. */
export function isPaymentDishonoured(payment: PaymentForOperationalStatus): boolean {
  if (payment.cheque?.status === ChequeStatus.DISHONOURED) return true;
  return payment.status === PaymentStatus.FAILED;
}

/**
 * Latest payment across a policy: transactionDate DESC (nulls last),
 * then createdAt DESC, then id DESC.
 */
export function pickLatestPayment<T extends PaymentForOperationalStatus>(
  payments: T[],
): T | undefined {
  if (!payments.length) return undefined;
  return [...payments].sort((a, b) => {
    const aHas = a.transactionDate != null && !Number.isNaN(a.transactionDate.getTime());
    const bHas = b.transactionDate != null && !Number.isNaN(b.transactionDate.getTime());
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (aHas && bHas) {
      const td = b.transactionDate!.getTime() - a.transactionDate!.getTime();
      if (td !== 0) return td;
    }
    const ct = b.createdAt.getTime() - a.createdAt.getTime();
    if (ct !== 0) return ct;
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
  })[0];
}

export function resolveAutoOperationalStatus(isLatest: boolean): PolicyOperationalStatus {
  return isLatest ? PolicyOperationalStatus.ACTIVE : PolicyOperationalStatus.RENEWED;
}

export function isLatestAmongSiblings(
  policy: PolicyRecencyFields,
  siblings: PolicyRecencyFields[],
): boolean {
  const latest = pickLatestPolicy(siblings);
  return latest?.id === policy.id;
}

function assertCanRequestStatus(
  requested: PolicyOperationalStatus,
  current: OperationalStatusState,
  permissions: Set<string>,
): void {
  if (requested === current.operationalStatus) return;

  const clearingManualDiscontinued =
    current.operationalStatus === PolicyOperationalStatus.DISCONTINUED &&
    current.operationalStatusSource === PolicyOperationalStatusSource.MANUAL;

  if (clearingManualDiscontinued) {
    if (!hasPermissionInSet(permissions, POLICY_STATUS_DISCONTINUE_PERM)) {
      throw new AppError(
        "FORBIDDEN",
        "policy:status:discontinue permission required to clear Discontinued",
        403,
      );
    }
    if (
      requested === PolicyOperationalStatus.DEACTIVE &&
      !hasPermissionInSet(permissions, POLICY_STATUS_DEACTIVATE_PERM)
    ) {
      throw new AppError(
        "FORBIDDEN",
        "policy:status:deactivate permission required to set Deactive",
        403,
      );
    }
    return;
  }

  if (requested === PolicyOperationalStatus.DEACTIVE) {
    if (!hasPermissionInSet(permissions, POLICY_STATUS_DEACTIVATE_PERM)) {
      throw new AppError(
        "FORBIDDEN",
        "policy:status:deactivate permission required to set Deactive",
        403,
      );
    }
    return;
  }

  if (requested === PolicyOperationalStatus.DISCONTINUED) {
    if (!hasPermissionInSet(permissions, POLICY_STATUS_DISCONTINUE_PERM)) {
      throw new AppError(
        "FORBIDDEN",
        "policy:status:discontinue permission required to set Discontinued",
        403,
      );
    }
    return;
  }

  // Clearing sticky DEACTIVE back to ACTIVE/RENEWED
  if (
    current.operationalStatus === PolicyOperationalStatus.DEACTIVE &&
    (requested === PolicyOperationalStatus.ACTIVE ||
      requested === PolicyOperationalStatus.RENEWED)
  ) {
    if (!hasPermissionInSet(permissions, POLICY_STATUS_DEACTIVATE_PERM)) {
      throw new AppError(
        "FORBIDDEN",
        "policy:status:deactivate permission required to clear Deactive",
        403,
      );
    }
  }

  // ACTIVE/RENEWED requests without sticky clear — allowed (server may overwrite via auto sync)
}

/**
 * Apply operational status rules.
 * Dishonour always wins. Manual sticky statuses persist unless cleared with permission
 * or overwritten by dishonour / dishonour-recovery.
 */
export function applyOperationalStatusSync(opts: {
  current: OperationalStatusState;
  requested?: PolicyOperationalStatus | null;
  statusRemark?: string | null;
  latestPayment: PaymentForOperationalStatus | undefined;
  isLatest: boolean;
  permissions: Set<string>;
}): OperationalStatusSyncResult {
  const { current, requested, statusRemark, latestPayment, isLatest, permissions } = opts;

  if (requested != null) {
    assertCanRequestStatus(requested, current, permissions);
  }

  const auto = resolveAutoOperationalStatus(isLatest);
  const remarkPatch =
    statusRemark !== undefined ? { statusRemark } : ({} as { statusRemark?: string | null });

  // 1) Latest payment dishonoured → force DISCONTINUED / DISHONOUR
  if (latestPayment && isPaymentDishonoured(latestPayment)) {
    return {
      operationalStatus: PolicyOperationalStatus.DISCONTINUED,
      operationalStatusSource: PolicyOperationalStatusSource.DISHONOUR,
      ...remarkPatch,
    };
  }

  // 2) Recover from dishonour-sourced discontinue when latest is no longer dishonoured
  if (
    current.operationalStatus === PolicyOperationalStatus.DISCONTINUED &&
    current.operationalStatusSource === PolicyOperationalStatusSource.DISHONOUR
  ) {
    // Manual request after recovery (e.g. set DEACTIVE) still allowed if permitted
    if (requested === PolicyOperationalStatus.DEACTIVE) {
      return {
        operationalStatus: PolicyOperationalStatus.DEACTIVE,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
        ...remarkPatch,
      };
    }
    if (requested === PolicyOperationalStatus.DISCONTINUED) {
      return {
        operationalStatus: PolicyOperationalStatus.DISCONTINUED,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
        ...remarkPatch,
      };
    }
    return {
      operationalStatus: auto,
      operationalStatusSource: PolicyOperationalStatusSource.AUTO,
      ...remarkPatch,
    };
  }

  // 3) Explicit manual request
  if (requested != null) {
    if (requested === PolicyOperationalStatus.DEACTIVE) {
      return {
        operationalStatus: PolicyOperationalStatus.DEACTIVE,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
        ...remarkPatch,
      };
    }
    if (requested === PolicyOperationalStatus.DISCONTINUED) {
      return {
        operationalStatus: PolicyOperationalStatus.DISCONTINUED,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
        ...remarkPatch,
      };
    }
    // Clearing sticky or requesting ACTIVE/RENEWED
    if (
      current.operationalStatus === PolicyOperationalStatus.DEACTIVE ||
      (current.operationalStatus === PolicyOperationalStatus.DISCONTINUED &&
        current.operationalStatusSource === PolicyOperationalStatusSource.MANUAL)
    ) {
      if (
        requested === PolicyOperationalStatus.ACTIVE ||
        requested === PolicyOperationalStatus.RENEWED
      ) {
        return {
          operationalStatus: auto,
          operationalStatusSource: PolicyOperationalStatusSource.AUTO,
          ...remarkPatch,
        };
      }
    }
  }

  // 4) Sticky manual DEACTIVE / DISCONTINUED
  if (
    current.operationalStatus === PolicyOperationalStatus.DEACTIVE ||
    (current.operationalStatus === PolicyOperationalStatus.DISCONTINUED &&
      current.operationalStatusSource === PolicyOperationalStatusSource.MANUAL)
  ) {
    return {
      operationalStatus: current.operationalStatus,
      operationalStatusSource: current.operationalStatusSource,
      ...remarkPatch,
    };
  }

  // 5) Auto ACTIVE / RENEWED
  return {
    operationalStatus: auto,
    operationalStatusSource: PolicyOperationalStatusSource.AUTO,
    ...remarkPatch,
  };
}

export async function loadPaymentsForOperationalStatus(
  tx: Prisma.TransactionClient | { payment: { findMany: Function } },
  policyId: string,
): Promise<PaymentForOperationalStatus[]> {
  const rows = await tx.payment.findMany({
    where: {
      deletedAt: null,
      policyYear: { policyId, deletedAt: null },
    },
    select: {
      id: true,
      status: true,
      transactionDate: true,
      createdAt: true,
      cheque: { select: { status: true } },
    },
  });
  return rows as PaymentForOperationalStatus[];
}

export async function resolveIsLatestPolicy(
  tx: Prisma.TransactionClient | { policy: { findMany: Function } },
  policy: { id: string; insuredPartyId: string; periodYearText?: string | null; createdAt: Date },
): Promise<boolean> {
  const siblings = await tx.policy.findMany({
    where: { deletedAt: null, insuredPartyId: policy.insuredPartyId },
    select: { id: true, periodYearText: true, createdAt: true },
  });
  return isLatestAmongSiblings(policy, siblings);
}

/** Persist sync result onto a policy row. */
export async function persistOperationalStatus(
  tx: Prisma.TransactionClient,
  policyId: string,
  result: OperationalStatusSyncResult,
): Promise<void> {
  await tx.policy.update({
    where: { id: policyId },
    data: {
      operationalStatus: result.operationalStatus,
      operationalStatusSource: result.operationalStatusSource,
      ...(result.statusRemark !== undefined ? { statusRemark: result.statusRemark } : {}),
    },
  });
}

/**
 * Full sync for one policy: load payments + latest flag, apply rules, persist.
 * Also refreshes AUTO siblings so only the latest stays ACTIVE.
 */
export async function syncPolicyOperationalStatus(
  tx: Prisma.TransactionClient,
  opts: {
    policyId: string;
    requested?: PolicyOperationalStatus | null;
    statusRemark?: string | null;
    permissions: Set<string>;
    /** When true, recompute AUTO siblings under the same insured party. */
    refreshSiblings?: boolean;
  },
): Promise<OperationalStatusSyncResult> {
  const policy = await tx.policy.findUniqueOrThrow({
    where: { id: opts.policyId },
    select: {
      id: true,
      insuredPartyId: true,
      periodYearText: true,
      createdAt: true,
      operationalStatus: true,
      operationalStatusSource: true,
    },
  });

  const [payments, isLatest] = await Promise.all([
    loadPaymentsForOperationalStatus(tx, policy.id),
    resolveIsLatestPolicy(tx, policy),
  ]);

  const result = applyOperationalStatusSync({
    current: {
      operationalStatus: policy.operationalStatus,
      operationalStatusSource: policy.operationalStatusSource,
    },
    requested: opts.requested,
    statusRemark: opts.statusRemark,
    latestPayment: pickLatestPayment(payments),
    isLatest,
    permissions: opts.permissions,
  });

  await persistOperationalStatus(tx, policy.id, result);

  if (opts.refreshSiblings !== false) {
    await refreshAutoSiblingOperationalStatuses(tx, policy.insuredPartyId, policy.id);
  }

  return result;
}

/** Recompute ACTIVE/RENEWED for siblings that are still AUTO-sourced. */
export async function refreshAutoSiblingOperationalStatuses(
  tx: Prisma.TransactionClient,
  insuredPartyId: string,
  skipPolicyId?: string,
): Promise<void> {
  const siblings = await tx.policy.findMany({
    where: { deletedAt: null, insuredPartyId },
    select: {
      id: true,
      periodYearText: true,
      createdAt: true,
      operationalStatus: true,
      operationalStatusSource: true,
    },
  });
  const latestId = pickLatestPolicy(siblings)?.id;

  for (const s of siblings) {
    if (skipPolicyId && s.id === skipPolicyId) continue;
    if (s.operationalStatusSource !== PolicyOperationalStatusSource.AUTO) continue;
    if (
      s.operationalStatus !== PolicyOperationalStatus.ACTIVE &&
      s.operationalStatus !== PolicyOperationalStatus.RENEWED
    ) {
      continue;
    }
    const next = resolveAutoOperationalStatus(s.id === latestId);
    if (next === s.operationalStatus) continue;
    await tx.policy.update({
      where: { id: s.id },
      data: {
        operationalStatus: next,
        operationalStatusSource: PolicyOperationalStatusSource.AUTO,
      },
    });
  }
}
