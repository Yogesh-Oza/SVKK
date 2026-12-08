import type { CsvImportMode, CsvUpdateMode, Prisma } from "@prisma/client";
import {
  ChequeStatus,
  PayMethod,
  PaymentStatus,
  Prisma as PrismaNamespace,
} from "@prisma/client";
import type { GeoScope } from "../../services/mis-scope.service.js";
import { assertPolicyReadable } from "../../services/mis-scope.service.js";
import { normalizeMobile } from "../../domain/phone.js";
import {
  normalizeTxnNumber,
  prepareYearPaymentReplace,
} from "./policy-payment.helpers.js";
import { sanitizePaymentReplaceRow } from "./policy-payment-sanitize.js";
import type { PaymentReplaceRow, PolicyMemberReplaceRow } from "./policy.schemas.js";
import {
  collectMembersFromCsvMap,
} from "./policy-csv-slots.js";
import { collectPaymentsFromCsvMap } from "./policy-csv-payment-columns.js";
import { isImportablePolicyUrl } from "./policy-csv-format.js";
import { getCsvField, rowToHeaderMap } from "./policy-csv-parse.js";
import {
  isPolicyCourierUpdateMode,
  isPolicyRefNoUpdateMode,
  validatePolicyCourierUpdateRow,
  validatePolicyFullUpdateRow,
} from "./policy-csv-update-scope.js";
import { buildCombinedRemarksFromParts, parseCsvDate } from "./policy-csv-utils.js";
import { syncPolicyOperationalStatus } from "./policy-operational-status.js";
import {
  pickPolicyYearForCsvUpdate,
  policyTypeKeyToAdVariant,
  resolveImportPolicyChart,
  resolvePolicyForCsvImport,
  resolvePolicyForCsvUpdate,
  resolvePolicyTypeFromCache,
  type PolicyCsvUpdateLookupCache,
  type PolicyCsvUpdateMatch,
  type PolicyTypeCache,
} from "./policy-csv-resolve.js";
import { syncPolicyListVkkPremium } from "./policy.service.js";
import { prisma } from "../../lib/prisma.js";
import { createPolicyFromCsvRow, validateCreateRequiredFields } from "./policy-csv-create.js";
import {
  effectiveCdAmount,
  syncPolicyWallet,
} from "../wallet/wallet-policy-sync.js";
import {
  categoryAllowedLabels,
  resolveCategoryFromInput,
  type CategoryRef,
} from "../../lib/category-display.js";

export type CsvUpsertResult = "created" | "updated";

export type LegacyCsvRowContext = {
  userId: string;
  permissions: Set<string>;
  scope: GeoScope;
  importMode: CsvImportMode;
  updateMode?: CsvUpdateMode;
  typeCache: PolicyTypeCache;
  /** Loaded once per import job — used to set policy.categoryId from Category column. */
  categories: CategoryRef[];
  dryRun?: boolean;
  allowNegativeWallet?: boolean;
  /** Prefetched policies for UPDATE_ONLY — avoids per-row DB lookups. */
  updateLookupCache?: PolicyCsvUpdateLookupCache | null;
};

function parseOptionalDate(raw: string): Date | undefined {
  return parseCsvDate(raw);
}

function parseOptionalDecimal(raw: string): PrismaNamespace.Decimal | undefined | null {
  const t = raw.trim();
  if (!t) return undefined;
  if (/^(null|none|n\/a)$/i.test(t)) return null;
  try {
    return new PrismaNamespace.Decimal(t);
  } catch {
    throw new Error(`invalid number: ${raw}`);
  }
}

function parseOptionalInt(raw: string): number | undefined | null {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number.parseInt(t, 10);
  if (Number.isNaN(n)) throw new Error(`invalid integer: ${raw}`);
  return n;
}

export function parseCdAccount(raw: string): boolean | undefined {
  const t = raw.trim().toLowerCase();
  if (!t) return undefined;
  if (["yes", "y", "true", "1"].includes(t)) return true;
  if (["no", "n", "false", "0"].includes(t)) return false;
  return undefined;
}

async function replaceYearMembersFromCsv(
  tx: Prisma.TransactionClient,
  policyYearId: string,
  members: PolicyMemberReplaceRow[],
): Promise<void> {
  await tx.member.updateMany({
    where: { policyYearId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  if (!members.length) return;
  await tx.member.createMany({
    data: members.map((m) => ({
      policyYearId,
      name: m.name,
      dob: m.dob,
      relationship: m.relationship,
      gender: m.gender,
      riderAmount: m.riderAmount ?? 0,
      sumInsured: m.sumInsured ?? undefined,
      cumulativeBonus: m.cumulativeBonus ?? undefined,
      dateOfJoining: m.dateOfJoining ?? undefined,
      memberPhone: m.memberPhone ?? undefined,
      addOnsAmount: m.addOnsAmount ?? undefined,
      basicPremium: m.basicPremium ?? undefined,
      ageAtEntry: m.ageAtEntry ?? undefined,
    })),
  });
}

async function insertPaymentsForYearCsv(
  tx: Prisma.TransactionClient,
  policyYearId: string,
  payments: PaymentReplaceRow[],
): Promise<void> {
  for (const rawRow of payments) {
    const paymentRow = sanitizePaymentReplaceRow(rawRow);
    const txnNumber = normalizeTxnNumber(paymentRow.transactionNumber ?? null);
    const mappedStatus =
      paymentRow.status === ChequeStatus.DISHONOURED
        ? PaymentStatus.FAILED
        : paymentRow.status === ChequeStatus.CLEARED
          ? PaymentStatus.COMPLETED
          : PaymentStatus.PENDING;
    let chequeId: string | undefined;
    if (paymentRow.method === PayMethod.CHQ && paymentRow.bankName && txnNumber) {
      const ch = await tx.cheque.create({
        data: {
          number: txnNumber,
          bankName: paymentRow.bankName,
          ifsc: paymentRow.ifscCode ?? undefined,
          status:
            paymentRow.status === ChequeStatus.DISHONOURED
              ? ChequeStatus.DISHONOURED
              : paymentRow.status === ChequeStatus.CLEARED
                ? ChequeStatus.CLEARED
                : ChequeStatus.PENDING,
          reason:
            paymentRow.status === ChequeStatus.DISHONOURED
              ? paymentRow.dishonourReason ?? "Dishonoured"
              : undefined,
          accountNo: paymentRow.accountNumber ?? undefined,
          branch: paymentRow.branchName ?? undefined,
          nameAsPerCheque: paymentRow.nameAsPerCheque ?? undefined,
          notOver: paymentRow.notOver ?? undefined,
          chequeDate: paymentRow.transactionDate ?? undefined,
        },
      });
      chequeId = ch.id;
    }
    await tx.payment.create({
      data: {
        policyYearId,
        amount: paymentRow.amount,
        method: paymentRow.method,
        status: mappedStatus,
        chequeId: chequeId ?? null,
        transactionNumber: txnNumber,
        transactionDate: paymentRow.transactionDate ?? undefined,
        bankName: paymentRow.bankName ?? undefined,
        branchName: paymentRow.branchName ?? undefined,
        accountNumber: paymentRow.accountNumber ?? undefined,
        nameAsPerCheque: paymentRow.nameAsPerCheque ?? undefined,
        ifscCode: paymentRow.ifscCode ?? undefined,
        notOver: paymentRow.notOver ?? undefined,
        dishonourReason: paymentRow.dishonourReason ?? undefined,
        returnCharges: paymentRow.returnCharges ?? undefined,
        otherCharges: paymentRow.otherCharges ?? undefined,
      },
    });
  }
}

async function replaceYearPaymentsFromCsv(
  tx: Prisma.TransactionClient,
  policyYearId: string,
  payments: PaymentReplaceRow[],
): Promise<void> {
  await prepareYearPaymentReplace(tx, policyYearId);
  if (payments.length > 0) {
    await insertPaymentsForYearCsv(tx, policyYearId, payments);
  }
}

async function updatePolicyCourierCsvRow(
  tx: Prisma.TransactionClient,
  header: string[],
  row: string[],
  ctx: LegacyCsvRowContext,
  prematched?: PolicyCsvUpdateMatch | null,
): Promise<void> {
  const map = rowToHeaderMap(header, row);
  const refNo = getCsvField(map, "ref no");
  const svkkId = getCsvField(map, "SVKK ID");
  const policyNo = getCsvField(map, "policy no");
  const yearCsv = getCsvField(map, "year");

  validatePolicyCourierUpdateRow(map);

  if (!ctx.permissions.has("policy:update")) {
    throw new Error("policy:update permission required for CSV update");
  }

  let policy = prematched ?? null;
  if (!policy) {
    const resolved = await resolvePolicyForCsvUpdate(
      tx,
      { refNo, svkkId, policyNo, year: yearCsv },
      ctx.updateLookupCache,
    );
    if (resolved.conflict) throw new Error(resolved.conflict);
    policy = resolved.match;
  }

  if (!policy) {
    throw new Error(`Policy not found for ref no=${refNo || "—"}`);
  }

  assertPolicyReadable(policy, ctx.userId, ctx.permissions, ctx.scope);

  const year = pickPolicyYearForCsvUpdate(policy, yearCsv);

  const policyUpdate: Prisma.PolicyUpdateInput = {};
  const newPolicyNo = getCsvField(map, "policy no");
  if (newPolicyNo) policyUpdate.policyNo = newPolicyNo;

  const notCourier = getCsvField(map, "Courier Status", "not_courier");
  if (notCourier) policyUpdate.courierStatus = notCourier;
  const courierDate = getCsvField(map, "courier_date");
  if (courierDate) policyUpdate.courierDate = parseOptionalDate(courierDate);
  const courierAddr = getCsvField(map, "courier_address");
  if (courierAddr) policyUpdate.courierAddress = courierAddr;
  const pod = getCsvField(map, "pod");
  if (pod) policyUpdate.podNumber = pod;
  const courierCo = getCsvField(map, "Courier Company", "courier co");
  if (courierCo) policyUpdate.courierCompany = courierCo;

  if (Object.keys(policyUpdate).length) {
    await tx.policy.update({ where: { id: policy.id }, data: policyUpdate });
  }

  if (year) {
    const yearUpdate: Prisma.PolicyYearUpdateInput = {};
    const start = getCsvField(map, "Policy start");
    if (start) yearUpdate.policyStart = parseOptionalDate(start);
    const end = getCsvField(map, "Policy end");
    if (end) yearUpdate.policyEnd = parseOptionalDate(end);

    if (Object.keys(yearUpdate).length) {
      await tx.policyYear.update({ where: { id: year.id }, data: yearUpdate });
    }
  }
}

async function updatePolicyCsvRow(
  tx: Prisma.TransactionClient,
  header: string[],
  row: string[],
  ctx: LegacyCsvRowContext,
  prematched?: PolicyCsvUpdateMatch | null,
): Promise<void> {
  if (isPolicyCourierUpdateMode(ctx.updateMode)) {
    await updatePolicyCourierCsvRow(tx, header, row, ctx, prematched);
    return;
  }

  const map = rowToHeaderMap(header, row);
  const refNo = getCsvField(map, "ref no");
  const svkkId = getCsvField(map, "SVKK ID");
  const policyNo = getCsvField(map, "policy no");
  const yearCsv = getCsvField(map, "year");

  let policy = prematched ?? null;
  if (!policy) {
    if (ctx.importMode === "UPDATE_ONLY") {
      const resolved = await resolvePolicyForCsvUpdate(
        tx,
        { refNo, svkkId, policyNo, year: yearCsv },
        ctx.updateLookupCache,
      );
      if (resolved.conflict) throw new Error(resolved.conflict);
      policy = resolved.match;
    } else {
      const resolved = await resolvePolicyForCsvImport(tx, {
        svkkId,
        policyNo,
        refNo,
        year: yearCsv,
      });
      if (resolved.conflict) throw new Error(resolved.conflict);
      policy = resolved.match;
    }
  }

  if (!policy) {
    throw new Error(
      ctx.importMode === "UPDATE_ONLY"
        ? `Policy not found (UPDATE_ONLY mode; ref no=${refNo || "—"})`
        : `Policy not found (SVKK ID=${svkkId || "—"}, policy no=${policyNo || "—"}, ref no=${refNo || "—"}, year=${yearCsv || "—"})`,
    );
  }

  assertPolicyReadable(policy, ctx.userId, ctx.permissions, ctx.scope);

  const previousEffective = effectiveCdAmount({
    cdAccountUsed: policy.cdAccountUsed,
    cdAmount: policy.cdAmount,
  });

  const year = pickPolicyYearForCsvUpdate(policy, yearCsv);

  const policyUpdate: Prisma.PolicyUpdateInput = {};
  // Customer ID / Email / Mobile are policy snapshots — do not mutate shared InsuredParty.
  const holderCustomerId = getCsvField(map, "Customer ID");
  if (holderCustomerId) policyUpdate.holderCustomerId = holderCustomerId;
  const email = getCsvField(map, "email");
  if (email) policyUpdate.holderEmail = email;
  const primaryMobile = getCsvField(map, "Primary Mobile Number");
  if (primaryMobile) policyUpdate.holderMobile = normalizeMobile(primaryMobile);
  const holderName = getCsvField(map, "Holder name");
  if (holderName) policyUpdate.holderName = holderName;
  const pan = getCsvField(map, "Holder PAN");
  if (pan) policyUpdate.holderPan = pan;
  const aadhaar = getCsvField(map, "Holder Aadhaar");
  if (aadhaar) policyUpdate.holderAadhaarNo = aadhaar;
  const holderDob = getCsvField(map, "Holder DOB");
  if (holderDob) policyUpdate.holderDateOfBirth = parseOptionalDate(holderDob);
  const newPolicyNo = getCsvField(map, "policy no");
  if (newPolicyNo) policyUpdate.policyNo = newPolicyNo;
  const prevNo = getCsvField(map, "previous policy no");
  if (prevNo) policyUpdate.previousPolicyNo = prevNo;
  const prevEnd = getCsvField(map, "PRE. END DATE");
  if (prevEnd) policyUpdate.previousEndDate = parseOptionalDate(prevEnd);
  const village = getCsvField(map, "Village");
  if (village) policyUpdate.village = village;
  const grouping = getCsvField(map, "grouping");
  if (grouping) policyUpdate.policyGrouping = grouping;
  const month = getCsvField(map, "month");
  if (month) policyUpdate.periodMonthText = month;
  const periodYear = getCsvField(map, "year");
  if (periodYear) policyUpdate.periodYearText = periodYear;
  const insurance = getCsvField(map, "Insurance company");
  if (insurance) policyUpdate.insuranceCompany = insurance;
  const tpa = getCsvField(map, "TPA");
  if (tpa) policyUpdate.tpa = tpa;
  const category = getCsvField(map, "Category");
  if (category) {
    const resolved = resolveCategoryFromInput(category, ctx.categories);
    if (!resolved) {
      throw new Error(
        `Invalid Category "${category}". Allowed: ${categoryAllowedLabels(ctx.categories)}`,
      );
    }
    policyUpdate.category = { connect: { id: resolved.id } };
    policyUpdate.categoryText = resolved.key;
  }
  const holderGender = getCsvField(map, "Holder gender");
  if (holderGender) policyUpdate.holderGender = holderGender;
  const holderRel = getCsvField(map, "Holder relationship");
  if (holderRel) policyUpdate.holderRelationship = holderRel;
  const holderAge = getCsvField(map, "Holder age");
  if (holderAge) policyUpdate.holderAge = parseOptionalInt(holderAge) ?? undefined;
  const persons = getCsvField(map, "Person Count*", "Persons insured");
  if (persons) policyUpdate.personsInsuredCount = parseOptionalInt(persons) ?? undefined;
  const loanStatus = getCsvField(map, "loan_status");
  if (loanStatus) policyUpdate.loanStatus = loanStatus;
  const loanAmt = getCsvField(map, "loan_amt");
  if (loanAmt) policyUpdate.loanAmount = parseOptionalDecimal(loanAmt);
  const loanRepayment = getCsvField(map, "loan_repayment");
  if (loanRepayment) policyUpdate.loanRepaymentAmount = parseOptionalDecimal(loanRepayment);
  const loanPending = getCsvField(map, "loan_pending_amt");
  if (loanPending) policyUpdate.loanPendingAmount = parseOptionalDecimal(loanPending);
  const cdStatus = getCsvField(map, "cd_account_status");
  const cdParsed = parseCdAccount(cdStatus);
  if (cdParsed !== undefined) policyUpdate.cdAccountUsed = cdParsed;
  const cdAmt = getCsvField(map, "cd_amount");
  if (cdAmt) policyUpdate.cdAmount = parseOptionalDecimal(cdAmt);
  const dateOfSubmission = getCsvField(map, "date_of_submission");
  if (dateOfSubmission) policyUpdate.dateOfSubmission = parseOptionalDate(dateOfSubmission);
  const refundAmt = getCsvField(map, "Refund Cheque Amount");
  if (refundAmt) policyUpdate.refundChequeAmount = parseOptionalDecimal(refundAmt);
  const refundNo = getCsvField(map, "Refund Cheque Number");
  if (refundNo) policyUpdate.refundChequeNo = refundNo;
  const refundDate = getCsvField(map, "Refund Cheque Date");
  if (refundDate) policyUpdate.refundChequeDate = parseOptionalDate(refundDate);
  const nomineeName = getCsvField(map, "nominee_name");
  if (nomineeName) policyUpdate.nomineeName = nomineeName;
  const nomineeRel = getCsvField(map, "nominee_relation");
  if (nomineeRel) policyUpdate.nomineeRelation = nomineeRel;
  const nomineeMobile = getCsvField(map, "nominee mobile");
  if (nomineeMobile) policyUpdate.contactPhone = nomineeMobile;
  const nomineeDob = getCsvField(map, "nominee_dob");
  if (nomineeDob) policyUpdate.nomineeDateOfBirth = parseOptionalDate(nomineeDob);
  const bankAcHolder = getCsvField(map, "bank_ac_holder_name");
  if (bankAcHolder) policyUpdate.policyBankHolderName = bankAcHolder;
  const bankAcNo = getCsvField(map, "bank_ac_no");
  if (bankAcNo) policyUpdate.policyBankAccountNo = bankAcNo;
  const bankIfsc = getCsvField(map, "bank_ifsc");
  if (bankIfsc) policyUpdate.policyBankIfsc = bankIfsc;
  const bankBranch = getCsvField(map, "bank_branch");
  if (bankBranch) policyUpdate.policyBankBranch = bankBranch;
  const bankName = getCsvField(map, "bank_name");
  if (bankName) policyUpdate.policyBankName = bankName;
  const addr1 = getCsvField(map, "Address Line 1: House/Flat No, Building Name");
  if (addr1) policyUpdate.addressLine1 = addr1;
  const addr2 = getCsvField(map, "Address Line 2: Street/Road Name");
  if (addr2) policyUpdate.addressLine2 = addr2;
  const addr3 = getCsvField(map, "Address Line 3: Landmark / Locality");
  if (addr3) policyUpdate.addressLine3 = addr3;
  const addr4 = getCsvField(map, "Address Line 4: Additional Details (optional)");
  if (addr4) policyUpdate.addressLine4 = addr4;
  const area = getCsvField(map, "area");
  if (area) policyUpdate.area = area;
  const city = getCsvField(map, "city");
  if (city) policyUpdate.city = city;
  const pincode = getCsvField(map, "pincode");
  if (pincode) policyUpdate.pincode = pincode;
  const secondary = getCsvField(map, "Secondary Mobile Number");
  if (secondary) policyUpdate.mobileSecondary = secondary;
  const whatsapp = getCsvField(map, "whatsapp");
  if (whatsapp) policyUpdate.whatsappNo = whatsapp;
  const notCourier = getCsvField(map, "Courier Status", "not_courier");
  if (notCourier) policyUpdate.courierStatus = notCourier;
  const courierDate = getCsvField(map, "courier_date");
  if (courierDate) policyUpdate.courierDate = parseOptionalDate(courierDate);
  const courierAddr = getCsvField(map, "courier_address");
  if (courierAddr) policyUpdate.courierAddress = courierAddr;
  const pod = getCsvField(map, "pod");
  if (pod) policyUpdate.podNumber = pod;
  const courierCo = getCsvField(map, "Courier Company", "courier co");
  if (courierCo) policyUpdate.courierCompany = courierCo;
  const genRemark = getCsvField(map, "gen remark");
  const policyChangeRemark = getCsvField(map, "policy remarK", "policy remar");
  const categoryChangeRemark = getCsvField(map, "category change remark");
  const combinedRemarks = buildCombinedRemarksFromParts(
    genRemark,
    policyChangeRemark,
    categoryChangeRemark,
  );
  if (combinedRemarks) policyUpdate.remarks = combinedRemarks;
  const refFromCsv = getCsvField(map, "ref no");
  if (refFromCsv) policyUpdate.referenceNo = refFromCsv;

  const productTypeRaw = getCsvField(map, "Product Type");
  if (productTypeRaw) {
    const resolved = resolvePolicyTypeFromCache(productTypeRaw, ctx.typeCache);
    if (!resolved) {
      throw new Error(
        `Invalid Product Type "${productTypeRaw}". Allowed: ${ctx.typeCache.allowedLabels()}`,
      );
    }
    policyUpdate.policyType = { connect: { id: resolved.id } };
    const variant = policyTypeKeyToAdVariant(resolved.key);
    if (variant) policyUpdate.adProductVariant = variant;
  }

  const policyUrl = getCsvField(map, "policy url");
  if (policyUrl && isImportablePolicyUrl(policyUrl)) policyUpdate.policyUrl = policyUrl;
  const url2 = getCsvField(map, "url");
  if (url2 && isImportablePolicyUrl(url2)) policyUpdate.policyUrl2 = url2;

  if (Object.keys(policyUpdate).length) {
    await tx.policy.update({ where: { id: policy.id }, data: policyUpdate });
  }

  const nextEffective = effectiveCdAmount({
    cdAccountUsed:
      policyUpdate.cdAccountUsed !== undefined
        ? (policyUpdate.cdAccountUsed as boolean | null)
        : policy.cdAccountUsed,
    cdAmount:
      policyUpdate.cdAmount !== undefined
        ? (policyUpdate.cdAmount as PrismaNamespace.Decimal | number | null)
        : policy.cdAmount,
  });
  if (!previousEffective.eq(nextEffective)) {
    const policyWithRels = await tx.policy.findUniqueOrThrow({
      where: { id: policy.id },
      include: {
        category: { select: { name: true } },
        policyType: { select: { name: true } },
        insuredParty: { select: { name: true } },
      },
    });
    await syncPolicyWallet(tx, {
      policy: policyWithRels,
      previousEffective,
      nextEffective,
      allowNegative: ctx.allowNegativeWallet === true,
      userId: ctx.userId,
    });
  }

  if (year) {
    const yearUpdate: Prisma.PolicyYearUpdateInput = {};
    const start = getCsvField(map, "Policy start");
    if (start) yearUpdate.policyStart = parseOptionalDate(start);
    const end = getCsvField(map, "Policy end");
    if (end) yearUpdate.policyEnd = parseOptionalDate(end);
    const sumInsured = getCsvField(map, "Sum insured");
    if (sumInsured) yearUpdate.sumInsured = parseOptionalDecimal(sumInsured);
    const hcb = getCsvField(map, "holder cumulative bonus");
    if (hcb) yearUpdate.holderCumulativeBonus = parseOptionalDecimal(hcb);
    const hjy = getCsvField(map, "holder joining year");
    if (hjy) yearUpdate.holderJoiningYear = hjy;
    const hbp = getCsvField(map, "holder basic premium");
    if (hbp) yearUpdate.holderBasicPremium = parseOptionalDecimal(hbp);
    const payMode = getCsvField(map, "Payment 1 Mode of Payment", "mode of payment");
    if (payMode) yearUpdate.paymentMode = payMode;
    const gross = getCsvField(map, "Gross premium");
    if (gross) yearUpdate.grossPremium = parseOptionalDecimal(gross);
    const taxPct = getCsvField(map, "Tax %");
    if (taxPct) yearUpdate.taxPercent = parseOptionalDecimal(taxPct);
    const taxAmt = getCsvField(map, "Tax amount");
    if (taxAmt) yearUpdate.taxAmount = parseOptionalDecimal(taxAmt);
    const svkk = getCsvField(map, "SVKK premium");
    if (svkk) {
      const parsed = parseOptionalDecimal(svkk);
      yearUpdate.svkkPremium = parsed;
      yearUpdate.vkkPremium = parsed;
    }
    const net = getCsvField(map, "Net premium");
    if (net) {
      const parsed = parseOptionalDecimal(net);
      yearUpdate.netPremium = parsed;
      yearUpdate.expectedNetPremium = parsed;
    }
    const vkkComm = getCsvField(map, "VKK commission");
    if (vkkComm) yearUpdate.vkkCommission = parseOptionalDecimal(vkkComm);
    const commAmt = getCsvField(map, "Commission amount");
    if (commAmt) yearUpdate.commissionAmount = parseOptionalDecimal(commAmt);
    const php = getCsvField(map, "Policy Holder Premium");
    if (php) yearUpdate.yearPolicyHolderPremium = parseOptionalDecimal(php);
    const tlf = getCsvField(map, "Two lac floater");
    if (tlf) yearUpdate.twoLacFloater = parseOptionalDecimal(tlf);
    const gmc = getCsvField(map, "Gaam mahajan contribution");
    if (gmc) yearUpdate.gaamMahajanContribution = parseOptionalDecimal(gmc);
    const excess = getCsvField(map, "Excess / short");
    if (excess) yearUpdate.excessShortAmount = parseOptionalDecimal(excess);
    const diff = getCsvField(map, "Diff paid by holder");
    if (diff) yearUpdate.diffPaidByHolder = parseOptionalDecimal(diff);

    if (productTypeRaw) {
      const resolved = resolvePolicyTypeFromCache(productTypeRaw, ctx.typeCache);
      if (resolved) {
        const si = sumInsured ? parseOptionalDecimal(sumInsured) : year.sumInsured;
        const chartId = await resolveImportPolicyChart(tx, resolved.id, si ?? undefined);
        if (chartId) yearUpdate.policyChart = { connect: { id: chartId } };
      }
    }

    if (Object.keys(yearUpdate).length) {
      await tx.policyYear.update({ where: { id: year.id }, data: yearUpdate });
    }

    const membersFromCsv = collectMembersFromCsvMap(map);
    if (membersFromCsv.length > 0) {
      await replaceYearMembersFromCsv(tx, year.id, membersFromCsv);
    }

    const paymentsFromCsv = collectPaymentsFromCsvMap(map);
    if (paymentsFromCsv.length > 0) {
      await replaceYearPaymentsFromCsv(tx, year.id, paymentsFromCsv);
    }
  }

  await syncPolicyListVkkPremium(tx, policy.id);
  await syncPolicyOperationalStatus(tx, {
    policyId: policy.id,
    permissions: ctx.permissions,
    refreshSiblings: true,
  });
}

/** @deprecated Use processLegacyPolicyCsvRow */
export const applyLegacyPolicyCsvRow = processLegacyPolicyCsvRow;

/**
 * Validate or upsert one legacy/v2 policy CSV row according to IMPORT_MODE.
 */
export async function processLegacyPolicyCsvRow(
  header: string[],
  row: string[],
  ctx: LegacyCsvRowContext,
): Promise<CsvUpsertResult> {
  const map = rowToHeaderMap(header, row);
  const refNo = getCsvField(map, "ref no");
  const svkkId = getCsvField(map, "SVKK ID");
  const policyNo = getCsvField(map, "policy no");
  const yearCsv = getCsvField(map, "year");

  if (isPolicyRefNoUpdateMode(ctx.importMode, ctx.updateMode)) {
    if (!ctx.permissions.has("policy:update")) {
      throw new Error("policy:update permission required for CSV update");
    }

    if (isPolicyCourierUpdateMode(ctx.updateMode)) {
      validatePolicyCourierUpdateRow(map);
    } else {
      validatePolicyFullUpdateRow(header, map);
    }

    const { match: policy, conflict } = await resolvePolicyForCsvUpdate(
      prisma,
      { refNo, svkkId, policyNo, year: yearCsv },
      ctx.updateLookupCache,
    );

    if (conflict) throw new Error(conflict);
    if (!policy) {
      throw new Error(`Policy not found (UPDATE_ONLY mode; ref no=${refNo || "—"})`);
    }

    if (ctx.dryRun) return "updated";
    await prisma.$transaction(async (tx) => {
      if (isPolicyCourierUpdateMode(ctx.updateMode)) {
        await updatePolicyCourierCsvRow(tx, header, row, ctx, policy);
      } else {
        await updatePolicyCsvRow(tx, header, row, ctx, policy);
      }
    });
    return "updated";
  }

  const { match: policy, conflict } = await resolvePolicyForCsvImport(prisma, {
    svkkId,
    policyNo,
    refNo,
    year: yearCsv,
  });

  if (conflict) throw new Error(conflict);

  if (policy) {
    if (ctx.importMode === "CREATE_ONLY") {
      throw new Error("Policy already exists (CREATE_ONLY mode)");
    }
    if (ctx.dryRun) return "updated";
    await prisma.$transaction(async (tx) => updatePolicyCsvRow(tx, header, row, ctx));
    return "updated";
  }

  if (ctx.importMode === "UPDATE_ONLY") {
    throw new Error(
      `Policy not found (UPDATE_ONLY mode; SVKK ID=${svkkId || "—"}, policy no=${policyNo || "—"}, ref no=${refNo || "—"})`,
    );
  }

  if (ctx.dryRun) {
    validateCreateRequiredFields(header, row);
    return "created";
  }

  await createPolicyFromCsvRow(header, row, {
    actorUserId: ctx.userId,
    permissions: ctx.permissions,
    scope: ctx.scope,
    typeCache: ctx.typeCache,
    categories: ctx.categories,
    allowNegativeWallet: ctx.allowNegativeWallet === true,
  });
  return "created";
}

/** @deprecated Use processLegacyPolicyCsvRow */
export async function upsertLegacyPolicyCsvRow(
  _tx: Prisma.TransactionClient,
  header: string[],
  row: string[],
  ctx: LegacyCsvRowContext,
): Promise<CsvUpsertResult> {
  return processLegacyPolicyCsvRow(header, row, ctx);
}

export function validateLegacyPolicyCsvRow(
  header: string[],
  row: string[],
  importMode: CsvImportMode = "UPSERT",
): void {
  const map = rowToHeaderMap(header, row);
  const refNo = getCsvField(map, "ref no");
  const svkkId = getCsvField(map, "SVKK ID");
  const policyNo = getCsvField(map, "policy no");

  if (importMode === "UPDATE_ONLY") {
    if (!refNo.trim()) {
      throw new Error("ref no is required for policy update");
    }
    return;
  }

  if (importMode !== "CREATE_ONLY" && !refNo && !svkkId && !policyNo) {
    throw new Error("ref no, SVKK ID, or policy no required");
  }

  if (importMode === "CREATE_ONLY" || importMode === "UPSERT") {
    if (!refNo && !svkkId && !policyNo) {
      validateCreateRequiredFields(header, row);
    }
  }

  collectMembersFromCsvMap(map);
  collectPaymentsFromCsvMap(map);
}
