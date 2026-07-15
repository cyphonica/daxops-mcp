/**
 * Human-readable formatting of the daxops/v1 payloads into the text MCP tools return.
 * Pure functions over the loosely-typed JSON the client returns.
 */

import { asArray, asNumber, asObject, asString } from "./helpers.js";
import type { JsonObject } from "./client.js";

/** Format the /templates gallery (Solution starters) into a flat, readable list. */
export function formatSolutions(gallery: JsonObject): string {
  if (gallery.available === false) {
    return "No Solution starters are available right now (the DaxOps engine returned no catalog). Try again shortly.";
  }
  const industries = asArray(gallery.industries);
  const lines: string[] = [];
  const total = asNumber(gallery.count, 0);
  lines.push(`Solution starters (${total}):`);
  for (const ind of industries) {
    const io = asObject(ind);
    const name = asString(io.name, "Other");
    lines.push("");
    lines.push(`# ${name}`);
    for (const t of asArray(io.templates)) {
      const card = asObject(t);
      const id = asString(card.id);
      const title = asString(card.title, id);
      const desc = asString(card.description);
      const kpis = asArray(card.kpis).map((k) => asString(k)).filter(Boolean);
      const sample = card.has_sample_data === true ? " [sample data]" : "";
      lines.push(`- ${title} (id: ${id})${sample}`);
      if (desc) lines.push(`    ${desc}`);
      if (kpis.length) lines.push(`    KPIs: ${kpis.slice(0, 8).join(", ")}`);
    }
  }
  if (industries.length === 0) lines.push("(none)");
  lines.push("");
  lines.push('Use an id as the "solution" argument to daxops_build / daxops_ai_build / daxops_introspect.');
  return lines.join("\n");
}

/** Format the engine introspection (tables/columns/measures/relationships/defaultPages). */
export function formatModel(model: JsonObject, subjectLabel: string): string {
  const lines: string[] = [];
  lines.push(`Detected model for ${subjectLabel}:`);

  const tables = asArray(model.tables);
  if (tables.length) {
    lines.push("");
    lines.push("Tables:");
    for (const t of tables) {
      const to = asObject(t);
      const name = asString(to.name) || asString(to);
      const cols = asArray(to.columns);
      const colNames = cols
        .map((c) => {
          const co = asObject(c);
          const cn = asString(co.name) || asString(c);
          const ct = asString(co.type);
          return ct ? `${cn}:${ct}` : cn;
        })
        .filter(Boolean);
      if (name && colNames.length) {
        lines.push(`- ${name} (${colNames.length} cols): ${colNames.slice(0, 25).join(", ")}${colNames.length > 25 ? ", ..." : ""}`);
      } else if (name) {
        lines.push(`- ${name}`);
      }
    }
  }

  const rels = asArray(model.relationships);
  if (rels.length) {
    lines.push("");
    lines.push("Relationships:");
    for (const r of rels) {
      const ro = asObject(r);
      const from = asString(ro.from) || asString(ro.fromTable);
      const to = asString(ro.to) || asString(ro.toTable);
      if (from || to) lines.push(`- ${from || "?"} -> ${to || "?"}`);
    }
  }

  const measures = asArray(model.measures);
  if (measures.length) {
    const names = measures.map((m) => asString(asObject(m).name) || asString(m)).filter(Boolean);
    lines.push("");
    lines.push(`Measures (${names.length}): ${names.slice(0, 30).join(", ")}${names.length > 30 ? ", ..." : ""}`);
  }

  const dateCol = asObject(model.dateColumn);
  const dateName = asString(dateCol.name) || (typeof model.dateColumn === "string" ? model.dateColumn : "");
  if (dateName) {
    lines.push("");
    lines.push(`Date column: ${dateName}`);
  }

  const dims = asArray(model.dimensions).map((d) => asString(asObject(d).name) || asString(d)).filter(Boolean);
  if (dims.length) {
    lines.push(`Dimensions: ${dims.slice(0, 30).join(", ")}${dims.length > 30 ? ", ..." : ""}`);
  }

  const pages = asArray(model.defaultPages).map((p) => asString(p)).filter(Boolean);
  if (pages.length) {
    lines.push("");
    lines.push(`Suggested pages (defaults if you omit "pages"): ${pages.join(", ")}`);
  }

  const tier = asString(model.tier);
  if (tier) lines.push(`Tier: ${tier}`);

  if (lines.length === 1) lines.push("(the engine returned no model detail)");
  return lines.join("\n");
}

/** Format the /themes list ({ key, name, primaryColor }). */
export function formatThemes(themes: unknown[]): string {
  if (!themes.length) return "No themes available (the engine returned none).";
  const lines = ["Available themes:"];
  for (const t of themes) {
    const to = asObject(t);
    const key = asString(to.key);
    const name = asString(to.name, key);
    const color = asString(to.primaryColor);
    lines.push(`- ${name} (key: ${key})${color ? ` ${color}` : ""}`);
  }
  return lines.join("\n");
}

/** Format the rich done-payload from /studio/status into a short build summary (no raw key anywhere). */
export function formatBuildSummary(done: JsonObject): string {
  const lines: string[] = [];
  const txt = asString(done.text).trim();
  if (txt) lines.push(txt);

  const verification = asObject(done.verification);
  const vStatus = asString(verification.status);
  if (vStatus) lines.push(`Verification: ${vStatus}`);

  const badge = asString(done.quality_badge);
  if (badge) lines.push(`Data quality: ${badge}`);

  const creditsUsed = asNumber(done.credits_used, 0);
  if (creditsUsed > 0) lines.push(`AI credits used: ${creditsUsed}`);
  if (typeof done.credits === "number") lines.push(`AI credits remaining: ${done.credits}`);

  const src = asString(done.source_id);
  if (src) lines.push(`source_id: ${src} (reuse it for further builds without re-uploading)`);

  return lines.join("\n");
}

/** Format the saved-dashboards list. */
export function formatDashboards(dashboards: unknown[], max: number): string {
  if (!dashboards.length) return "You have no saved dashboards yet.";
  const lines = [`Saved dashboards (${dashboards.length}${max ? ` / ${max} max` : ""}):`];
  for (const d of dashboards) {
    const o = asObject(d);
    const id = asNumber(o.id, 0);
    const name = asString(o.name, "(untitled)");
    const solution = asString(o.solution);
    const sourceId = asString(o.sourceId) || asString(o.source_id);
    const basis = solution ? `solution: ${solution}` : sourceId ? `source: ${sourceId}` : "";
    const updated = asString(o.updated) || asString(o.updated_at);
    lines.push(`- [${id}] ${name}${basis ? ` (${basis})` : ""}${updated ? ` - updated ${updated}` : ""}`);
  }
  return lines.join("\n");
}
