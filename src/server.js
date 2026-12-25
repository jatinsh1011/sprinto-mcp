import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiError } from "./client.js";
import { fetchVendors, frameworkNames, readiness, vendorDetail, vendorReview } from "./review.js";

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

export function createServer(client, { today = () => Date.now() } = {}) {
  const server = new McpServer({ name: "sprinto", version: "0.1.0" });

  // Every answer says how many of this minute's 10 calls are left, so the agent can plan its next question.
  const tool = (name, description, inputSchema, run) =>
    server.registerTool(name, { description, inputSchema, annotations: READ }, async (args) => {
      try {
        const result = await run(args);
        return { content: [{ type: "text", text: JSON.stringify({ ...result, calls_left_this_minute: client.callsLeft() }, null, 1) }] };
      } catch (e) {
        const text = e instanceof ApiError ? `Sprinto error${e.status ? ` ${e.status}` : ""}: ${e.message}` : e.message;
        return { isError: true, content: [{ type: "text", text }] };
      }
    });

  tool("audit_readiness",
    "Readiness of each enabled compliance framework (SOC 2, ISO 27001...): readiness %, controls set up, controls left, " +
    "lowest first. 2 API calls the first time, framework names are then kept for 10 minutes.",
    {},
    async () => {
      const counts = await client.execute("frameworkControlSetupAndReadinessCounts",
        { filterEnabledFrameworks: true, filterDisabledOrGlobalFrameworks: false });
      let names = {};
      let names_note;
      try {
        names = frameworkNames(await client.execute("listFrameworks", {}, { ttlMs: 600_000 }));
      } catch (e) {
        names_note = `framework names unavailable (${e.message}); ids shown instead`;
      }
      return { ...readiness(counts, names), ...(names_note && { names_note }) };
    });

  tool("vendor_risk_review",
    "Active vendors that need attention before an audit: critical/high risk with due diligence pending, due diligence " +
    "rejected but the vendor still active, high-risk reviews older than a year, no risk score, and date custom fields " +
    "(contract expiry, renewal) inside the next `days`. Counts by risk and status. No contact names or emails. " +
    "1 call per 500 vendors, at most 3.",
    {
      view_pk: z.string().uuid().optional().describe("A saved vendor view (see saved_vendor_views); its filters apply"),
      days: z.number().int().min(1).max(365).default(30).describe("Flag contract/renewal dates within this many days"),
      review_after_days: z.number().int().min(30).max(1095).default(365).describe("Flag high-risk vendors whose last due diligence is older"),
      include_low: z.boolean().default(false).describe("Also list low-risk vendors whose only flag is a missing review"),
    },
    async ({ view_pk, days, review_after_days, include_low }) => {
      const page = await fetchVendors(client, { filterViewPk: view_pk, filters: view_pk ? undefined : { stage: "ACTIVE" } });
      return vendorReview(page, { today: today(), days, reviewAfterDays: review_after_days, includeLow: include_low });
    });

  tool("vendor_detail",
    "One vendor: risk, due-diligence status and its custom fields (attachments only as attached/none). 1 call.",
    { vendor_pk: z.string().uuid() },
    async ({ vendor_pk }) => {
      const v = await client.execute("getVendorByPk", { vendorPk: vendor_pk, includeDueDiligenceStatus: true, includeCustomAttributes: true });
      if (!v) throw new Error(`no vendor ${vendor_pk}`);
      return vendorDetail(v);
    });

  tool("saved_vendor_views",
    "The saved vendor list views the API key's user can see, with the ids vendor_risk_review takes. 1 call.",
    {},
    async () => ({ views: (await client.graphql("query { vendorFilterViews { pk name isPrivate } }")).vendorFilterViews ?? [] }));

  return server;
}
