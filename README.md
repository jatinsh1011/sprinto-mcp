# sprinto-mcp

Ask Claude (or any MCP client) how close you are to the audit, and which vendors to chase first, from [Sprinto](https://docs.sprinto.com/api-reference)'s Developer API.

> We have the SOC 2 audit in six weeks. Where are we behind, and which vendors will the auditor ask about?

An unofficial sample. Built from the public docs and tested against a local stand-in for the API, not yet against a live key. Read-only: it never sends a mutation.

## Why it isn't just a wrapper

- **It lives inside 10 requests a minute.** The API's limit is easy to hit when an agent loops. Every call goes through one limiter: a short wait for a free slot is waited out, a long one fails at once with the seconds left ("ask again in 41s"), never a hung tool call. A repeated question inside a minute is answered from memory, vendor lists are read 500 at a time (the API's maximum), and every answer says how many calls are left this minute.
- **Errors look like errors.** Sprinto returns "Saved view not found", "You do not have access to vendors" and bad-argument errors with HTTP 200, and the execute queries say `isSuccess: false`. Both are raised as errors, so a failed query never reads as "no risky vendors".
- **Answers, not rows.** Readiness comes back per framework by name, lowest first, with the controls still to set up (the counts query keys frameworks by id; names come from `listFrameworks`). The vendor review lists only the vendors that need someone: critical or high risk with due diligence pending, due diligence rejected but the vendor still active, high-risk reviews older than a year, no risk score, and contract or renewal dates inside the next 30 days. Worst first.
- **No contact details in the model's context.** The vendor query never asks for `contactName`, `contactEmail` or `internalBusinessContact`, and the vendor admin keeps a name without the email. A test checks that no address reaches the answer.

## Tools

| Tool | What it does | API calls |
|---|---|---|
| `audit_readiness` | Readiness %, controls set up and left, per enabled framework | 2 (names kept 10 min) |
| `vendor_risk_review` | Active vendors that need attention, counts by risk and due-diligence status | 1 per 500 vendors, at most 3 |
| `vendor_detail` | One vendor with its custom fields (attachments as attached/none) | 1 |
| `saved_vendor_views` | Saved vendor views and their ids, to narrow the review | 1 |

## Run it

```sh
npm install && npm test
claude mcp add sprinto -e SPRINTO_API_KEY=... -e SPRINTO_REGION=in -- node /path/to/sprinto-mcp/src/index.js
```

`SPRINTO_REGION` is `us` (app.sprinto.com, the default), `eu` or `in`; `SPRINTO_BASE_URL` overrides it. The key comes from Settings > Developer API.

## What the docs left open

- The framework health page says to pair `frameworkPk` with `listFrameworks` but doesn't show that query's response. The server reads the usual shapes (`pk`/`name` in a list or a connection); if it can't, the answer keeps the ids and says why.
- "Older than a year" for a high-risk vendor's last due diligence is this server's default (`review_after_days`), not a Sprinto rule.
- Date custom fields count as deadlines when their name says so (expiry, renewal, end date, termination, due); others are left alone.
