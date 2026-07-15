/**
 * Configuration for the DaxOps MCP server, read from the environment.
 *
 * The server authenticates to the DaxOps WordPress REST API (daxops/v1) with the customer's
 * DaxOps LICENSE KEY on an `Authorization: Bearer <key>` header for every request - the same key
 * the DaxOps desktop app uses, which a customer copies from their DaxOps account page.
 *
 *   DAXOPS_LICENSE_KEY  (required)  the customer's license key.
 *   DAXOPS_BASE_URL     (optional)  the site origin, default https://daxops.com.
 *
 * The license key is a secret: it is never echoed in tool output, errors or logs.
 */

export interface DaxOpsConfig {
  /** The customer's DaxOps license key (sent as a Bearer token). Never logged or echoed. */
  readonly licenseKey: string;
  /** The site origin, e.g. https://daxops.com (no trailing slash). */
  readonly baseUrl: string;
  /** The full REST namespace base, e.g. https://daxops.com/wp-json/daxops/v1 (no trailing slash). */
  readonly apiBase: string;
}

const DEFAULT_BASE_URL = "https://daxops.com";
const REST_NAMESPACE = "/wp-json/daxops/v1";

/**
 * Load and validate config from the environment. Throws a clear, actionable error (with no secret
 * in the message) when the license key is missing, so the server fails fast at startup.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): DaxOpsConfig {
  const licenseKey = (env.DAXOPS_LICENSE_KEY ?? "").trim();
  if (licenseKey === "") {
    throw new Error(
      "DAXOPS_LICENSE_KEY is not set. Set it to your DaxOps license key (copy it from your DaxOps " +
        "account page, https://daxops.com/account) in the MCP server's env block, then restart.",
    );
  }

  const rawBase = (env.DAXOPS_BASE_URL ?? "").trim() || DEFAULT_BASE_URL;
  let baseUrl: string;
  try {
    const u = new URL(rawBase);
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      throw new Error("protocol must be http or https");
    }
    // Normalise to origin only (drop any path/query), no trailing slash.
    baseUrl = u.origin;
  } catch {
    throw new Error(
      `DAXOPS_BASE_URL is not a valid URL ("${rawBase}"). Use a full origin like https://daxops.com, ` +
        "or leave it unset to use the default.",
    );
  }

  return {
    licenseKey,
    baseUrl,
    apiBase: baseUrl + REST_NAMESPACE,
  };
}
