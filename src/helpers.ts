/**
 * Shared tool helpers: result builders, the build/AI poller, local-file IO, and content formatting.
 *
 * Every tool body is wrapped in `run()` so a thrown DaxOpsApiError (or any error) becomes a clean,
 * non-throwing MCP error result. No helper here ever touches the license key.
 */

import { Buffer } from "node:buffer";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DaxOpsApiError, type DaxOpsClient, type JsonObject } from "./client.js";

export function text(t: string): CallToolResult {
  return { content: [{ type: "text", text: t }] };
}

export function error(t: string): CallToolResult {
  return { content: [{ type: "text", text: t }], isError: true };
}

/** Wrap a tool body so thrown errors become clean, machine-readable error results. */
export async function run(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DaxOpsApiError) {
      return error(err.message);
    }
    return error(`Unexpected error: ${(err as Error)?.message ?? String(err)}`);
  }
}

// -------- local file IO --------

const DATA_EXT = new Set([".csv", ".xlsx", ".xls"]);

const MIME_BY_EXT: Record<string, string> = {
  ".csv": "text/csv",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
};

export interface LoadedFile {
  filename: string;
  bytes: Buffer;
  contentType: string;
}

/**
 * Read + validate a local data file for upload: it must exist, be a regular file, carry a
 * .csv/.xlsx/.xls extension, and be non-empty. Throws a clear Error otherwise (caught by run()).
 */
export async function loadDataFile(p: string): Promise<LoadedFile> {
  const abs = path.resolve(p);
  const ext = path.extname(abs).toLowerCase();
  if (!DATA_EXT.has(ext)) {
    throw new Error(`"${p}" is not a .csv, .xlsx or .xls file (DaxOps only accepts those for upload).`);
  }
  let stat;
  try {
    stat = await fs.stat(abs);
  } catch {
    throw new Error(`File not found: "${p}".`);
  }
  if (!stat.isFile()) {
    throw new Error(`"${p}" is not a file.`);
  }
  if (stat.size === 0) {
    throw new Error(`"${p}" is empty.`);
  }
  if (stat.size > 64 * 1024 * 1024) {
    throw new Error(`"${p}" is over the 64 MB per-file limit DaxOps accepts.`);
  }
  const bytes = await fs.readFile(abs);
  return { filename: path.basename(abs), bytes, contentType: MIME_BY_EXT[ext] ?? "application/octet-stream" };
}

/** A filesystem-safe slug for a report title, for the default .pbix filename. */
export function slugify(s: string): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "report";
}

/**
 * Resolve where to write a .pbix: an explicit outPath (a directory or a full path) or a default file in
 * the cwd named daxops-<label>.pbix. Creates the parent directory. Returns the absolute file path.
 */
export async function resolveOutPath(outPath: string | undefined, label: string): Promise<string> {
  const defaultName = `daxops-${slugify(label)}.pbix`;
  let target: string;
  if (!outPath || outPath.trim() === "") {
    target = path.resolve(process.cwd(), defaultName);
  } else {
    const resolved = path.resolve(outPath);
    // If it ends with a separator, or exists and is a directory, treat it as a directory.
    const looksDir =
      /[\\/]$/.test(outPath) || path.extname(resolved).toLowerCase() !== ".pbix";
    if (looksDir) {
      target = path.join(resolved, defaultName);
    } else {
      target = resolved;
    }
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  return target;
}

export async function writeFile(absPath: string, bytes: Buffer): Promise<void> {
  await fs.writeFile(absPath, bytes);
}

// -------- the build / AI poller --------

export interface PollResult {
  status: string;
  /** The done-state payload (text, credits, verification, profile, source_id, download_url). */
  result: JsonObject;
}

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

/**
 * Poll GET /studio/status?job=<id> until the job is `done` or `error`, or the timeout elapses.
 * Used by every async path (studio/build, ai/prompt, studio/ingest). The status handler returns
 * { ok, status } while queued|running, and on `done` a rich payload (download_url, text, credits,
 * verification, profile, source_id). On `error` it returns { ok:false, status:'error', error }.
 *
 * Throws DaxOpsApiError on error/timeout; returns the done payload otherwise.
 */
export async function pollJob(
  client: DaxOpsClient,
  job: string,
  opts: PollOptions = {},
): Promise<JsonObject> {
  const intervalMs = opts.intervalMs ?? 2_500;
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const deadline = Date.now() + timeoutMs;

  // First status call may be the only one if the build was synchronous-fast.
  for (;;) {
    let res: JsonObject;
    try {
      res = await client.getJson("/studio/status", { job });
    } catch (err) {
      if (err instanceof DaxOpsApiError && err.status === 0) {
        // A transient network blip: keep polling until the deadline rather than failing the whole build.
        if (Date.now() < deadline) {
          await sleep(intervalMs);
          continue;
        }
      }
      throw err;
    }

    const status = String(res.status ?? "unknown");
    if (status === "done") {
      return res;
    }
    if (status === "error") {
      const msg =
        (typeof res.error === "string" && res.error) || "The DaxOps build did not complete.";
      throw new DaxOpsApiError(200, "/studio/status", msg);
    }
    if (Date.now() >= deadline) {
      throw new DaxOpsApiError(
        0,
        "/studio/status",
        `The DaxOps build is still "${status}" after ${Math.round(timeoutMs / 1000)}s. ` +
          `You can check it later with daxops_download (job: ${job}).`,
      );
    }
    await sleep(intervalMs);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// -------- small accessors over loosely-typed JSON --------

export function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

export function asNumber(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function asObject(v: unknown): JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as JsonObject) : {};
}
