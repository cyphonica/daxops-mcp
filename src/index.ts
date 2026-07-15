#!/usr/bin/env node
/**
 * daxops-mcp - the customer-facing DaxOps MCP server.
 *
 * Lets a DaxOps account holder drive the DaxOps cloud (build .pbix dashboards from their data, the AI
 * prompter, Solution starters, saved dashboards) from Claude Code or any MCP client, authenticated with
 * their DaxOps license key over stdio.
 *
 * Config (env):
 *   DAXOPS_LICENSE_KEY  (required)  your DaxOps license key (from https://daxops.com/account).
 *   DAXOPS_BASE_URL     (optional)  default https://daxops.com.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { DaxOpsClient } from "./client.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // Fail fast with a clear, secret-free message on stderr (stdout is the MCP transport).
    process.stderr.write(`daxops-mcp: ${(err as Error).message}\n`);
    process.exit(1);
  }

  const client = new DaxOpsClient(config);
  const server = createServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Log to stderr only (never stdout, which carries the protocol; never the license key).
  process.stderr.write(`daxops-mcp connected on stdio (base: ${config.baseUrl}).\n`);

  let shuttingDown = false;
  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`daxops-mcp shutting down (${reason}).\n`);
    void server.close().finally(() => process.exit(0));
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  transport.onclose = () => shutdown("transport closed");
}

main().catch((err) => {
  process.stderr.write(`daxops-mcp fatal: ${(err as Error)?.stack ?? String(err)}\n`);
  process.exit(1);
});
