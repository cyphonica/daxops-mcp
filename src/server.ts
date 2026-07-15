import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DaxOpsClient } from "./client.js";
import { registerTools } from "./tools.js";

export const SERVER_NAME = "daxops";
export const SERVER_VERSION = "0.1.0";

export function createServer(client: DaxOpsClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, client);
  return server;
}
