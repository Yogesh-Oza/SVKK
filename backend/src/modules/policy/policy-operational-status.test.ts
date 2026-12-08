import { describe, expect, it } from "vitest";
import {
  ChequeStatus,
  PaymentStatus,
  PolicyOperationalStatus,
  PolicyOperationalStatusSource,
} from "@prisma/client";
import { resolvePermissionClosure } from "../../domain/permissions/dependencies.js";
import {
  applyOperationalStatusSync,
  isPaymentDishonoured,
  pickLatestPayment,
  resolveAutoOperationalStatus,
  type PaymentForOperationalStatus,
} from "./policy-operational-status.js";

function pay(
  partial: Partial<PaymentForOperationalStatus> & { id: string },
): PaymentForOperationalStatus {
  return {
    status: PaymentStatus.COMPLETED,
    transactionDate: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    cheque: null,
    ...partial,
  };
}

const adminPerms = resolvePermissionClosure([
  "policy:read",
  "policy:update",
  "policy:status:deactivate",
  "policy:status:discontinue",
]);

const updateOnlyPerms = resolvePermissionClosure(["policy:read", "policy:update"]);

describe("pickLatestPayment", () => {
  it("prefers newer transactionDate over createdAt", () => {
    const latest = pickLatestPayment([
      pay({
        id: "a",
        transactionDate: new Date("2026-01-01"),
        createdAt: new Date("2026-06-01"),
      }),
      pay({
        id: "b",
        transactionDate: new Date("2026-03-01"),
        createdAt: new Date("2026-01-01"),
      }),
    ]);
    expect(latest?.id).toBe("b");
  });

  it("puts null transactionDate after dated payments", () => {
    const latest = pickLatestPayment([
      pay({ id: "nullish", transactionDate: null, createdAt: new Date("2026-12-01") }),
      pay({
        id: "dated",
        transactionDate: new Date("2026-01-01"),
        createdAt: new Date("2026-01-01"),
      }),
    ]);
    expect(latest?.id).toBe("dated");
  });
});

describe("isPaymentDishonoured", () => {
  it("detects cheque DISHONOURED and payment FAILED", () => {
    expect(
      isPaymentDishonoured(
        pay({ id: "1", cheque: { status: ChequeStatus.DISHONOURED } }),
      ),
    ).toBe(true);
    expect(isPaymentDishonoured(pay({ id: "2", status: PaymentStatus.FAILED }))).toBe(true);
    expect(isPaymentDishonoured(pay({ id: "3" }))).toBe(false);
  });
});

describe("resolveAutoOperationalStatus", () => {
  it("maps latest → ACTIVE and older → RENEWED", () => {
    expect(resolveAutoOperationalStatus(true)).toBe(PolicyOperationalStatus.ACTIVE);
    expect(resolveAutoOperationalStatus(false)).toBe(PolicyOperationalStatus.RENEWED);
  });
});

describe("applyOperationalStatusSync", () => {
  const autoActive = {
    operationalStatus: PolicyOperationalStatus.ACTIVE,
    operationalStatusSource: PolicyOperationalStatusSource.AUTO,
  };

  it("forces DISCONTINUED when latest payment is dishonoured", () => {
    const result = applyOperationalStatusSync({
      current: autoActive,
      latestPayment: pay({
        id: "p1",
        status: PaymentStatus.FAILED,
        cheque: { status: ChequeStatus.DISHONOURED },
      }),
      isLatest: true,
      permissions: updateOnlyPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.DISCONTINUED);
    expect(result.operationalStatusSource).toBe(PolicyOperationalStatusSource.DISHONOUR);
  });

  it("recovers from DISHONOUR source to ACTIVE/RENEWED when latest is cleared", () => {
    const result = applyOperationalStatusSync({
      current: {
        operationalStatus: PolicyOperationalStatus.DISCONTINUED,
        operationalStatusSource: PolicyOperationalStatusSource.DISHONOUR,
      },
      latestPayment: pay({ id: "p1", status: PaymentStatus.COMPLETED }),
      isLatest: true,
      permissions: updateOnlyPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.ACTIVE);
    expect(result.operationalStatusSource).toBe(PolicyOperationalStatusSource.AUTO);
  });

  it("recovers to RENEWED when not latest after clearing dishonour", () => {
    const result = applyOperationalStatusSync({
      current: {
        operationalStatus: PolicyOperationalStatus.DISCONTINUED,
        operationalStatusSource: PolicyOperationalStatusSource.DISHONOUR,
      },
      latestPayment: pay({ id: "p1" }),
      isLatest: false,
      permissions: updateOnlyPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.RENEWED);
  });

  it("keeps sticky MANUAL DISCONTINUED when payments are fine", () => {
    const result = applyOperationalStatusSync({
      current: {
        operationalStatus: PolicyOperationalStatus.DISCONTINUED,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
      },
      latestPayment: pay({ id: "p1" }),
      isLatest: true,
      permissions: updateOnlyPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.DISCONTINUED);
    expect(result.operationalStatusSource).toBe(PolicyOperationalStatusSource.MANUAL);
  });

  it("keeps sticky DEACTIVE when payments are fine", () => {
    const result = applyOperationalStatusSync({
      current: {
        operationalStatus: PolicyOperationalStatus.DEACTIVE,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
      },
      latestPayment: pay({ id: "p1" }),
      isLatest: true,
      permissions: updateOnlyPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.DEACTIVE);
  });

  it("allows DEACTIVE with permission", () => {
    const result = applyOperationalStatusSync({
      current: autoActive,
      requested: PolicyOperationalStatus.DEACTIVE,
      statusRemark: "Paused by admin",
      latestPayment: pay({ id: "p1" }),
      isLatest: true,
      permissions: adminPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.DEACTIVE);
    expect(result.operationalStatusSource).toBe(PolicyOperationalStatusSource.MANUAL);
    expect(result.statusRemark).toBe("Paused by admin");
  });

  it("rejects DEACTIVE without permission", () => {
    expect(() =>
      applyOperationalStatusSync({
        current: autoActive,
        requested: PolicyOperationalStatus.DEACTIVE,
        latestPayment: undefined,
        isLatest: true,
        permissions: updateOnlyPerms,
      }),
    ).toThrow(/policy:status:deactivate/);
  });

  it("rejects manual DISCONTINUED without permission", () => {
    expect(() =>
      applyOperationalStatusSync({
        current: autoActive,
        requested: PolicyOperationalStatus.DISCONTINUED,
        latestPayment: undefined,
        isLatest: true,
        permissions: updateOnlyPerms,
      }),
    ).toThrow(/policy:status:discontinue/);
  });

  it("clears DEACTIVE back to auto with permission", () => {
    const result = applyOperationalStatusSync({
      current: {
        operationalStatus: PolicyOperationalStatus.DEACTIVE,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
      },
      requested: PolicyOperationalStatus.ACTIVE,
      latestPayment: undefined,
      isLatest: false,
      permissions: adminPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.RENEWED);
    expect(result.operationalStatusSource).toBe(PolicyOperationalStatusSource.AUTO);
  });

  it("dishonour overrides sticky DEACTIVE", () => {
    const result = applyOperationalStatusSync({
      current: {
        operationalStatus: PolicyOperationalStatus.DEACTIVE,
        operationalStatusSource: PolicyOperationalStatusSource.MANUAL,
      },
      latestPayment: pay({ id: "p1", status: PaymentStatus.FAILED }),
      isLatest: true,
      permissions: updateOnlyPerms,
    });
    expect(result.operationalStatus).toBe(PolicyOperationalStatus.DISCONTINUED);
    expect(result.operationalStatusSource).toBe(PolicyOperationalStatusSource.DISHONOUR);
  });
});
