import { Prisma, type PolicyOperationalStatus } from "@prisma/client";
import {
  loadCategoryByKeyMap,
  resolveCategoryRef,
  type CategoryRef,
} from "../../lib/category-display.js";
import { prisma } from "../../lib/prisma.js";
import {
  buildPolicyListWhere,
  parsePolicyListOrderBy,
  sumFilteredPolicyPremiums,
  type PolicyListArgs,
  type PolicyListQuery,
} from "./policy.list.js";
import type { MisScope } from "../../services/mis-scope.service.js";
import { applyDisplayYearLabels } from "./policy-year-display.js";
import { resolvePolicyHolderName, resolvePolicyHolderCustomerId, resolvePolicyHolderEmail, resolvePolicyHolderMobile } from "./policy-holder-snapshot.js";
import {
  classifyPolicyRenewalStatus,
  comparePolicyRecencyDesc,
  pickLatestPolicy,
  type PolicyRenewalStatus,
  utcDayStart,
} from "./renewal-pending.js";

export type PolicyListYearEntry = {
  policyId: string;
  yearLabel: string;
  /** Set when multiple policies share the same yearLabel under one SVKK ID. */
  displayYearLabel?: string;
  referenceNo: string | null;
  policyNo: string | null;
  vkkPremium: Prisma.Decimal | null;
  sumInsured: Prisma.Decimal | null;
  /** Backend source of truth for renewal tags. */
  renewalStatus: PolicyRenewalStatus;
  /** Stored operational status (separate from renewal). */
  operationalStatus: PolicyOperationalStatus;
};

export type PolicyListGroupedItem = {
  svkkPublicId: string;
  insuredParty: {
    id: string;
    svkkPublicId: string;
    name: string;
    mobile: string;
    email: string | null;
    customerId: string | null;
    pan: string | null;
  };
  primaryPolicyId: string;
  policyNo: string | null;
  referenceNo: string | null;
  village: string | null;
  area: string | null;
  remarks: string | null;
  periodMonthText: string | null;
  periodYearText: string | null;
  whatsappNo: string | null;
  policyGrouping: string | null;
  personsInsuredCount: number | null;
  adProductVariant: string | null;
  policyType: { id: string; name: string; key: string };
  category: { id: string; key: string; name: string } | null;
  categoryText: string | null;
  years: PolicyListYearEntry[];
};

const policyInclude = {
  insuredParty: true,
  policyType: true,
  category: { select: { id: true, key: true, name: true } },
  years: {
    where: { deletedAt: null },
    take: 1,
    orderBy: { yearLabel: "desc" as const },
    select: {
      yearLabel: true,
      sumInsured: true,
      vkkPremium: true,
      policyEnd: true,
    },
  },
} satisfies Prisma.PolicyInclude;

type PolicyRow = Prisma.PolicyGetPayload<{ include: typeof policyInclude }>;

type PartyRecencyRow = {
  id: string;
  insuredPartyId: string;
  periodYearText: string | null;
  createdAt: Date;
  years: Array<{ policyEnd: Date | null }>;
};

function yearLabelFromPolicy(p: PolicyRow): string {
  return p.periodYearText?.trim() || p.years[0]?.yearLabel?.trim() || "";
}

function pickPrimaryPolicy(policies: PolicyRow[]): PolicyRow {
  return pickLatestPolicy(policies)!;
}

function toYearEntry(
  p: PolicyRow,
  renewalStatus: PolicyRenewalStatus,
): PolicyListYearEntry | null {
  const yearLabel = yearLabelFromPolicy(p);
  if (!yearLabel) return null;
  const y0 = p.years[0];
  return {
    policyId: p.id,
    yearLabel,
    referenceNo: p.referenceNo,
    policyNo: p.policyNo,
    vkkPremium: y0?.vkkPremium ?? p.listVkkPremium,
    sumInsured: y0?.sumInsured ?? null,
    renewalStatus,
    operationalStatus: p.operationalStatus,
  };
}

function buildGroupedItem(
  partyId: string,
  policies: PolicyRow[],
  categoryByKey: Map<string, CategoryRef>,
  partyRecency: PartyRecencyRow[],
  asOf: Date,
): PolicyListGroupedItem | null {
  if (policies.length === 0) return null;
  const primary = pickPrimaryPolicy(policies);
  const party = primary.insuredParty;
  const latestId = pickLatestPolicy(partyRecency)?.id;
  const years = applyDisplayYearLabels(
    policies
      .map((p) => {
        const isLatest = p.id === latestId;
        const policyEnd = p.years[0]?.policyEnd ?? null;
        const renewalStatus = classifyPolicyRenewalStatus({ isLatest, policyEnd, asOf });
        return toYearEntry(p, renewalStatus);
      })
      .filter((y): y is PolicyListYearEntry => y != null)
      .sort((a, b) => {
        const pa = policies.find((p) => p.id === a.policyId)!;
        const pb = policies.find((p) => p.id === b.policyId)!;
        return comparePolicyRecencyDesc(pa, pb);
      }),
  );
  if (years.length === 0) return null;

  return {
    svkkPublicId: party.svkkPublicId,
    insuredParty: {
      id: party.id,
      svkkPublicId: party.svkkPublicId,
      name: resolvePolicyHolderName(primary, party),
      mobile: resolvePolicyHolderMobile(primary, party) ?? party.mobile,
      email: resolvePolicyHolderEmail(primary, party),
      customerId: resolvePolicyHolderCustomerId(primary, party),
      pan: party.pan,
    },
    primaryPolicyId: primary.id,
    policyNo: years[0]?.policyNo ?? primary.policyNo,
    referenceNo: primary.referenceNo,
    village: primary.village,
    area: primary.area,
    remarks: primary.remarks,
    periodMonthText: primary.periodMonthText,
    periodYearText: primary.periodYearText ?? years[0]?.yearLabel ?? null,
    whatsappNo: primary.whatsappNo,
    policyGrouping: primary.policyGrouping,
    personsInsuredCount: primary.personsInsuredCount,
    adProductVariant: primary.adProductVariant,
    policyType: {
      id: primary.policyType.id,
      name: primary.policyType.name,
      key: primary.policyType.key,
    },
    category: resolveCategoryRef(primary.category, primary.categoryText, categoryByKey),
    categoryText: primary.categoryText,
    years,
  };
}

async function countInsuredPartiesWithPolicies(where: Prisma.PolicyWhereInput): Promise<number> {
  return prisma.insuredParty.count({
    where: { policies: { some: where } },
  });
}

type PartyPageOrder = Prisma.InsuredPartyOrderByWithRelationInput;

function partyOrderFromSort(sort: string | undefined): PartyPageOrder {
  switch (sort) {
    case "svkkId":
      return { svkkPublicId: "asc" };
    case "svkkId_desc":
      return { svkkPublicId: "desc" };
    default:
      return { svkkPublicId: "asc" };
  }
}

async function pageInsuredPartyIdsByPartySort(
  where: Prisma.PolicyWhereInput,
  sort: string | undefined,
  skip: number,
  take: number,
): Promise<string[]> {
  const rows = await prisma.insuredParty.findMany({
    where: { policies: { some: where } },
    orderBy: partyOrderFromSort(sort),
    skip,
    take,
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

const PARTY_SORT_KEYS = new Set([
  // Only identity fields that live on InsuredParty (not policy contact snapshots).
  "svkkId",
  "svkkId_desc",
]);

async function pageInsuredPartyIdsByDistinctPolicy(
  where: Prisma.PolicyWhereInput,
  sort: string | undefined,
  skip: number,
  take: number,
): Promise<string[]> {
  const rows = await prisma.policy.findMany({
    where,
    distinct: ["insuredPartyId"],
    orderBy: parsePolicyListOrderBy(sort),
    skip,
    take,
    select: { insuredPartyId: true },
  });
  return rows.map((r) => r.insuredPartyId);
}

async function pageInsuredPartyIds(
  where: Prisma.PolicyWhereInput,
  sort: string | undefined,
  skip: number,
  take: number,
): Promise<string[]> {
  if (sort && PARTY_SORT_KEYS.has(sort)) {
    return pageInsuredPartyIdsByPartySort(where, sort, skip, take);
  }
  return pageInsuredPartyIdsByDistinctPolicy(where, sort, skip, take);
}

async function fetchPoliciesForParties(
  where: Prisma.PolicyWhereInput,
  partyIds: string[],
): Promise<PolicyRow[]> {
  if (partyIds.length === 0) return [];
  return prisma.policy.findMany({
    where: { AND: [where, { insuredPartyId: { in: partyIds } }] },
    include: policyInclude,
    orderBy: [{ periodYearText: "desc" }, { createdAt: "desc" }, { id: "desc" }],
  });
}

/** All non-deleted policies for parties — used to decide latest / Renewed status. */
async function fetchPartyRecency(partyIds: string[]): Promise<PartyRecencyRow[]> {
  if (partyIds.length === 0) return [];
  return prisma.policy.findMany({
    where: { deletedAt: null, insuredPartyId: { in: partyIds } },
    select: {
      id: true,
      insuredPartyId: true,
      periodYearText: true,
      createdAt: true,
      years: {
        where: { deletedAt: null },
        take: 1,
        orderBy: { yearLabel: "desc" as const },
        select: { policyEnd: true },
      },
    },
  });
}

function groupPoliciesByParty(policies: PolicyRow[]): Map<string, PolicyRow[]> {
  const map = new Map<string, PolicyRow[]>();
  for (const p of policies) {
    const list = map.get(p.insuredPartyId) ?? [];
    list.push(p);
    map.set(p.insuredPartyId, list);
  }
  return map;
}

function assembleGroupedPage(
  partyIds: string[],
  policies: PolicyRow[],
  categoryByKey: Map<string, CategoryRef>,
  recencyByParty: Map<string, PartyRecencyRow[]>,
  asOf: Date,
): PolicyListGroupedItem[] {
  const byParty = groupPoliciesByParty(policies);
  const items: PolicyListGroupedItem[] = [];
  for (const partyId of partyIds) {
    const group = byParty.get(partyId);
    if (!group) continue;
    const item = buildGroupedItem(
      partyId,
      group,
      categoryByKey,
      recencyByParty.get(partyId) ?? [],
      asOf,
    );
    if (item) items.push(item);
  }
  return items;
}

function groupRecencyByParty(rows: PartyRecencyRow[]): Map<string, PartyRecencyRow[]> {
  const map = new Map<string, PartyRecencyRow[]>();
  for (const r of rows) {
    const list = map.get(r.insuredPartyId) ?? [];
    list.push(r);
    map.set(r.insuredPartyId, list);
  }
  return map;
}

export async function queryPolicyListGrouped(args: PolicyListArgs) {
  const where = args.where;
  const categoryByKey = await loadCategoryByKeyMap();
  const asOf = utcDayStart(new Date());
  if (args.usePage) {
    const skip = (args.page! - 1) * args.pageSize;
    const [total, partyIds, premiumTotals] = await Promise.all([
      countInsuredPartiesWithPolicies(where),
      pageInsuredPartyIds(where, args.sort, skip, args.pageSize),
      sumFilteredPolicyPremiums(where),
    ]);
    const [policies, recency] = await Promise.all([
      fetchPoliciesForParties(where, partyIds),
      fetchPartyRecency(partyIds),
    ]);
    return {
      items: assembleGroupedPage(
        partyIds,
        policies,
        categoryByKey,
        groupRecencyByParty(recency),
        asOf,
      ),
      total,
      page: args.page!,
      pageSize: args.pageSize,
      totalPages: Math.max(1, Math.ceil(total / args.pageSize)),
      ...premiumTotals,
    };
  }

  const partyIds = await pageInsuredPartyIds(where, args.sort, 0, args.limit + 1);
  let nextCursor: string | undefined;
  if (partyIds.length > args.limit) {
    const lastPartyId = partyIds.pop()!;
    const [lastPolicies, lastRecency] = await Promise.all([
      fetchPoliciesForParties(where, [lastPartyId]),
      fetchPartyRecency([lastPartyId]),
    ]);
    const lastGroup = buildGroupedItem(
      lastPartyId,
      lastPolicies,
      categoryByKey,
      lastRecency,
      asOf,
    );
    nextCursor = lastGroup?.primaryPolicyId;
  }
  const pagePartyIds = partyIds.slice(0, args.limit);
  const [policies, recency] = await Promise.all([
    fetchPoliciesForParties(where, pagePartyIds),
    fetchPartyRecency(pagePartyIds),
  ]);
  return {
    items: assembleGroupedPage(
      pagePartyIds,
      policies,
      categoryByKey,
      groupRecencyByParty(recency),
      asOf,
    ),
    nextCursor,
  };
}

export type GroupedListRouteContext = {
  scope: MisScope;
  userId: string;
  permissions: Set<string>;
  query: PolicyListQuery;
};

export async function groupedListWhere(ctx: GroupedListRouteContext): Promise<Prisma.PolicyWhereInput> {
  return buildPolicyListWhere(ctx.scope, ctx.userId, ctx.permissions, ctx.query);
}
