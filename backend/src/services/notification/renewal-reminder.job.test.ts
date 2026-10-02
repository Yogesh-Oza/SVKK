import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../config/env.js";
import type { AppLogger } from "../../utils/logger.js";

vi.mock("../../lib/prisma.js", () => ({
  prisma: {
    policyYear: { findMany: vi.fn() },
    renewalReminderLog: { create: vi.fn() },
    notification: { create: vi.fn() },
    $transaction: vi.fn(async (ops: unknown[]) => ops),
  },
}));

vi.mock("../../modules/policy/renewal-pending.js", () => ({
  fetchLatestPolicyIdsUnderInsuredParty: vi.fn(),
}));

vi.mock("../email/email.service.js", () => ({
  sendEmail: vi.fn(async () => true),
}));

vi.mock("../email/email-activity-log.service.js", () => ({
  writeEmailActivityLog: vi.fn(async () => undefined),
}));

vi.mock("../email/email-template.service.js", () => ({
  renderEmailTemplate: vi.fn(async () => ({
    subject: "Renewal reminder",
    html: "<p>renew</p>",
  })),
}));

vi.mock("../../modules/policy/policy-holder-snapshot.js", () => ({
  resolvePolicyHolderEmail: vi.fn(
    (_p: unknown, party: { email?: string | null }) => party.email ?? null,
  ),
  resolvePolicyHolderName: vi.fn(
    (_p: unknown, party: { name?: string | null }) => party.name ?? "—",
  ),
}));

import { prisma } from "../../lib/prisma.js";
import { fetchLatestPolicyIdsUnderInsuredParty } from "../../modules/policy/renewal-pending.js";
import { sendEmail } from "../email/email.service.js";
import {
  addUtcDays,
  buildRenewalReminderYearWhere,
  runRenewalReminderJob,
  utcDayStart,
} from "./renewal-reminder.job.js";

const env = {
  APP_PUBLIC_URL: "http://localhost:3000",
  STAFF_APP_URL: "http://localhost:3000",
} as Env;

const log = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
} as unknown as AppLogger;

describe("buildRenewalReminderYearWhere", () => {
  const today = utcDayStart(new Date("2026-10-01T12:00:00.000Z"));

  it("restricts to latest policy ids only (already-renewed siblings excluded)", () => {
    const where = buildRenewalReminderYearWhere({
      offsetDays: 8,
      today,
      latestPolicyIds: ["latest-policy", "other-latest"],
    });

    expect(where.policy).toMatchObject({
      deletedAt: null,
      id: { in: ["latest-policy", "other-latest"] },
    });
  });

  it("targets policyEnd on the offset day window (renewal 8)", () => {
    const where = buildRenewalReminderYearWhere({
      offsetDays: 8,
      today,
      latestPolicyIds: ["p1"],
    });

    const expectedStart = addUtcDays(today, 8);
    const expectedEnd = new Date(
      Date.UTC(
        expectedStart.getUTCFullYear(),
        expectedStart.getUTCMonth(),
        expectedStart.getUTCDate(),
        23,
        59,
        59,
        999,
      ),
    );

    expect(where.policyEnd).toEqual({ gte: expectedStart, lte: expectedEnd });
    expect(where.renewalReminderLogs).toEqual({ none: { offsetDays: 8 } });
  });

  it("excludes policies that already have a later year end (coverage extended)", () => {
    const where = buildRenewalReminderYearWhere({
      offsetDays: 8,
      today,
      latestPolicyIds: ["p1"],
    });

    const expectedStart = addUtcDays(today, 8);
    const expectedEndDay = new Date(
      Date.UTC(
        expectedStart.getUTCFullYear(),
        expectedStart.getUTCMonth(),
        expectedStart.getUTCDate(),
        23,
        59,
        59,
        999,
      ),
    );

    expect(where.NOT).toEqual({
      policy: {
        years: {
          some: {
            deletedAt: null,
            policyEnd: { gt: expectedEndDay },
          },
        },
      },
    });
  });

  it("does not include non-latest policy ids in the filter", () => {
    const where = buildRenewalReminderYearWhere({
      offsetDays: 8,
      today,
      latestPolicyIds: ["renewed-new-policy"],
    });

    const ids = (where.policy as { id: { in: string[] } }).id.in;
    expect(ids).toEqual(["renewed-new-policy"]);
    expect(ids).not.toContain("old-expired-policy");
  });
});

describe("runRenewalReminderJob", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.$transaction).mockImplementation(async (ops: unknown) => ops);
  });

  it("skips all reminders when there are no latest policies", async () => {
    vi.mocked(fetchLatestPolicyIdsUnderInsuredParty).mockResolvedValue([]);

    await runRenewalReminderJob(env, log);

    expect(prisma.policyYear.findMany).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith("renewal reminders skipped (no latest policies)");
  });

  it("queries only latest policies and does not email when none match (already renewed)", async () => {
    vi.mocked(fetchLatestPolicyIdsUnderInsuredParty).mockResolvedValue(["new-renewed-policy"]);
    vi.mocked(prisma.policyYear.findMany).mockResolvedValue([]);

    await runRenewalReminderJob(env, log);

    expect(prisma.policyYear.findMany).toHaveBeenCalled();
    for (const call of vi.mocked(prisma.policyYear.findMany).mock.calls) {
      const where = call[0]?.where as ReturnType<typeof buildRenewalReminderYearWhere>;
      expect(where.policy).toMatchObject({
        id: { in: ["new-renewed-policy"] },
      });
      expect(where.NOT).toBeDefined();
    }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("sends renewal 8 email only for a latest policy still due", async () => {
    vi.mocked(fetchLatestPolicyIdsUnderInsuredParty).mockResolvedValue(["latest-1"]);

    const today = utcDayStart(new Date());
    const endIn8 = addUtcDays(today, 8);

    vi.mocked(prisma.policyYear.findMany).mockImplementation(async (args) => {
      const where = args?.where as ReturnType<typeof buildRenewalReminderYearWhere>;
      const offset =
        where.renewalReminderLogs &&
        "none" in where.renewalReminderLogs &&
        where.renewalReminderLogs.none
          ? (where.renewalReminderLogs.none as { offsetDays: number }).offsetDays
          : null;
      if (offset !== 8) return [];
      return [
        {
          id: "py-1",
          yearLabel: "2025-26",
          policyEnd: endIn8,
          policy: {
            id: "latest-1",
            policyNo: "PO-14010061252800003303",
            referenceNo: "RTY2025SEP0063",
            village: "Test",
            insuredParty: {
              name: "Vivek Nagshi Savla",
              email: "viveksavla644@gmail.com",
              svkkPublicId: "SVKK1",
              mobile: null,
            },
          },
        },
      ] as never;
    });

    await runRenewalReminderJob(env, log);

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      env,
      log,
      expect.objectContaining({
        to: "viveksavla644@gmail.com",
        activity: expect.objectContaining({
          source: "renewal_reminder",
          templateId: "renewal_8",
          entityId: "latest-1",
          policyNo: "PO-14010061252800003303",
        }),
      }),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("never targets an already-renewed (non-latest) policy id", async () => {
    vi.mocked(fetchLatestPolicyIdsUnderInsuredParty).mockResolvedValue(["newer-policy"]);
    vi.mocked(prisma.policyYear.findMany).mockResolvedValue([]);

    await runRenewalReminderJob(env, log);

    for (const call of vi.mocked(prisma.policyYear.findMany).mock.calls) {
      const where = call[0]?.where as { policy: { id: { in: string[] } } };
      expect(where.policy.id.in).toEqual(["newer-policy"]);
      expect(where.policy.id.in).not.toContain("old-policy-already-renewed");
    }
  });
});
