import assert from "node:assert/strict";
import { createServer as createHttp } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient, createLimiter } from "../src/client.js";
import { createServer } from "../src/server.js";
import { vendorFlags, vendorReview, withoutEmail } from "../src/review.js";

// A local stand-in for app.sprinto.com, shaped like the public docs (not a live key).
const TODAY = Date.parse("2026-12-22T00:00:00Z");
const vendor = (n, over = {}) => ({
  pk: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `Vendor ${n}`, category: "SaaS", stage: "ACTIVE",
  riskLevel: "LOW", dueDiligenceStatus: "COMPLETED", vendorAdmin: "Jane Doe (jane@example.com)",
  contactEmail: "security@vendor.example.com", contactName: "John Smith", lastDueDiligenceDate: "2026-08-11T20:47:04Z",
  customFields: [], ...over,
});
const VENDORS = [
  vendor(1, { name: "Acme Cloud", riskLevel: "HIGH", dueDiligenceStatus: "PENDING" }),
  vendor(2, { name: "Bolt Mail", riskLevel: "CRITICAL", dueDiligenceStatus: "COMPLETED_APPROVED", lastDueDiligenceDate: "2025-06-01T00:00:00Z" }),
  vendor(3, { name: "Cobalt HR", riskLevel: "MEDIUM", dueDiligenceStatus: "COMPLETED_REJECTED" }),
  vendor(4, { name: "Delta Logs", customFields: [{ name: "Contract expiry date", type: "DATE", value: "2027-01-05T18:30:00.000Z", hasAttachment: false }] }),
  vendor(5, { name: "Echo Docs" }),
  vendor(6, { name: "Fern Pay", riskLevel: null, dueDiligenceStatus: "NA" }),
];
let http, baseUrl, seen, mode;

// The API only gives the fields the query names, like GraphQL would: the test's vendors carry contact details,
// and a query that asked for them would leak them into the answer.
function pick(node, query) {
  const out = {};
  for (const k of Object.keys(node)) if (new RegExp(`\\b${k}\\b`).test(query)) out[k] = node[k];
  return out;
}

before(async () => {
  http = createHttp(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ path: req.url, key: req.headers["api-key"], body });
    const send = (status, b, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(b));
    if (req.headers["api-key"] !== "k3y") return send(401, { message: "api-key not found" });
    if (mode === "429") return send(429, { message: "Too many requests, please try again after sometime." }, { "retry-after": "20" });
    if (req.url === "/dev-api/graphql") {
      const { query, variables } = body;
      if (/vendorFilterViews/.test(query)) return send(200, { data: { vendorFilterViews: [{ pk: "29d52b62-84a7-4a37-b460-183a735cf66d", name: "Critical SaaS vendors", isPrivate: false }] } });
      if (/vendorsPaginated/.test(query)) {
        if (variables.filterViewPk === "11111111-1111-4111-8111-111111111111") return send(200, { errors: [{ message: "Saved view not found" }], data: null });
        if (mode === "many") {
          // 1,600 vendors: four pages of 500, of which the tool reads three.
          const start = variables.after ? Number(variables.after) : 0;
          const edges = Array.from({ length: Math.min(500, 1600 - start) }, (_, i) => ({ cursor: String(start + i), node: pick(vendor(start + i + 100), query) }));
          return send(200, { data: { vendorsPaginated: { totalCount: 1600, edges, pageInfo: { hasNextPage: start + 500 < 1600, endCursor: String(start + 500) } } } });
        }
        return send(200, { data: { vendorsPaginated: { totalCount: VENDORS.length, pageInfo: { hasNextPage: false, endCursor: "eyJ" },
          edges: VENDORS.map((v) => ({ cursor: v.pk, node: pick(v, query) })) } } });
      }
      return send(200, { errors: [{ message: "Cannot query field" }] });
    }
    const q = req.url.match(/^\/api\/external\/schema\/queries\/([^/]+)\/execute$/)?.[1];
    if (q === "frameworkControlSetupAndReadinessCounts") {
      return send(200, { isSuccess: true, data: [
        { frameworkPk: "fw-soc2", controlsCount: 73, setupControlsCount: 46, averageReadiness: 78 },
        { frameworkPk: "fw-iso", controlsCount: 19, setupControlsCount: 12, averageReadiness: 63 },
      ] });
    }
    if (q === "listFrameworks") {
      if (mode === "no-names") return send(200, { isSuccess: false, message: "Unknown query" });
      return send(200, { isSuccess: true, data: [{ pk: "fw-soc2", name: "SOC 2" }, { pk: "fw-iso", name: "ISO 27001" }] });
    }
    if (q === "getVendorByPk") {
      return send(200, { isSuccess: true, data: { pk: body.args.vendorPk, name: "Acme Cloud Services", category: "Cloud Infrastructure",
        riskLevel: "HIGH", isActive: true, dueDiligenceStatus: "PENDING", entityCustomAttributeValues: [
          { definitionName: "Contract expiry date", type: "DATE", stringValue: null, dateValue: "2026-09-14T18:30:00.000Z", decimalValue: null, arrayValue: null, hasAttachment: false },
          { definitionName: "DPIA", type: "ATTACHMENT", stringValue: null, dateValue: null, decimalValue: null, arrayValue: null, hasAttachment: true },
        ] } });
    }
    send(404, { message: "not found" });
  });
  await new Promise((r) => http.listen(0, r));
  baseUrl = `http://127.0.0.1:${http.address().port}`;
});
after(() => http.close());
beforeEach(() => {
  seen = [];
  mode = undefined;
});

async function connect(clientOpts = {}) {
  const server = createServer(createClient({ apiKey: "k3y", baseUrl, ...clientOpts }), { today: () => TODAY });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);
  return async (name, args = {}) => {
    const r = await mcp.callTool({ name, arguments: args });
    return { error: Boolean(r.isError), text: r.content[0].text, json: r.isError ? null : JSON.parse(r.content[0].text) };
  };
}

test("audit_readiness: names joined, lowest readiness first, the api-key header sent", async () => {
  const call = await connect();
  const { json } = await call("audit_readiness");
  assert.deepEqual(json.frameworks.map((f) => [f.framework, f.readiness_percent, f.controls_set_up]), [["ISO 27001", 63, "12 of 19"], ["SOC 2", 78, "46 of 73"]]);
  assert.equal(json.most_controls_left, "SOC 2: 27 controls not set up");
  assert.deepEqual(seen[0].body, { args: { filterEnabledFrameworks: true, filterDisabledOrGlobalFrameworks: false } });
  assert.ok(seen.every((s) => s.key === "k3y"));
  assert.equal(json.calls_left_this_minute, 8);
});

test("audit_readiness: names that can't be read leave the ids, with a note, not an error", async () => {
  mode = "no-names";
  const { json } = await (await connect())("audit_readiness");
  assert.deepEqual(json.frameworks.map((f) => f.framework), ["fw-iso", "fw-soc2"]);
  assert.match(json.names_note, /names unavailable.*Unknown query/);
});

test("vendor_risk_review: the right vendors, worst first, and no contact details", async () => {
  const { json, text } = await (await connect())("vendor_risk_review");
  assert.deepEqual(json.needs_attention.map((v) => [v.name, v.flags]), [
    ["Bolt Mail", ["last due diligence 569 days ago"]],
    ["Acme Cloud", ["high risk, due diligence pending"]],
    ["Cobalt HR", ["due diligence was rejected, but the vendor is active"]],
    ["Delta Logs", ["Contract expiry date: in 15 days"]],
    ["Fern Pay", ["no risk score"]],
  ]);
  assert.equal(json.needs_attention[0].owner, "Jane Doe");
  assert.doesNotMatch(text, /@|John Smith/);
  assert.doesNotMatch(seen[0].body.query, /contactEmail|contactName|internalBusinessContact/);
  assert.deepEqual(seen[0].body.variables.filters, { stage: "ACTIVE" });
  assert.equal(seen[0].body.variables.first, 500);
  assert.deepEqual(json.by_risk, { HIGH: 1, CRITICAL: 1, MEDIUM: 1, LOW: 2, UNSCORED: 1 });
  assert.equal(json.complete, true);
});

test("a GraphQL error inside a 200 is an error, not an empty vendor list", async () => {
  const r = await (await connect())("vendor_risk_review", { view_pk: "11111111-1111-4111-8111-111111111111" });
  assert.equal(r.error, true);
  assert.match(r.text, /Saved view not found/);
  assert.equal(seen[0].body.variables.filters, null);
});

test("pagination follows endCursor and stops after 3 pages, saying so", async () => {
  mode = "many";
  const { json } = await (await connect())("vendor_risk_review");
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.map((s) => s.body.variables.after), [null, "500", "1000"]);
  assert.equal(json.vendors_read, 1500);
  assert.equal(json.total_in_sprinto, 1600);
  assert.equal(json.complete, false);
  assert.match(json.note, /stopped after 3 pages/);
});

test("the same question twice inside a minute costs one call", async () => {
  const call = await connect();
  await call("vendor_risk_review");
  const second = await call("vendor_risk_review");
  assert.equal(seen.length, 1);
  assert.equal(second.json.calls_left_this_minute, 9);
});

test("a full minute fails fast with the wait, instead of hanging the tool call", async () => {
  const call = await connect({ limiter: createLimiter({ limit: 2, windowMs: 60_000, maxWaitMs: 1000 }) });
  await call("audit_readiness");
  const r = await call("saved_vendor_views");
  assert.equal(r.error, true);
  assert.match(r.text, /2 requests a minute.*frees up in \d+s/);
  assert.equal(seen.length, 2);
});

test("a short wait for a free slot is waited out", async () => {
  let t = 0;
  const slept = [];
  const limiter = createLimiter({ limit: 1, windowMs: 1000, maxWaitMs: 5000, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
  await limiter.take();
  t += 300;
  await limiter.take();
  assert.deepEqual(slept, [700]);
});

test("429, 401 and isSuccess false all come back as errors", async () => {
  mode = "429";
  let r = await (await connect())("saved_vendor_views");
  assert.match(r.text, /rate limit.*retry after 20s/);
  mode = undefined;
  r = await (await connect({ apiKey: "wrong" }))("saved_vendor_views");
  assert.match(r.text, /Sprinto error 401: api-key not found/);
});

test("vendor_detail keeps the set value of each custom field; attachments only as attached", async () => {
  const { json } = await (await connect())("vendor_detail", { vendor_pk: "8d1c5f0e-3b7a-4c2e-9f6d-2a1b0c9e8d7f" });
  assert.deepEqual(json.custom_fields, { "Contract expiry date": "2026-09-14T18:30:00.000Z", DPIA: "attached" });
  assert.deepEqual(seen[0].body.args, { vendorPk: "8d1c5f0e-3b7a-4c2e-9f6d-2a1b0c9e8d7f", includeDueDiligenceStatus: true, includeCustomAttributes: true });
});

test("mutations are never sent", async () => {
  const client = createClient({ apiKey: "k3y", baseUrl });
  await assert.rejects(client.graphql("mutation { markStaffInScope(pk: \"x\") { pk } }"), /only reads/);
  assert.equal(seen.length, 0);
});

test("flags: past dates, unrelated date fields, and emails in owner names", () => {
  const v = vendor(9, { customFields: [
    { name: "Renewal date", type: "DATE", value: "2026-12-19T00:00:00Z" },
    { name: "Onboarded on", type: "DATE", value: "2026-12-30T00:00:00Z" },
  ] });
  assert.deepEqual(vendorFlags(v, { today: TODAY }), ["Renewal date: passed 3 days ago"]);
  assert.equal(withoutEmail("Security team <sec@acme.io>"), "Security team");
  assert.equal(withoutEmail("Admin role"), "Admin role");
  const low = vendorReview({ vendors: [vendor(10, { lastDueDiligenceDate: "2020-01-01T00:00:00Z" })], totalCount: 1, complete: true, pages: 1 }, { today: TODAY });
  assert.equal(low.needs_attention.length, 0);
});
