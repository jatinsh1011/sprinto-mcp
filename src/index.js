#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createClient, REGIONS } from "./client.js";
import { createServer } from "./server.js";

const { SPRINTO_API_KEY: apiKey, SPRINTO_REGION = "us", SPRINTO_BASE_URL } = process.env;
if (!apiKey) {
  console.error("sprinto-mcp: set SPRINTO_API_KEY (Sprinto > Settings > Developer API)");
  process.exit(1);
}
const baseUrl = SPRINTO_BASE_URL || REGIONS[SPRINTO_REGION.toLowerCase()];
if (!baseUrl) {
  console.error(`sprinto-mcp: SPRINTO_REGION must be one of ${Object.keys(REGIONS).join(", ")} (or set SPRINTO_BASE_URL)`);
  process.exit(1);
}
await createServer(createClient({ apiKey, baseUrl })).connect(new StdioServerTransport());
