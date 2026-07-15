/**
 * The DaxOps cloud HTTP client - a thin, robust wrapper over the daxops/v1 WordPress REST API.
 *
 * Auth: every request carries `Authorization: Bearer <licenseKey>`. On the WP side, Rest_Api::require_login
 * accepts this Bearer token (License::verify) and becomes the licensed user for the request, so all the
 * login-gated routes (build, ai/prompt, introspect, studio/download, dashboards, ...) behave identically to
 * a browser session. The REST nonce is a browser-only CSRF guard and is NOT required on the Bearer path.
 *
 * Errors: a non-2xx response is turned into a DaxOpsApiError that surfaces the API's own `error` message
 * (the daxops/v1 handlers return { ok:false, error } with a meaningful HTTP status), so tool errors read
 * like the product does. The license key is never included in any error, log or thrown message.
 */

import { Buffer } from "node:buffer";
import type { DaxOpsConfig } from "./config.js";

/** A thrown API failure carrying the upstream status + the API's human message (never the key). */
export class DaxOpsApiError extends Error {
  readonly status: number;
  readonly path: string;
  constructor(status: number, path: string, message: string) {
    super(message);
    this.name = "DaxOpsApiError";
    this.status = status;
    this.path = path;
  }
}

/** A single file to upload as multipart/form-data. */
export interface UploadFile {
  /** The form field name (the WP handler reads "file" and/or "files"). */
  field: string;
  /** The original filename (extension is validated server-side: .csv/.xlsx/.xls). */
  filename: string;
  /** The raw file bytes. */
  bytes: Buffer;
  /** The content type to send for this part. */
  contentType: string;
}

/** A parsed JSON object response (the daxops/v1 handlers always return a JSON object). */
export type JsonObject = Record<string, unknown>;

const JSON_TIMEOUT_MS = 60_000; // GETs / small POSTs (lists, introspect, status, dashboards CRUD)
const UPLOAD_TIMEOUT_MS = 300_000; // multipart data upload (the bytes travel to the engine VM)
const DOWNLOAD_TIMEOUT_MS = 300_000; // streaming a built .pbix back to disk

export class DaxOpsClient {
  private readonly cfg: DaxOpsConfig;

  constructor(cfg: DaxOpsConfig) {
    this.cfg = cfg;
  }

  /** The Authorization header value. Centralised so the key never appears in a literal elsewhere. */
  private authHeader(): string {
    return `Bearer ${this.cfg.licenseKey}`;
  }

  private url(path: string, query?: Record<string, string | number | undefined>): string {
    const base = this.cfg.apiBase + (path.startsWith("/") ? path : "/" + path);
    if (!query) return base;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    const s = qs.toString();
    return s ? `${base}?${s}` : base;
  }

  /**
   * Run a fetch with an AbortController timeout, normalising network failures and aborts into a
   * DaxOpsApiError whose message is safe to surface (the request URL carries no secret).
   */
  private async doFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } catch (err) {
      if (ctrl.signal.aborted) {
        throw new DaxOpsApiError(
          0,
          safePath(url),
          `Request timed out after ${Math.round(timeoutMs / 1000)}s talking to DaxOps. Try again shortly.`,
        );
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new DaxOpsApiError(0, safePath(url), `Could not reach DaxOps: ${reason}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Parse a JSON response, turning a non-2xx (or non-JSON / ok:false) into a DaxOpsApiError. */
  private async parseJson(res: Response, path: string): Promise<JsonObject> {
    const raw = await res.text();
    let body: unknown = undefined;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
    }
    const obj = isObject(body) ? body : {};

    if (!res.ok) {
      throw new DaxOpsApiError(res.status, path, apiMessage(obj, res.status, raw));
    }
    // The daxops/v1 handlers signal a soft failure with { ok:false, error } on a 200 too (rare); honour it.
    if (obj.ok === false) {
      throw new DaxOpsApiError(res.status, path, apiMessage(obj, res.status, raw));
    }
    return obj;
  }

  // -------- JSON calls --------

  async getJson(
    path: string,
    query?: Record<string, string | number | undefined>,
    timeoutMs = JSON_TIMEOUT_MS,
  ): Promise<JsonObject> {
    const url = this.url(path, query);
    const res = await this.doFetch(
      url,
      { method: "GET", headers: { Authorization: this.authHeader(), Accept: "application/json" } },
      timeoutMs,
    );
    return this.parseJson(res, path);
  }

  async postJson(path: string, body: unknown, timeoutMs = JSON_TIMEOUT_MS): Promise<JsonObject> {
    const url = this.url(path);
    const res = await this.doFetch(
      url,
      {
        method: "POST",
        headers: {
          Authorization: this.authHeader(),
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
      },
      timeoutMs,
    );
    return this.parseJson(res, path);
  }

  async putJson(path: string, body: unknown, timeoutMs = JSON_TIMEOUT_MS): Promise<JsonObject> {
    const url = this.url(path);
    const res = await this.doFetch(
      url,
      {
        method: "PUT",
        headers: {
          Authorization: this.authHeader(),
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
      },
      timeoutMs,
    );
    return this.parseJson(res, path);
  }

  async deleteJson(path: string, timeoutMs = JSON_TIMEOUT_MS): Promise<JsonObject> {
    const url = this.url(path);
    const res = await this.doFetch(
      url,
      { method: "DELETE", headers: { Authorization: this.authHeader(), Accept: "application/json" } },
      timeoutMs,
    );
    return this.parseJson(res, path);
  }

  // -------- multipart upload --------

  /**
   * POST a multipart/form-data body of one or more files. The WP handler (studio_ingest_source ->
   * forward_files_to_engine -> collect_uploaded_files) reads a single "file" field and/or a "files"
   * array field, so we send each data file under the "files" field (an array PHP transposes back).
   */
  async postMultipart(
    path: string,
    files: UploadFile[],
    extraFields?: Record<string, string>,
    timeoutMs = UPLOAD_TIMEOUT_MS,
  ): Promise<JsonObject> {
    const form = new FormData();
    for (const f of files) {
      // Node's undici Blob accepts a Uint8Array view of the buffer; set the filename + type.
      const view = new Uint8Array(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength);
      const blob = new Blob([view], { type: f.contentType });
      form.append(f.field, blob, f.filename);
    }
    for (const [k, v] of Object.entries(extraFields ?? {})) {
      form.append(k, v);
    }
    const url = this.url(path);
    const res = await this.doFetch(
      url,
      {
        method: "POST",
        headers: { Authorization: this.authHeader(), Accept: "application/json" },
        body: form, // fetch sets the multipart boundary + Content-Type automatically
      },
      timeoutMs,
    );
    return this.parseJson(res, path);
  }

  // -------- binary download --------

  /**
   * GET a binary body (the built .pbix). studio_download streams application/octet-stream and is
   * gated by require_login, which accepts the Bearer token - so no _wpnonce is needed on this path.
   * Returns the raw bytes + the server's suggested filename (from Content-Disposition) when present.
   */
  async getBinary(
    path: string,
    query?: Record<string, string | number | undefined>,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
  ): Promise<{ bytes: Buffer; filename: string | null }> {
    const url = this.url(path, query);
    const res = await this.doFetch(
      url,
      { method: "GET", headers: { Authorization: this.authHeader() } },
      timeoutMs,
    );
    if (!res.ok) {
      // An error body here is JSON ({ ok:false, error }) even though success is binary.
      const raw = await res.text().catch(() => "");
      let obj: JsonObject = {};
      try {
        const j = JSON.parse(raw);
        if (isObject(j)) obj = j;
      } catch {
        /* not JSON */
      }
      throw new DaxOpsApiError(res.status, path, apiMessage(obj, res.status, raw));
    }
    const ab = await res.arrayBuffer();
    return { bytes: Buffer.from(ab), filename: filenameFromDisposition(res.headers.get("content-disposition")) };
  }
}

// -------- helpers --------

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Derive a clean error message from the API body, falling back to the HTTP status. */
function apiMessage(obj: JsonObject, status: number, raw: string): string {
  const apiErr = typeof obj.error === "string" && obj.error.trim() !== "" ? obj.error.trim() : "";
  if (apiErr) {
    return status > 0 ? `${apiErr} (HTTP ${status})` : apiErr;
  }
  if (status === 401 || status === 403) {
    return (
      "DaxOps rejected the license key (HTTP " +
      status +
      "). Check DAXOPS_LICENSE_KEY is your current key from https://daxops.com/account."
    );
  }
  if (status === 402) {
    return "DaxOps reports this account is out of quota/credits for that action (HTTP 402).";
  }
  const snippet = raw.trim().slice(0, 200);
  return `DaxOps returned HTTP ${status}${snippet ? `: ${snippet}` : ""}.`;
}

/** Pull the URL path (no query) for use in safe error context - the query carries no secret either. */
function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** Parse a filename out of a Content-Disposition header, if present. */
function filenameFromDisposition(value: string | null): string | null {
  if (!value) return null;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(value);
  if (star && star[1]) {
    try {
      return decodeURIComponent(star[1].replace(/^"|"$/g, "").trim());
    } catch {
      /* fall through */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value);
  return plain && plain[1] ? plain[1].trim() : null;
}
