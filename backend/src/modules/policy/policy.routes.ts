import { Router } from "express";
import { z } from "zod";
import type { Env } from "../../config/env.js";
import { requireAuth } from "../../middlewares/require-auth.js";
import { requireAnyPermission, requirePermission } from "../../middlewares/rbac.js";
import { loadCategoryByKeyMap, resolveCategoryRef } from "../../lib/category-display.js";
import { prisma } from "../../lib/prisma.js";
import {
  createPolicyWithYear,
  allocateNextPolicyPublicId,
  allocateNextPolicyReferenceNo,
  policyYearPaymentsInclude,
  updatePolicySections,
  softDeletePolicy,
  type InsuredPartySectionPatch,
  type PolicySectionPatch,
  type PolicyYearSectionPatch,
} from "./policy.service.js";
import {
  createPolicyBodySchema,
  patchPolicyBodySchema,
  yearValueKeys,
  type PolicyMemberReplaceRow,
  type PaymentReplaceRow,
} from "./policy.schemas.js";
import {
  buildPolicyListWhere,
  distinctFilterOptions,
  POLICY_LIST_EXPORT_MAX_ROWS,
  queryPolicyList,
  type PolicyListQuery,
} from "./policy.list.js";
import {
  buildPoliciesExportCsv,
  buildPoliciesExportRowObjects,
  buildPolicyCsvSample,
  queryPolicyListForExport,
} from "./policy.export-csv.js";
import {
  buildPolicyCsvExportColumnGroups,
  expandExportColumnSelection,
  sanitizeSelectedExportHeaders,
  serializePolicyCsvExportColumnGroups,
} from "./policy-csv-export-column-groups.js";
import { queryPolicyListGrouped } from "./policy.list-grouped.js";
import { AdProductVariant, ChequeStatus, PolicyOperationalStatus } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import { resolveIdempotency, storeIdempotencyResult } from "../../services/idempotency.service.js";
import { maskInsuredParty } from "../../domain/pii.js";
import { overlayInsuredPartyWithPolicySnapshot } from "./policy-holder-snapshot.js";
import { hasPermissionInSet } from "../../services/rbac.service.js";
import { assertOrStripCommissionFields } from "./policy-commission-rbac.js";
import {
  assertGeoFieldsOnWrite,
  assertPolicyReadable,
  buildPolicyReadWhere,
  loadMisScope,
  resolvePolicyReadScopeModule,
} from "../../services/mis-scope.service.js";
import {
  allocateOfflineReferenceNoBatch,
  buildPolicyOfflineBundle,
} from "./policy-offline-bundle.js";
import {
  buildArchivedPolicyReadWhere,
  permanentlyDeleteArchivedPolicy,
  queryArchivedPolicies,
  restoreArchivedPolicy,
} from "./policy-archive.js";
import {
  policyDetailForFormInclude,
  serializePolicyDetailForApi,
  stripCommissionFromPolicyYears,
} from "./policy-detail-read.js";
import { resolvePolicyRenewalStatus } from "./policy-renewal-status.js";
import { queryFuturePremiumPolicyDetails } from "./future-premium-policies.js";
import { ensureGeoDropdowns } from "../dropdowns/ensure-dropdown-options.js";

const POLICY_READ_PERMISSIONS = ["policy:read", "future:read", "future:lookup"] as const;
const POLICY_ARCHIVE_PERMISSIONS = ["policy:delete", "policy:restore", "policy:purge"] as const;

async function loadPolicyReadScope(userId: string, permissions: Set<string>) {
  const module = resolvePolicyReadScopeModule(permissions);
  return loadMisScope(userId, permissions, module);
}

/** Express may provide string | string[] for repeated query keys. */
function queryToStringArray(v: unknown): string[] | undefined {
  if (v == null) return undefined;
  const raw = Array.isArray(v) ? v : [v];
  const out = raw
    .flatMap((x) => String(x).split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  return out.length ? [...new Set(out)] : undefined;
}

const stringArrayQuery = z.preprocess(queryToStringArray, z.array(z.string()).optional());

const adVariantsQuery = z.preprocess((v) => {
  const arr = queryToStringArray(v);
  if (!arr?.length) return undefined;
  const parsed: AdProductVariant[] = [];
  for (const s of arr) {
    const r = z.nativeEnum(AdProductVariant).safeParse(s);
    if (r.success) parsed.push(r.data);
  }
  return parsed.length ? parsed : undefined;
}, z.array(z.nativeEnum(AdProductVariant)).optional());

const policyListFiltersSchema = z.object({
  search: z.string().optional(),
  village: z.string().optional(),
  villages: stringArrayQuery,
  yearLabel: z.string().optional(),
  periodYearText: z.string().optional(),
  periodYearTexts: stringArrayQuery,
  periodMonthText: z.string().optional(),
  periodMonthTexts: stringArrayQuery,
  categoryId: z.string().optional(),
  categoryIds: stringArrayQuery,
  categoryKey: z.string().optional(),
  categoryKeys: stringArrayQuery,
  policyTypeId: z.string().optional(),
  policyTypeIds: stringArrayQuery,
  adProductVariant: z.nativeEnum(AdProductVariant).optional(),
  adProductVariants: adVariantsQuery,
  month: z.coerce.number().min(1).max(12).optional(),
  year: z.coerce.number().min(1990).max(2100).optional(),
  area: z.string().optional(),
  areas: stringArrayQuery,
  sumInsured: z.string().optional(),
  sumInsureds: stringArrayQuery,
  policyGrouping: z.string().trim().max(64).optional(),
  policyGroupings: stringArrayQuery,
  chequeStatus: z.nativeEnum(ChequeStatus).optional(),
  operationalStatus: z.nativeEnum(PolicyOperationalStatus).optional(),
  operationalStatuses: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((v) => {
      if (v == null) return undefined;
      const arr = Array.isArray(v) ? v : v.split(",");
      const out: PolicyOperationalStatus[] = [];
      for (const s of arr) {
        const t = String(s).trim();
        if (!t) continue;
        const r = z.nativeEnum(PolicyOperationalStatus).safeParse(t);
        if (r.success) out.push(r.data);
      }
      return out.length ? out : undefined;
    }),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  renewalPending: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  renewalAsOf: z.string().optional(),
  renewalBucket: z
    .enum(["expired", "due_2", "due_8", "due_30", "due_60", "active", "no_end_date", "pending_all"])
    .optional(),
  sort: z.string().optional(),
  updatedAfter: z.string().optional(),
});

const policyExportQuerySchema = policyListFiltersSchema.extend({
  columns: stringArrayQuery,
});

const policyExportPagedQuerySchema = policyExportQuerySchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const policyListPagedQuerySchema = policyListFiltersSchema.extend({
  cursor: z.string().optional(),
  limit: z.coerce.number().min(1).max(100).default(20),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  /** Default true: one row per SVKK ID with years[]. Set false for flat policy rows (search / carry-forward). */
  groupBySvkk: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v !== "false"),
});

function listFilterFromQuery(q: z.infer<typeof policyListFiltersSchema>): PolicyListQuery {
  return {
    search: q.search,
    village: q.village,
    villages: q.villages,
    yearLabel: q.yearLabel,
    periodYearText: q.periodYearText,
    periodYearTexts: q.periodYearTexts,
    periodMonthText: q.periodMonthText,
    periodMonthTexts: q.periodMonthTexts,
    categoryId: q.categoryId,
    categoryIds: q.categoryIds,
    categoryKey: q.categoryKey,
    categoryKeys: q.categoryKeys,
    policyTypeId: q.policyTypeId,
    policyTypeIds: q.policyTypeIds,
    adProductVariant: q.adProductVariant,
    adProductVariants: q.adProductVariants,
    month: q.month,
    year: q.year,
    area: q.area,
    areas: q.areas,
    sumInsuredStr: q.sumInsured,
    sumInsuredStrs: q.sumInsureds,
    policyGrouping: q.policyGrouping?.trim() || undefined,
    policyGroupings: q.policyGroupings,
    chequeStatus: q.chequeStatus,
    operationalStatus: q.operationalStatus,
    operationalStatuses: q.operationalStatuses,
    dateFrom: q.dateFrom?.trim() || undefined,
    dateTo: q.dateTo?.trim() || undefined,
    renewalPending: q.renewalPending,
    renewalAsOf: q.renewalAsOf?.trim() || undefined,
    renewalBucket: q.renewalBucket,
    sort: q.sort,
    updatedAfter: q.updatedAfter?.trim() || undefined,
  };
}

function preferredYearLabelsFromFilter(q: PolicyListQuery): string[] {
  const periodYearList =
    q.periodYearTexts != null && q.periodYearTexts.length > 0
      ? q.periodYearTexts
      : q.periodYearText?.trim()
        ? [q.periodYearText.trim()]
        : [];
  const yearLabelExtra = q.yearLabel?.trim() ? [q.yearLabel.trim()] : [];
  return [...new Set([...periodYearList, ...yearLabelExtra])];
}

function patchBodyToInput(
  body: z.infer<typeof patchPolicyBodySchema>,
): {
  expectedUpdatedAt?: Date;
  policy: PolicySectionPatch;
  year?: PolicyYearSectionPatch;
  insuredParty?: InsuredPartySectionPatch;
  replaceMembers?: { yearLabel: string; members: PolicyMemberReplaceRow[] };
  replacePayments?: { yearLabel: string; payments: PaymentReplaceRow[] };
} {
  const {
    expectedUpdatedAt,
    insuredParty: partyBody,
    members: membersBody,
    payments: paymentsBody,
    ...rest
  } = body;
  const policy: PolicySectionPatch = {};
  if (rest.policyNo !== undefined) policy.policyNo = rest.policyNo;
  if (rest.policyTypeId !== undefined) policy.policyTypeId = rest.policyTypeId;
  if (rest.categoryId !== undefined) policy.categoryId = rest.categoryId;
  if (rest.village !== undefined) policy.village = rest.village;
  if (rest.pod !== undefined) policy.pod = rest.pod;
  if (rest.addressLine1 !== undefined) policy.addressLine1 = rest.addressLine1;
  if (rest.addressLine2 !== undefined) policy.addressLine2 = rest.addressLine2;
  if (rest.addressLine3 !== undefined) policy.addressLine3 = rest.addressLine3;
  if (rest.addressLine4 !== undefined) policy.addressLine4 = rest.addressLine4;
  if (rest.city !== undefined) policy.city = rest.city;
  if (rest.state !== undefined) policy.state = rest.state;
  if (rest.pincode !== undefined) policy.pincode = rest.pincode;
  if (rest.contactPhone !== undefined) policy.contactPhone = rest.contactPhone;
  if (rest.whatsappNo !== undefined) policy.whatsappNo = rest.whatsappNo;
  if (rest.nomineeName !== undefined) policy.nomineeName = rest.nomineeName;
  if (rest.nomineeRelation !== undefined) policy.nomineeRelation = rest.nomineeRelation;
  if (rest.nomineeDateOfBirth !== undefined) policy.nomineeDateOfBirth = rest.nomineeDateOfBirth;
  if (rest.loanRef !== undefined) policy.loanRef = rest.loanRef;
  if (rest.courierTracking !== undefined) policy.courierTracking = rest.courierTracking;
  if (rest.remarks !== undefined) policy.remarks = rest.remarks;
  if (rest.adProductVariant !== undefined) policy.adProductVariant = rest.adProductVariant;
  if (rest.insuranceCompany !== undefined) policy.insuranceCompany = rest.insuranceCompany;
  if (rest.tpa !== undefined) policy.tpa = rest.tpa;
  if (rest.categoryText !== undefined) policy.categoryText = rest.categoryText;
  if (rest.holderRelationship !== undefined) policy.holderRelationship = rest.holderRelationship;
  if (rest.holderGender !== undefined) policy.holderGender = rest.holderGender;
  if (rest.holderAge !== undefined) policy.holderAge = rest.holderAge;
  if (rest.holderJoiningDate !== undefined) policy.holderJoiningDate = rest.holderJoiningDate;
  if (rest.holderAddOns !== undefined) policy.holderAddOns = rest.holderAddOns;
  if (rest.personsInsuredCount !== undefined) policy.personsInsuredCount = rest.personsInsuredCount;
  if (rest.area !== undefined) policy.area = rest.area;
  if (rest.referenceNo !== undefined) policy.referenceNo = rest.referenceNo;
  if (rest.mobileSecondary !== undefined) policy.mobileSecondary = rest.mobileSecondary;
  if (rest.policyGrouping !== undefined) policy.policyGrouping = rest.policyGrouping;
  if (rest.policyUrl !== undefined) policy.policyUrl = rest.policyUrl;
  if (rest.policyUrl2 !== undefined) policy.policyUrl2 = rest.policyUrl2;
  if (rest.loanStatus !== undefined) policy.loanStatus = rest.loanStatus;
  if (rest.loanAmount !== undefined) policy.loanAmount = rest.loanAmount;
  if (rest.loanRepaymentAmount !== undefined) policy.loanRepaymentAmount = rest.loanRepaymentAmount;
  if (rest.loanPendingAmount !== undefined) policy.loanPendingAmount = rest.loanPendingAmount;
  if (rest.policyBankHolderName !== undefined) policy.policyBankHolderName = rest.policyBankHolderName;
  if (rest.policyBankAccountNo !== undefined) policy.policyBankAccountNo = rest.policyBankAccountNo;
  if (rest.policyBankIfsc !== undefined) policy.policyBankIfsc = rest.policyBankIfsc;
  if (rest.policyBankBranch !== undefined) policy.policyBankBranch = rest.policyBankBranch;
  if (rest.policyBankName !== undefined) policy.policyBankName = rest.policyBankName;
  if (rest.refundChequeAmount !== undefined) policy.refundChequeAmount = rest.refundChequeAmount;
  if (rest.refundChequeNo !== undefined) policy.refundChequeNo = rest.refundChequeNo;
  if (rest.refundChequeDate !== undefined) policy.refundChequeDate = rest.refundChequeDate;
  if (rest.previousPolicyNo !== undefined) policy.previousPolicyNo = rest.previousPolicyNo;
  if (rest.previousEndDate !== undefined) policy.previousEndDate = rest.previousEndDate;
  if (rest.policyGroup !== undefined) policy.policyGroup = rest.policyGroup;
  if (rest.cdAccountUsed !== undefined) policy.cdAccountUsed = rest.cdAccountUsed;
  if (rest.cdAmount !== undefined) policy.cdAmount = rest.cdAmount;
  if (rest.dateOfSubmission !== undefined) policy.dateOfSubmission = rest.dateOfSubmission;
  if (rest.courierStatus !== undefined) policy.courierStatus = rest.courierStatus;
  if (rest.courierDate !== undefined) policy.courierDate = rest.courierDate;
  if (rest.courierCompany !== undefined) policy.courierCompany = rest.courierCompany;
  if (rest.podNumber !== undefined) policy.podNumber = rest.podNumber;
  if (rest.courierAddress !== undefined) policy.courierAddress = rest.courierAddress;
  if (rest.periodYearText !== undefined) policy.periodYearText = rest.periodYearText;
  if (rest.periodMonthText !== undefined) policy.periodMonthText = rest.periodMonthText;
  if (rest.operationalStatus !== undefined) policy.operationalStatus = rest.operationalStatus;
  if (rest.statusRemark !== undefined) policy.statusRemark = rest.statusRemark;

  let insuredParty: InsuredPartySectionPatch | undefined;
  if (partyBody) {
    const entries = Object.entries(partyBody).filter(([, v]) => v !== undefined);
    if (entries.length > 0) {
      insuredParty = Object.fromEntries(entries) as InsuredPartySectionPatch;
    }
  }

  const replaceMembers =
    membersBody != null && membersBody.length > 0 && rest.yearLabel
      ? { yearLabel: rest.yearLabel, members: membersBody }
      : undefined;

  const replacePayments =
    paymentsBody !== undefined && rest.yearLabel
      ? { yearLabel: rest.yearLabel, payments: paymentsBody }
      : undefined;

  const raw = rest as Record<string, unknown>;
  const hasYear =
    Boolean(rest.yearLabel) &&
    (rest.policyChartId !== undefined || yearValueKeys.some((k) => raw[k] !== undefined));
  if (!hasYear) {
    return {
      policy,
      ...(insuredParty ? { insuredParty } : {}),
      ...(replaceMembers ? { replaceMembers } : {}),
      ...(replacePayments ? { replacePayments } : {}),
      ...(expectedUpdatedAt != null ? { expectedUpdatedAt } : {}),
    };
  }
  const year: PolicyYearSectionPatch = { yearLabel: rest.yearLabel! };
  if (rest.policyChartId !== undefined) {
    year.policyChartId = rest.policyChartId;
  }
  for (const k of yearValueKeys) {
    const v = raw[k];
    if (v !== undefined) {
      Object.assign(year, { [k]: v });
    }
  }
  return {
    policy,
    year,
    ...(insuredParty ? { insuredParty } : {}),
    ...(replaceMembers ? { replaceMembers } : {}),
    ...(replacePayments ? { replacePayments } : {}),
    ...(expectedUpdatedAt != null ? { expectedUpdatedAt } : {}),
  };
}

function maskPolicyInsuredParty(
  permissions: Set<string>,
  policy: {
    insuredParty: {
      name: string;
      dateOfBirth?: Date | null;
      pan?: string | null;
      aadhaarNo?: string | null;
      customerId?: string | null;
      email?: string | null;
      mobile?: string | null;
    };
    holderName?: string | null;
    holderDateOfBirth?: Date | null;
    holderPan?: string | null;
    holderAadhaarNo?: string | null;
    holderCustomerId?: string | null;
    holderEmail?: string | null;
    holderMobile?: string | null;
  },
) {
  return maskInsuredParty(
    permissions,
    overlayInsuredPartyWithPolicySnapshot(policy.insuredParty, policy) ?? null,
  );
}

export function createPolicyRouter(env: Env) {
  const r = Router();
  r.use(requireAuth(env));

  r.post("/", requirePermission("policy:create"), async (req, res, next) => {
    try {
      const idemKey = req.header("idempotency-key")?.trim();
      if (idemKey) {
        const idem = await resolveIdempotency(req.userId!, idemKey, req.body);
        if (idem.hit === "conflict") {
          return res.status(409).json({
            success: false,
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key was reused with a different request body",
          });
        }
        if (idem.hit === "same" && idem.responseJson) {
          return res.status(idem.httpStatus ?? 201).type("json").send(idem.responseJson);
        }
      }

      const body = createPolicyBodySchema.parse(req.body);
      assertOrStripCommissionFields(
        body,
        hasPermissionInSet(req.permissions!, "policy:commission"),
      );
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      assertGeoFieldsOnWrite(
        { village: body.village, area: body.area },
        scope,
        req.permissions!,
        "policy",
      );
      await ensureGeoDropdowns({
        villages: [body.village],
        areas: [body.area],
        cities: [body.city],
      });
      const out = await createPolicyWithYear({
        actorUserId: req.userId!,
        permissions: req.permissions!,
        ...body,
      });
      const json = JSON.stringify(out);
      if (idemKey) {
        await storeIdempotencyResult(req.userId!, idemKey, req.body, json, 201);
      }
      res.status(201).type("json").send(json);
    } catch (e) {
      next(e);
    }
  });

  r.get(
    "/filters",
    requireAnyPermission([...POLICY_READ_PERMISSIONS]),
    async (req, res, next) => {
      try {
        const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
        const fq = z
          .object({
            village: z.string().optional(),
            villages: stringArrayQuery,
          })
          .parse(req.query);
        const scopeWhere = buildPolicyReadWhere(
          scope,
          fq.village,
          req.userId!,
          req.permissions!,
          fq.villages,
        );
        const options = await distinctFilterOptions(scopeWhere);
        res.json(options);
      } catch (e) {
        next(e);
      }
    },
  );

  r.post(
    "/bulk-delete",
    requirePermission("policy:delete"),
    async (req, res, next) => {
      try {
        const body = z
          .object({ ids: z.array(z.string().min(1)).min(1).max(200) })
          .parse(req.body);
        const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
        for (const id of body.ids) {
          const existing = await prisma.policy.findUnique({
            where: { id, deletedAt: null },
            select: { id: true, village: true, area: true, createdById: true },
          });
          if (!existing) {
            throw new AppError("NOT_FOUND", `Policy not found: ${id}`, 404);
          }
          assertPolicyReadable(existing, req.userId!, req.permissions!, scope);
        }
        for (const id of body.ids) {
          await softDeletePolicy({ actorUserId: req.userId!, policyId: id });
        }
        res.json({ ok: true, count: body.ids.length });
      } catch (e) {
        next(e);
      }
    },
  );

  r.get("/", requireAnyPermission([...POLICY_READ_PERMISSIONS]), async (req, res, next) => {
    try {
      const q = policyListPagedQuerySchema.parse(req.query);

      const usePage = q.page != null;
      const listFilter = listFilterFromQuery(q);

      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const where = await buildPolicyListWhere(scope, req.userId!, req.permissions!, listFilter);
      const listArgs = {
        where,
        sort: listFilter.sort,
        page: usePage ? q.page : undefined,
        pageSize: q.pageSize,
        usePage,
        cursor: q.cursor,
        limit: q.limit,
      };
      const out = q.groupBySvkk
        ? await queryPolicyListGrouped(listArgs)
        : await queryPolicyList(listArgs);
      const mapItem = (r: (typeof out.items)[number]) => ({
        ...r,
        insuredParty: maskPolicyInsuredParty(req.permissions!, r),
      });
      if ("nextCursor" in out) {
        res.json({
          items: out.items.map(mapItem),
          nextCursor: out.nextCursor,
        });
      } else {
        res.json({
          items: out.items.map(mapItem),
          total: out.total,
          page: out.page,
          pageSize: out.pageSize,
          totalPages: out.totalPages,
          ...("sumVkkPremium" in out
            ? {
                sumVkkPremium: out.sumVkkPremium,
                sumNetPremium: out.sumNetPremium,
              }
            : {}),
        });
      }
    } catch (e) {
      next(e);
    }
  });

  r.get("/export-sample.csv", requirePermission("upload:csv"), async (_req, res, next) => {
    try {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="policies-import-sample.csv"');
      res.send(buildPolicyCsvSample());
    } catch (e) {
      next(e);
    }
  });

  r.get("/export-sample-policy-update.csv", requirePermission("upload:csv"), async (_req, res, next) => {
    try {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="policies-update-sample.csv"',
      );
      res.send(buildPolicyCsvSample());
    } catch (e) {
      next(e);
    }
  });

  r.get("/export-columns", requirePermission("policy:export"), async (req, res, next) => {
    try {
      const includeCommission = hasPermissionInSet(req.permissions!, "policy:commission");
      const groups = buildPolicyCsvExportColumnGroups({ includeCommission });
      res.json({ groups: serializePolicyCsvExportColumnGroups(groups) });
    } catch (e) {
      next(e);
    }
  });

  r.get("/export.json", requirePermission("policy:export"), async (req, res, next) => {
    try {
      const q = policyExportPagedQuerySchema.parse(req.query);
      const listFilter = listFilterFromQuery(q);
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const where = await buildPolicyListWhere(scope, req.userId!, req.permissions!, listFilter);
      const [total, rows] = await Promise.all([
        prisma.policy.count({ where }),
        queryPolicyListForExport({
          where,
          sort: listFilter.sort,
          page: q.page,
          pageSize: q.pageSize,
        }),
      ]);
      const categoryByKey = await loadCategoryByKeyMap();
      const includeCommission = hasPermissionInSet(req.permissions!, "policy:commission");
      const columnGroups = buildPolicyCsvExportColumnGroups({ includeCommission });
      const selectedHeaders = q.columns?.length
        ? sanitizeSelectedExportHeaders(
            expandExportColumnSelection(columnGroups, q.columns),
            includeCommission,
          )
        : undefined;
      const items = buildPoliciesExportRowObjects(
        rows,
        req.permissions!,
        preferredYearLabelsFromFilter(listFilter),
        categoryByKey,
        selectedHeaders,
      );
      const totalPages = total > 0 ? Math.ceil(total / q.pageSize) : 0;
      res.json({
        items,
        total,
        page: q.page,
        pageSize: q.pageSize,
        totalPages,
      });
    } catch (e) {
      next(e);
    }
  });

  r.get("/export.csv", requirePermission("policy:export"), async (req, res, next) => {
    try {
      const q = policyExportQuerySchema.parse(req.query);
      const listFilter = listFilterFromQuery(q);
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const where = await buildPolicyListWhere(scope, req.userId!, req.permissions!, listFilter);
      const rows = await queryPolicyListForExport({ where, sort: listFilter.sort });
      if (rows.length === POLICY_LIST_EXPORT_MAX_ROWS) {
        const totalMatching = await prisma.policy.count({ where });
        if (totalMatching > POLICY_LIST_EXPORT_MAX_ROWS) {
          res.setHeader("X-Export-Truncated", "true");
        }
      }
      const categoryByKey = await loadCategoryByKeyMap();
      const includeCommission = hasPermissionInSet(req.permissions!, "policy:commission");
      const columnGroups = buildPolicyCsvExportColumnGroups({ includeCommission });
      const selectedHeaders = q.columns?.length
        ? sanitizeSelectedExportHeaders(
            expandExportColumnSelection(columnGroups, q.columns),
            includeCommission,
          )
        : undefined;
      const csv = buildPoliciesExportCsv(
        rows,
        req.permissions!,
        preferredYearLabelsFromFilter(listFilter),
        categoryByKey,
        selectedHeaders,
      );
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="policies-export.csv"');
      res.send(csv);
    } catch (e) {
      next(e);
    }
  });

  r.get("/next-svkk-id", requirePermission("policy:create"), async (req, res, next) => {
    try {
      const q = z
        .object({
          policyGrouping: z.string().trim().min(1),
          month: z.string().trim().min(1),
        })
        .parse(req.query);
      const svkkPublicId = await allocateNextPolicyPublicId({
        policyGrouping: q.policyGrouping,
        month: q.month,
      });
      res.json({ svkkPublicId });
    } catch (e) {
      next(e);
    }
  });

  r.get("/next-reference-no", requirePermission("policy:create"), async (req, res, next) => {
    try {
      const q = z
        .object({
          policyGrouping: z.string().trim().min(1),
          month: z.string().trim().min(1),
          year: z.string().trim().min(1),
        })
        .parse(req.query);
      const referenceNo = await allocateNextPolicyReferenceNo({
        policyGrouping: q.policyGrouping,
        month: q.month,
        year: q.year,
      });
      res.json({ referenceNo });
    } catch (e) {
      next(e);
    }
  });

  r.get(
    "/offline-bundle",
    requireAnyPermission([...POLICY_READ_PERMISSIONS]),
    async (req, res, next) => {
      try {
        const q = z
          .object({
            yearFrom: z.string().optional(),
            limit: z.coerce.number().int().min(1).max(500).optional(),
            offset: z.coerce.number().int().min(0).optional(),
            updatedAfter: z.string().optional(),
            allYears: z
              .enum(["true", "false"])
              .optional()
              .transform((v) => v === "true"),
            includeDetails: z
              .enum(["true", "false"])
              .optional()
              .transform((v) => v !== "false"),
          })
          .parse(req.query);
        const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
        const bundle = await buildPolicyOfflineBundle({
          userId: req.userId!,
          permissions: req.permissions!,
          scope,
          query: q,
        });
        res.json(bundle);
      } catch (e) {
        next(e);
      }
    },
  );

  r.post(
    "/offline-id-batch",
    requirePermission("policy:create"),
    async (req, res, next) => {
      try {
        const q = z
          .object({
            count: z.coerce.number().int().min(1).max(50).default(20),
            policyGrouping: z.string().optional(),
            month: z.string().optional(),
            year: z.string().optional(),
          })
          .parse({ ...req.query, ...req.body });
        const referenceNos = await allocateOfflineReferenceNoBatch(q);
        res.json({ referenceNos });
      } catch (e) {
        next(e);
      }
    },
  );

  r.get(
    "/archived",
    requireAnyPermission([...POLICY_ARCHIVE_PERMISSIONS]),
    async (req, res, next) => {
      try {
        const q = z
          .object({
            page: z.coerce.number().int().min(1).default(1),
            pageSize: z.coerce.number().int().min(1).max(100).default(25),
            search: z.string().optional(),
            village: z.string().optional(),
            villages: stringArrayQuery,
          })
          .parse(req.query);
        const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
        const where = buildArchivedPolicyReadWhere(
          scope,
          q.village,
          req.userId!,
          req.permissions!,
          q.villages,
        );
        const out = await queryArchivedPolicies({
          where,
          page: q.page,
          pageSize: q.pageSize,
          search: q.search,
        });
        res.json({
          ...out,
          items: out.items.map((r) => {
            const insuredParty = maskInsuredParty(req.permissions!, r.insuredParty) ?? r.insuredParty;
            return {
              ...r,
              insuredParty,
              displayHolderName:
                r.holderName?.trim() ||
                (typeof insuredParty.name === "string" ? insuredParty.name : r.insuredParty.name),
            };
          }),
        });
      } catch (e) {
        next(e);
      }
    },
  );

  r.post("/:id/restore", requirePermission("policy:restore"), async (req, res, next) => {
    try {
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const existing = await prisma.policy.findFirst({
        where: { id: String(req.params.id), deletedAt: { not: null } },
        select: { id: true, village: true, area: true, createdById: true },
      });
      if (!existing) throw new AppError("NOT_FOUND", "Archived policy not found", 404);
      assertPolicyReadable(existing, req.userId!, req.permissions!, scope);

      const body = z
        .object({ allowNegativeWallet: z.boolean().optional() })
        .parse(req.body ?? {});
      const row = await restoreArchivedPolicy({
        actorUserId: req.userId!,
        policyId: String(req.params.id),
        allowNegativeWallet: body.allowNegativeWallet === true,
      });
      res.json({ id: row.id, policyNo: row.policyNo, referenceNo: row.referenceNo });
    } catch (e) {
      next(e);
    }
  });

  r.delete("/:id/permanent", requirePermission("policy:purge"), async (req, res, next) => {
    try {
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const existing = await prisma.policy.findFirst({
        where: { id: String(req.params.id), deletedAt: { not: null } },
        select: { id: true, village: true, area: true, createdById: true },
      });
      if (!existing) throw new AppError("NOT_FOUND", "Archived policy not found", 404);
      assertPolicyReadable(existing, req.userId!, req.permissions!, scope);

      await permanentlyDeleteArchivedPolicy({
        actorUserId: req.userId!,
        policyId: String(req.params.id),
      });
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  });

  r.post(
    "/bulk-restore",
    requirePermission("policy:restore"),
    async (req, res, next) => {
      try {
        const body = z
          .object({
            ids: z.array(z.string().min(1)).min(1).max(200),
            allowNegativeWallet: z.boolean().optional(),
          })
          .parse(req.body);
        const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
        for (const id of body.ids) {
          const existing = await prisma.policy.findFirst({
            where: { id, deletedAt: { not: null } },
            select: { id: true, village: true, area: true, createdById: true },
          });
          if (!existing) {
            throw new AppError("NOT_FOUND", `Archived policy not found: ${id}`, 404);
          }
          assertPolicyReadable(existing, req.userId!, req.permissions!, scope);
        }
        for (const id of body.ids) {
          await restoreArchivedPolicy({
            actorUserId: req.userId!,
            policyId: id,
            allowNegativeWallet: body.allowNegativeWallet === true,
          });
        }
        res.json({ ok: true, count: body.ids.length });
      } catch (e) {
        next(e);
      }
    },
  );

  r.post(
    "/bulk-purge",
    requirePermission("policy:purge"),
    async (req, res, next) => {
      try {
        const body = z
          .object({ ids: z.array(z.string().min(1)).min(1).max(200) })
          .parse(req.body);
        const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
        for (const id of body.ids) {
          const existing = await prisma.policy.findFirst({
            where: { id, deletedAt: { not: null } },
            select: { id: true, village: true, area: true, createdById: true },
          });
          if (!existing) {
            throw new AppError("NOT_FOUND", `Archived policy not found: ${id}`, 404);
          }
          assertPolicyReadable(existing, req.userId!, req.permissions!, scope);
        }
        for (const id of body.ids) {
          await permanentlyDeleteArchivedPolicy({ actorUserId: req.userId!, policyId: id });
        }
        res.json({ ok: true, count: body.ids.length });
      } catch (e) {
        next(e);
      }
    },
  );

  r.get(
    "/future-premium/details",
    requirePermission("future:read"),
    async (req, res, next) => {
      try {
        const q = policyListFiltersSchema.parse(req.query);
        const listFilter = listFilterFromQuery(q);
        if (!listFilter.sort) {
          listFilter.sort = "periodYearText_desc";
        }
        const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
        const where = await buildPolicyListWhere(scope, req.userId!, req.permissions!, listFilter);
        const result = await queryFuturePremiumPolicyDetails(
          where,
          listFilter.sort,
          req.permissions!,
        );
        res.json(result);
      } catch (e) {
        next(e);
      }
    },
  );

  r.get("/:id", requireAnyPermission([...POLICY_READ_PERMISSIONS]), async (req, res, next) => {
    try {
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const row = await prisma.policy.findFirst({
        where: { id: String(req.params.id), deletedAt: null },
        include: policyDetailForFormInclude,
      });
      if (!row) throw new AppError("NOT_FOUND", "Policy not found", 404);
      assertPolicyReadable(row, req.userId!, req.permissions!, scope);
      stripCommissionFromPolicyYears(row, req.permissions!);
      const categoryByKey = await loadCategoryByKeyMap();
      const category = resolveCategoryRef(row.category, row.categoryText, categoryByKey);
      const renewalStatus = await resolvePolicyRenewalStatus(row);
      res.json(serializePolicyDetailForApi(row, req.permissions!, category, renewalStatus));
    } catch (e) {
      next(e);
    }
  });

  r.patch("/:id", requirePermission("policy:update"), async (req, res, next) => {
    try {
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const existing = await prisma.policy.findUnique({
        where: { id: String(req.params.id) },
        select: { id: true, village: true, area: true, createdById: true },
      });
      if (!existing) throw new AppError("NOT_FOUND", "Policy not found", 404);
      assertPolicyReadable(existing, req.userId!, req.permissions!, scope);

      const parsed = patchPolicyBodySchema.parse(req.body);
      const { policy, year, expectedUpdatedAt, insuredParty, replaceMembers, replacePayments } =
        patchBodyToInput(parsed);
      req.log.debug(
        {
          policyId: String(req.params.id),
          policyTypeId: policy?.policyTypeId ?? null,
          policyChartId: year?.policyChartId ?? null,
          adProductVariant: policy?.adProductVariant ?? null,
          yearLabel: year?.yearLabel ?? null,
        },
        "policy patch request",
      );
      // Align with CREATE: `policy:commission` is UI/read-only. Strip nulls from
      // clients that clear hidden fields; accept/fill calculated commission so
      // saves stay correct without the permission.
      assertOrStripCommissionFields(
        year,
        hasPermissionInSet(req.permissions!, "policy:commission"),
      );
      assertGeoFieldsOnWrite(
        {
          village: policy?.village !== undefined ? policy.village : existing.village,
          area: policy?.area !== undefined ? policy.area : existing.area,
        },
        scope,
        req.permissions!,
        "policy",
      );
      const row = await updatePolicySections({
        actorUserId: req.userId!,
        policyId: String(req.params.id),
        expectedUpdatedAt: expectedUpdatedAt ?? undefined,
        policy,
        year,
        insuredParty,
        replaceMembers,
        replacePayments,
        allowNegativeWallet: parsed.allowNegativeWallet === true,
        permissions: req.permissions!,
      });
      res.json({
        ...row,
        insuredParty: maskPolicyInsuredParty(req.permissions!, row),
      });
    } catch (e) {
      next(e);
    }
  });

  r.delete("/:id", requirePermission("policy:delete"), async (req, res, next) => {
    try {
      const scope = await loadPolicyReadScope(req.userId!, req.permissions!);
      const existing = await prisma.policy.findUnique({
        where: { id: String(req.params.id) },
        select: { id: true, village: true, createdById: true },
      });
      if (!existing) throw new AppError("NOT_FOUND", "Policy not found", 404);
      assertPolicyReadable(existing, req.userId!, req.permissions!, scope);

      await softDeletePolicy({
        actorUserId: req.userId!,
        policyId: String(req.params.id),
      });
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  });

  return r;
}
