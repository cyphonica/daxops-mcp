/**
 * The DaxOps MCP tools. Each tool maps to one or a few daxops/v1 REST calls and returns helpful text.
 *
 * Async builds (studio/build, ai/prompt) return a job_id immediately; the build/ai tools then poll
 * /studio/status to completion and stream the resulting .pbix to disk via /studio/download. That
 * download path is gated by require_login, which accepts the Bearer license key (no _wpnonce needed),
 * so the MCP downloads directly with the same header it uses for every call.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DaxOpsApiError, type DaxOpsClient, type JsonObject, type UploadFile } from "./client.js";
import {
  asArray,
  asNumber,
  asString,
  error,
  loadDataFile,
  pollJob,
  resolveOutPath,
  run,
  text,
  writeFile,
} from "./helpers.js";
import {
  formatBuildSummary,
  formatDashboards,
  formatModel,
  formatSolutions,
  formatThemes,
} from "./format.js";

/** Build a `report` object ({ pages, brand }) from the flat build args (omitting empties). */
function buildReport(args: {
  pages?: string[];
  theme?: string;
  title?: string;
  brandColor?: string;
  logo?: string;
}): JsonObject | undefined {
  const report: JsonObject = {};
  if (args.pages && args.pages.length) report.pages = args.pages;
  const brand: JsonObject = {};
  if (args.theme) brand.theme = args.theme;
  if (args.title) brand.title = args.title;
  if (args.brandColor) brand.brandColor = args.brandColor;
  if (args.logo) brand.logo = args.logo;
  if (Object.keys(brand).length) report.brand = brand;
  return Object.keys(report).length ? report : undefined;
}

/** Validate that exactly-or-at-least-one of sourceId/solution is present for a build-style call. */
function requireSourceOrSolution(sourceId?: string, solution?: string): string | null {
  if ((sourceId && sourceId.trim()) || (solution && solution.trim())) return null;
  return "Provide either a sourceId (from daxops_upload_data) or a solution id (from daxops_list_solutions).";
}

/**
 * Drive an async job to a saved .pbix: poll to completion, download the bytes, write to disk, and
 * return a summary. `label` seeds the default filename. Returns the tool result + the saved path.
 */
async function finishBuild(
  client: DaxOpsClient,
  job: string,
  outPath: string | undefined,
  label: string,
): Promise<CallToolResult> {
  const done = await pollJob(client, job);
  // Prefer the engine-registered title for the filename, else the caller's label, else the job id.
  const titleForName = label || job;
  const target = await resolveOutPath(outPath, titleForName);

  const dl = await client.getBinary("/studio/download", { job });
  if (dl.bytes.length === 0) {
    return error(`The build completed but DaxOps returned an empty file for job ${job}.`);
  }
  await writeFile(target, dl.bytes);

  const summary = formatBuildSummary(done);
  const sizeKb = Math.round((dl.bytes.length / 1024) * 10) / 10;
  const head = `Saved ${sizeKb} KB to: ${target}\n(job ${job})`;
  return text(summary ? `${head}\n\n${summary}` : head);
}

export function registerTools(server: McpServer, client: DaxOpsClient): void {
  // ---------------------------------------------------------------- list solutions
  server.registerTool(
    "daxops_list_solutions",
    {
      title: "List Solution starters",
      description:
        "List the built-in DaxOps Solution starters (id, title, industry, description, KPIs) you can build from with their bundled sample data. Use a returned id as the \"solution\" argument to daxops_build, daxops_ai_build or daxops_introspect.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const res = await client.getJson("/templates");
        const gallery = (res.gallery as JsonObject) ?? {};
        return text(formatSolutions(gallery));
      }),
  );

  // ---------------------------------------------------------------- list themes
  server.registerTool(
    "daxops_list_themes",
    {
      title: "List brand themes",
      description:
        "List the brand colour themes (key, name, primary colour) you can pass as \"theme\" to a build. Requires the +Validation feature on your DaxOps plan.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const res = await client.getJson("/themes");
        return text(formatThemes(asArray(res.themes)));
      }),
  );

  // ---------------------------------------------------------------- upload data
  server.registerTool(
    "daxops_upload_data",
    {
      title: "Upload data files",
      description:
        "Upload one or more local data files (.csv/.xlsx/.xls) to DaxOps. The engine auto-models them and returns a sourceId (an opaque handle, no credit spent) plus a summary of the detected model. Pass the sourceId to daxops_build or daxops_ai_build. Requires the +Validation feature on your DaxOps plan.",
      inputSchema: {
        paths: z
          .array(z.string())
          .min(1)
          .max(12)
          .describe("absolute or relative paths to local .csv/.xlsx/.xls files (up to 12, multi-table supported)"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ paths }) =>
      run(async () => {
        const files: UploadFile[] = [];
        for (const p of paths) {
          const f = await loadDataFile(p);
          // PHP array notation: each part must be "files[]" so $_FILES['files'] arrives as an array
          // (collect_uploaded_files transposes tmp_name[]/name[]...). A plain "files" name collapses to one file.
          files.push({ field: "files[]", filename: f.filename, bytes: f.bytes, contentType: f.contentType });
        }
        const res = await client.postMultipart("/studio/ingest-source", files);
        const sourceId = asString(res.source_id) || asString(res.sourceId);
        if (!sourceId) {
          return error("DaxOps accepted the upload but returned no sourceId.");
        }
        const fileCount = asNumber(res.files, files.length);
        const head = `Uploaded ${fileCount} file(s). sourceId: ${sourceId}`;

        // Best-effort: introspect so the user immediately sees the detected model. A failure here
        // (e.g. transient) does not lose the sourceId - we still report it.
        try {
          const model = await client.postJson("/introspect", { sourceId });
          return text(`${head}\n\n${formatModel(model, `sourceId ${sourceId}`)}`);
        } catch (err) {
          const why = err instanceof DaxOpsApiError ? err.message : String(err);
          return text(`${head}\n\n(Could not introspect the model right now: ${why})`);
        }
      }),
  );

  // ---------------------------------------------------------------- introspect
  server.registerTool(
    "daxops_introspect",
    {
      title: "Introspect a model",
      description:
        "Show the detected data model (tables, columns, relationships, measures, date column, dimensions, and suggested report pages) for an uploaded sourceId or a Solution starter. Provide exactly one of sourceId or solution. Requires the +Validation feature.",
      inputSchema: {
        sourceId: z.string().optional().describe("a sourceId from daxops_upload_data"),
        solution: z.string().optional().describe("a Solution starter id from daxops_list_solutions"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ sourceId, solution }) =>
      run(async () => {
        const err = requireSourceOrSolution(sourceId, solution);
        if (err) return error(err);
        const body: JsonObject = {};
        if (sourceId) body.sourceId = sourceId;
        else if (solution) body.solution = solution;
        const model = await client.postJson("/introspect", body);
        const label = sourceId ? `sourceId ${sourceId}` : `solution ${solution}`;
        return text(formatModel(model, label));
      }),
  );

  // ---------------------------------------------------------------- build
  server.registerTool(
    "daxops_build",
    {
      title: "Build a dashboard (.pbix)",
      description:
        "Build a Power BI .pbix dashboard from an uploaded sourceId or a Solution starter, optionally choosing pages and branding, then download it to disk. Polls to completion (this can take a couple of minutes). Provide exactly one of sourceId or solution. If pages is omitted the engine uses the model's default pages.",
      inputSchema: {
        sourceId: z.string().optional().describe("a sourceId from daxops_upload_data"),
        solution: z.string().optional().describe("a Solution starter id from daxops_list_solutions"),
        pages: z
          .array(z.string())
          .optional()
          .describe('ordered page keys (e.g. ["overview","trend","by:Region"]); omit to use the model defaults'),
        theme: z.string().optional().describe("a theme key from daxops_list_themes"),
        title: z.string().optional().describe("the report title (also seeds the output filename)"),
        brandColor: z.string().optional().describe("a #RRGGBB hex brand colour override"),
        logo: z.string().optional().describe("an optional base64 logo (a data: URI prefix is fine)"),
        outPath: z
          .string()
          .optional()
          .describe("where to save the .pbix - a directory or a full *.pbix path; defaults to ./daxops-<title>.pbix"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ sourceId, solution, pages, theme, title, brandColor, logo, outPath }) =>
      run(async () => {
        const err = requireSourceOrSolution(sourceId, solution);
        if (err) return error(err);

        const body: JsonObject = {};
        if (sourceId) body.source_id = sourceId;
        if (solution) body.solution = solution;
        const report = buildReport({ pages, theme, title, brandColor, logo });
        if (report) body.report = report;

        const res = await client.postJson("/studio/build", body, 60_000);
        const job = asString(res.job_id) || asString(res.jobId);
        if (!job) return error("DaxOps did not return a job id for the build.");

        const label = title || solution || sourceId || job;
        return finishBuild(client, job, outPath, label);
      }),
  );

  // ---------------------------------------------------------------- AI build (headline)
  server.registerTool(
    "daxops_ai_build",
    {
      title: "Build a dashboard by description (AI)",
      description:
        "Describe the dashboard you want in plain English and DaxOps' AI agent builds it, then downloads the .pbix to disk. Build on a Solution starter (solution) or on your uploaded data (sourceId) - provide exactly one. Consumes AI credits on your account. Polls to completion (this can take a few minutes).",
      inputSchema: {
        prompt: z.string().min(1).max(8000).describe("what you want the dashboard to show / do"),
        sourceId: z.string().optional().describe("a sourceId from daxops_upload_data to build on your data"),
        solution: z.string().optional().describe("a Solution starter id from daxops_list_solutions to build on sample data"),
        outPath: z
          .string()
          .optional()
          .describe("where to save the .pbix - a directory or a full *.pbix path; defaults to ./daxops-<job>.pbix"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ prompt, sourceId, solution, outPath }) =>
      run(async () => {
        const err = requireSourceOrSolution(sourceId, solution);
        if (err) return error(err);

        const body: JsonObject = { prompt };
        if (sourceId) body.source_id = sourceId;
        if (solution) body.solution = solution;

        const res = await client.postJson("/ai/prompt", body, 60_000);
        const job = asString(res.job_id) || asString(res.jobId);
        if (!job) return error("DaxOps did not return a job id for the AI build.");

        const label = solution || sourceId || job;
        return finishBuild(client, job, outPath, label);
      }),
  );

  // ---------------------------------------------------------------- download a finished job
  server.registerTool(
    "daxops_download",
    {
      title: "Download a finished build",
      description:
        "Download a finished build's .pbix to disk by its job id (e.g. a build that was still running when an earlier call timed out).",
      inputSchema: {
        job: z.string().describe("the job id from a build / ai_build"),
        outPath: z
          .string()
          .optional()
          .describe("where to save the .pbix - a directory or a full *.pbix path; defaults to ./daxops-<job>.pbix"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ job, outPath }) =>
      run(async () => {
        const target = await resolveOutPath(outPath, job);
        const dl = await client.getBinary("/studio/download", { job });
        if (dl.bytes.length === 0) return error(`DaxOps returned an empty file for job ${job}.`);
        await writeFile(target, dl.bytes);
        const sizeKb = Math.round((dl.bytes.length / 1024) * 10) / 10;
        return text(`Saved ${sizeKb} KB to: ${target}\n(job ${job})`);
      }),
  );

  // ---------------------------------------------------------------- list dashboards
  server.registerTool(
    "daxops_list_dashboards",
    {
      title: "List saved dashboards",
      description:
        "List your saved dashboard definitions (id, name, solution/source, last updated). Requires the +Validation feature.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const res = await client.getJson("/dashboards");
        return text(formatDashboards(asArray(res.dashboards), asNumber(res.max, 0)));
      }),
  );

  // ---------------------------------------------------------------- save dashboard
  server.registerTool(
    "daxops_save_dashboard",
    {
      title: "Save a dashboard definition",
      description:
        "Save a reusable dashboard definition (name + solution-or-sourceId + chosen pages/branding) so you can reopen and rebuild it later. Provide exactly one of sourceId or solution. Requires the +Validation feature.",
      inputSchema: {
        name: z.string().min(1).describe("a name for the saved dashboard"),
        sourceId: z.string().optional().describe("a sourceId from daxops_upload_data"),
        solution: z.string().optional().describe("a Solution starter id from daxops_list_solutions"),
        pages: z.array(z.string()).optional().describe("ordered page keys"),
        theme: z.string().optional().describe("a theme key from daxops_list_themes"),
        title: z.string().optional().describe("the report title"),
        brandColor: z.string().optional().describe("a #RRGGBB hex brand colour"),
        logo: z.string().optional().describe("an optional base64 logo"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ name, sourceId, solution, pages, theme, title, brandColor, logo }) =>
      run(async () => {
        const err = requireSourceOrSolution(sourceId, solution);
        if (err) return error(err);
        const body: JsonObject = { name };
        if (sourceId) body.source_id = sourceId;
        if (solution) body.solution = solution;
        const report = buildReport({ pages, theme, title, brandColor, logo });
        if (report) body.report = report;
        const res = await client.postJson("/dashboards", body);
        const id = asNumber(res.id, 0);
        return text(`Saved dashboard "${name}" (id: ${id}).`);
      }),
  );

  // ---------------------------------------------------------------- open dashboard
  server.registerTool(
    "daxops_open_dashboard",
    {
      title: "Open a saved dashboard",
      description:
        "Fetch one saved dashboard's full definition (solution/source + pages + branding) by id so you can review or rebuild it. Requires the +Validation feature.",
      inputSchema: {
        id: z.number().int().positive().describe("the saved dashboard id from daxops_list_dashboards"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id }) =>
      run(async () => {
        const res = await client.getJson(`/dashboards/${id}`);
        const d = (res.dashboard as JsonObject) ?? {};
        const name = asString(d.name, "(untitled)");
        const solution = asString(d.solution);
        const sourceId = asString(d.sourceId) || asString(d.source_id);
        const report = (d.report as JsonObject) ?? {};
        const pages = asArray(report.pages).map((p) => asString(p)).filter(Boolean);
        const brand = (report.brand as JsonObject) ?? {};
        const lines = [`Dashboard [${id}] ${name}`];
        if (solution) lines.push(`solution: ${solution}`);
        if (sourceId) lines.push(`sourceId: ${sourceId}`);
        if (pages.length) lines.push(`pages: ${pages.join(", ")}`);
        const theme = asString(brand.theme);
        const title = asString(brand.title);
        const color = asString(brand.brandColor);
        if (title) lines.push(`title: ${title}`);
        if (theme) lines.push(`theme: ${theme}`);
        if (color) lines.push(`brandColor: ${color}`);
        if (brand.logo) lines.push("logo: (set)");
        return text(lines.join("\n"));
      }),
  );

  // ---------------------------------------------------------------- delete dashboard
  server.registerTool(
    "daxops_delete_dashboard",
    {
      title: "Delete a saved dashboard",
      description: "Delete one of your saved dashboard definitions by id. Requires the +Validation feature.",
      inputSchema: {
        id: z.number().int().positive().describe("the saved dashboard id from daxops_list_dashboards"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ id }) =>
      run(async () => {
        await client.deleteJson(`/dashboards/${id}`);
        return text(`Deleted dashboard ${id}.`);
      }),
  );
}
