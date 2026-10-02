import { NotificationType, type Prisma } from "@prisma/client";
import type { Env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { fetchLatestPolicyIdsUnderInsuredParty } from "../../modules/policy/renewal-pending.js";
import type { AppLogger } from "../../utils/logger.js";
import { sendEmail } from "../email/email.service.js";
import { writeEmailActivityLog } from "../email/email-activity-log.service.js";
import { renderEmailTemplate } from "../email/email-template.service.js";
import {
  RENEWAL_OFFSET_DAYS,
  renewalTemplateIdForOffset,
} from "../email/email-template-catalog.js";
import { formatDateDmy, policyDocumentLinkHtml, resolveNotificationLinks } from "./policy-url.js";

export function utcDayStart(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
}

export function addUtcDays(d: Date, days: number): Date {
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() + days);
  return x;
}

/**
 * Policy years eligible for a renewal reminder at `offsetDays`.
 * - Only latest-under-SVKK policies (older siblings are already renewed).
 * - Skip if the same policy already has a later year end (coverage extended).
 */
export function buildRenewalReminderYearWhere(opts: {
  offsetDays: number;
  today: Date;
  latestPolicyIds: string[];
}): Prisma.PolicyYearWhereInput {
  const targetEnd = addUtcDays(opts.today, opts.offsetDays);
  const targetStart = new Date(targetEnd);
  const targetEndDay = new Date(
    Date.UTC(
      targetEnd.getUTCFullYear(),
      targetEnd.getUTCMonth(),
      targetEnd.getUTCDate(),
      23,
      59,
      59,
      999,
    ),
  );

  return {
    deletedAt: null,
    policyEnd: { gte: targetStart, lte: targetEndDay },
    policy: {
      deletedAt: null,
      id: { in: opts.latestPolicyIds },
    },
    NOT: {
      policy: {
        years: {
          some: {
            deletedAt: null,
            policyEnd: { gt: targetEndDay },
          },
        },
      },
    },
    renewalReminderLogs: { none: { offsetDays: opts.offsetDays } },
  };
}

export async function runRenewalReminderJob(env: Env, log: AppLogger): Promise<void> {
  const today = utcDayStart(new Date());
  // Same SVKK rule as dashboard: only the latest policy is due for renewal.
  // Older policies under the same insured party are already "renewed".
  const latestPolicyIds = await fetchLatestPolicyIdsUnderInsuredParty();
  if (latestPolicyIds.length === 0) {
    log.info("renewal reminders skipped (no latest policies)");
    return;
  }

  for (const offsetDays of RENEWAL_OFFSET_DAYS) {
    const templateId = renewalTemplateIdForOffset(offsetDays);
    if (!templateId) continue;

    const years = await prisma.policyYear.findMany({
      where: buildRenewalReminderYearWhere({ offsetDays, today, latestPolicyIds }),
      include: {
        policy: {
          include: {
            insuredParty: { select: { name: true, email: true, svkkPublicId: true, mobile: true } },
          },
        },
      },
    });

    const { resolvePolicyHolderEmail, resolvePolicyHolderName } = await import(
      "../../modules/policy/policy-holder-snapshot.js"
    );

    for (const py of years) {
      const p = py.policy;
      const email = resolvePolicyHolderEmail(p, p.insuredParty)?.trim();
      const links = resolveNotificationLinks(env, p);
      const vars = {
        holderName: resolvePolicyHolderName(p, p.insuredParty),
        policyNo: p.policyNo ?? "—",
        yearLabel: py.yearLabel,
        policyEndDate: formatDateDmy(py.policyEnd),
        policyUrl: links.policyDocumentUrl,
        documentUrl: links.policyDocumentUrl,
        policyDocumentLink: policyDocumentLinkHtml(links.policyDocumentUrl || null, "View policy document"),
        village: p.village ?? "—",
        appPolicyUrl: links.appPolicyUrl,
      };

      let emailSent = false;
      if (email) {
        const rendered = await renderEmailTemplate(templateId, vars);
        emailSent = await sendEmail(env, log, {
          to: email,
          subject: rendered.subject,
          html: rendered.html,
          activity: {
            userId: null,
            templateId,
            source: "renewal_reminder",
            entityType: "Policy",
            entityId: p.id,
            holderName: resolvePolicyHolderName(p, p.insuredParty),
            policyNo: p.policyNo ?? undefined,
            referenceNo: p.referenceNo ?? undefined,
            svkkPublicId: p.insuredParty.svkkPublicId,
          },
        });
      } else {
        const rendered = await renderEmailTemplate(templateId, vars);
        await writeEmailActivityLog({
          context: {
            userId: null,
            templateId,
            source: "renewal_reminder",
            entityType: "Policy",
            entityId: p.id,
            holderName: resolvePolicyHolderName(p, p.insuredParty),
            policyNo: p.policyNo ?? undefined,
            referenceNo: p.referenceNo ?? undefined,
            svkkPublicId: p.insuredParty.svkkPublicId,
          },
          to: "",
          subject: rendered.subject,
          action: "EMAIL_SKIPPED",
          reason: "no_recipient",
        });
      }

      await prisma.$transaction([
        prisma.renewalReminderLog.create({
          data: { policyYearId: py.id, offsetDays, emailTo: email ?? null },
        }),
        prisma.notification.create({
          data: {
            policyId: p.id,
            type: NotificationType.RENEWAL_REMINDER,
            title: `Renewal in ${offsetDays} days`,
            body: `${p.insuredParty.name} — ${py.yearLabel} ends ${vars.policyEndDate}`,
            linkUrl: links.staffLinkUrl,
            emailTo: email ?? null,
            emailSent,
          },
        }),
      ]);
    }

    log.info({ offsetDays, count: years.length }, "renewal reminders processed");
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function startRenewalReminderScheduler(env: Env, log: AppLogger): void {
  const run = () => {
    void runRenewalReminderJob(env, log).catch((err) => {
      log.error({ err }, "renewal reminder job failed");
    });
  };

  setTimeout(run, 60_000);
  setInterval(run, DAY_MS);
  log.info("renewal reminder scheduler started (daily)");
}
