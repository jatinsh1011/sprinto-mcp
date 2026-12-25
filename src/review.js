// What the tools return: short answers an agent can reason over, built from Sprinto's documented responses.

const DAY = 86_400_000;
const RISK_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "NA", null];
const riskRank = (r) => {
  const i = RISK_ORDER.indexOf(r ?? null);
  return i === -1 ? RISK_ORDER.length : i;
};

// ---------- Framework readiness ----------

// listFrameworks's response isn't shown on the docs page that names it, so names are read from the usual spellings
// (an array, or a connection's edges) and a framework whose name can't be found keeps its id.
export function frameworkNames(data) {
  const rows = Array.isArray(data) ? data : data?.edges?.map((e) => e.node) ?? data?.frameworks ?? [];
  const names = {};
  for (const f of rows) {
    const pk = f?.pk ?? f?.frameworkPk ?? f?.id;
    const name = f?.name ?? f?.displayName ?? f?.title ?? f?.shortName;
    if (pk && name) names[pk] = name;
  }
  return names;
}

export function readiness(counts, names = {}) {
  const frameworks = (counts ?? [])
    .map((f) => {
      const total = Number(f.controlsCount) || 0;
      const setUp = Number(f.setupControlsCount) || 0;
      return {
        framework: names[f.frameworkPk] ?? f.frameworkPk,
        readiness_percent: f.averageReadiness ?? null,
        controls_set_up: `${setUp} of ${total}`,
        controls_not_set_up: Math.max(0, total - setUp),
      };
    })
    .sort((a, b) => (a.readiness_percent ?? -1) - (b.readiness_percent ?? -1));
  const most = frameworks.reduce((m, f) => (!m || f.controls_not_set_up > m.controls_not_set_up ? f : m), null);
  return {
    frameworks,
    lowest_readiness: frameworks[0]?.framework ?? null,
    most_controls_left: most && most.controls_not_set_up > 0 ? `${most.framework}: ${most.controls_not_set_up} controls not set up` : null,
  };
}

// ---------- Vendors ----------

export const VENDORS_QUERY = `query Vendors($filterViewPk: UUID, $filters: VendorsFilterInput, $first: Int, $after: String) {
  vendorsPaginated(filterViewPk: $filterViewPk, filters: $filters, first: $first, after: $after) {
    totalCount
    pageInfo { hasNextPage endCursor }
    edges { node {
      pk name category stage riskLevel dueDiligenceStatus vendorAdmin lastDueDiligenceDate
      customFields { name type value hasAttachment }
    } }
  }
}`;
// contactName, contactEmail and internalBusinessContact are never asked for: the agent doesn't need people's addresses.

// Pages of 500 (the most the API allows, so the fewest calls), up to `maxPages`; the answer says when it stopped early.
export async function fetchVendors(client, { filterViewPk, filters, maxPages = 3 } = {}) {
  const vendors = [];
  let after = null;
  let totalCount = 0;
  let pages = 0;
  let more = true;
  while (more && pages < maxPages) {
    const data = await client.graphql(VENDORS_QUERY, { filterViewPk: filterViewPk ?? null, filters: filters ?? null, first: 500, after });
    const page = data.vendorsPaginated;
    if (!page) throw new Error("vendorsPaginated was missing from Sprinto's answer");
    pages += 1;
    totalCount = page.totalCount ?? totalCount;
    vendors.push(...(page.edges ?? []).map((e) => e.node));
    more = Boolean(page.pageInfo?.hasNextPage);
    after = page.pageInfo?.endCursor ?? null;
    if (more && !after) break;
  }
  return { vendors, totalCount, complete: !more, pages };
}

// "Jane Doe (jane@example.com)" -> "Jane Doe": the owner's name helps, their address isn't needed.
export const withoutEmail = (s) =>
  typeof s === "string" ? s.replace(/\s*[(<]?[^\s()<>]+@[^\s()<>]+[)>]?/g, "").trim() || null : s ?? null;

const DATE_NAME = /expir|renew|end date|termination|due/i;

export function vendorFlags(v, { today, days = 30, reviewAfterDays = 365 }) {
  const flags = [];
  const high = v.riskLevel === "CRITICAL" || v.riskLevel === "HIGH";
  const active = v.stage === "ACTIVE";
  if (v.riskLevel == null) flags.push("no risk score");
  if (high && v.dueDiligenceStatus === "PENDING") flags.push(`${v.riskLevel.toLowerCase()} risk, due diligence pending`);
  if (active && v.dueDiligenceStatus === "COMPLETED_REJECTED") flags.push("due diligence was rejected, but the vendor is active");
  if (high && v.lastDueDiligenceDate) {
    const age = Math.floor((today - Date.parse(v.lastDueDiligenceDate)) / DAY);
    if (age > reviewAfterDays) flags.push(`last due diligence ${age} days ago`);
  } else if (high && !v.lastDueDiligenceDate && v.dueDiligenceStatus !== "PENDING") {
    flags.push(`${v.riskLevel.toLowerCase()} risk, no due diligence on record`);
  }
  for (const f of v.customFields ?? []) {
    if (f.type !== "DATE" || !f.value || !DATE_NAME.test(f.name ?? "")) continue;
    const t = Date.parse(f.value);
    if (Number.isNaN(t)) continue;
    const inDays = Math.ceil((t - today) / DAY);
    if (inDays < 0) flags.push(`${f.name}: passed ${-inDays} days ago`);
    else if (inDays <= days) flags.push(`${f.name}: in ${inDays} days`);
  }
  return flags;
}

export function vendorReview({ vendors, totalCount, complete, pages }, { today = Date.now(), days = 30, reviewAfterDays = 365, includeLow = false } = {}) {
  const byRisk = {};
  const byDueDiligence = {};
  const attention = [];
  for (const v of vendors) {
    byRisk[v.riskLevel ?? "UNSCORED"] = (byRisk[v.riskLevel ?? "UNSCORED"] ?? 0) + 1;
    byDueDiligence[v.dueDiligenceStatus ?? "UNKNOWN"] = (byDueDiligence[v.dueDiligenceStatus ?? "UNKNOWN"] ?? 0) + 1;
    if (v.stage === "INACTIVE") continue;
    const flags = vendorFlags(v, { today, days, reviewAfterDays });
    const low = v.riskLevel === "LOW" || v.riskLevel === "NA";
    if (!flags.length || (low && !includeLow && !flags.some((f) => /: (in|passed)/.test(f)))) continue;
    attention.push({ name: v.name, pk: v.pk, risk: v.riskLevel ?? "UNSCORED", stage: v.stage, due_diligence: v.dueDiligenceStatus,
                     owner: withoutEmail(v.vendorAdmin), flags });
  }
  attention.sort((a, b) => riskRank(a.risk === "UNSCORED" ? null : a.risk) - riskRank(b.risk === "UNSCORED" ? null : b.risk)
                          || b.flags.length - a.flags.length || a.name.localeCompare(b.name));
  return {
    vendors_read: vendors.length,
    total_in_sprinto: totalCount,
    complete,
    ...(complete ? {} : { note: `stopped after ${pages} pages of 500 to stay inside the rate limit; narrow it with a saved view or filters` }),
    by_risk: byRisk,
    by_due_diligence: byDueDiligence,
    needs_attention: attention,
  };
}

// getVendorByPk with includeCustomAttributes: each custom field's typed value sits in its own column; keep the one that's set.
export function vendorDetail(v) {
  if (!v) return null;
  const fields = {};
  for (const a of v.entityCustomAttributeValues ?? []) {
    const value = a.type === "ATTACHMENT" ? (a.hasAttachment ? "attached" : "none")
      : a.stringValue ?? a.dateValue ?? a.decimalValue ?? a.arrayValue ?? (a.userValue != null ? "a user" : null) ?? a.systemGroupValue;
    fields[a.definitionName] = value ?? null;
  }
  return {
    name: v.name, pk: v.pk, category: v.category ?? null, risk: v.riskLevel ?? "UNSCORED", active: v.isActive ?? null,
    due_diligence: v.dueDiligenceStatus ?? null, ...(Object.keys(fields).length ? { custom_fields: fields } : {}),
  };
}
