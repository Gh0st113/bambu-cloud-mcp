import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager, PrinterConnection } from "../fleet-manager.js";
import { downloadFile } from "../ftp-client.js";
import { resolveLanAccess } from "../lan-access.js";
import { sanitizeRemotePath } from "../path-safety.js";
import { parseZipEntries, readZipEntry } from "../zip-reader.js";
import { randomUUID } from "node:crypto";
import { tmpdir } from "os";
import { join } from "path";
import { unlinkSync, readFileSync, statSync } from "fs";

export interface PlateInfo {
  plate: number;
  filament_colors: string[];
  filament_ids: number[];
}

// Cache 3MF analysis results keyed by printer ID + remote path
const plateInfoCache = new Map<string, { info: PlateInfo; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

export function parse3mfBuffer(buf: Buffer): PlateInfo | undefined {
  const entries = parseZipEntries(buf);
  const plates: number[] = [];
  for (const entry of entries) {
    const match = /^Metadata\/plate_(\d+)\.gcode$/.exec(entry.name);
    if (match) {
      plates.push(parseInt(match[1], 10));
    }
  }
  plates.sort((a, b) => a - b);
  if (plates.length === 0) return undefined;

  const plate = plates[0];
  let filamentColors: string[] = [];
  let filamentIds: number[] = [];

  try {
    const jsonBuf = readZipEntry(buf, `Metadata/plate_${plate}.json`);
    if (jsonBuf) {
      const meta = JSON.parse(jsonBuf.toString("utf-8"));
      filamentColors = meta.filament_colors || [];
      filamentIds = meta.filament_ids || [];
    }
  } catch {}

  return { plate, filament_colors: filamentColors, filament_ids: filamentIds };
}

/**
 * Detect which plate has gcode and read its filament metadata from the 3MF.
 * Results are cached per printer + remote path to avoid redundant downloads.
 */
async function detect3mfInfo(
  conn: PrinterConnection,
  remotePath: string,
): Promise<PlateInfo | undefined> {
  const safeRemote = sanitizeRemotePath(remotePath);
  const cacheKey = `${conn.config.id}:${safeRemote}`;
  const cached = plateInfoCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.info;
  }

  const tmp = join(tmpdir(), `bambu-mcp-${randomUUID()}.3mf`);
  try {
    const { host, accessCode } = await resolveLanAccess(conn);
    await downloadFile(host, accessCode, safeRemote, tmp);
    const MAX_3MF_BYTES = 128 * 1024 * 1024;
    if (statSync(tmp).size > MAX_3MF_BYTES) {
      return undefined;
    }
    const info = parse3mfBuffer(readFileSync(tmp));
    if (!info) return undefined;
    plateInfoCache.set(cacheKey, { info, timestamp: Date.now() });
    return info;
  } catch {
    return undefined;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

/**
 * Build ams_mapping by matching filament colors from the 3MF against
 * the printer's AMS tray colors. Returns an array where each index
 * corresponds to a slicer filament slot, and the value is the global
 * AMS tray index (AMS0: 0-3, AMS1: 4-7, etc.).
 */
export function buildAmsMapping(
  filamentColors: string[],
  filamentIds: number[],
  amsStatus: any,
): number[] | undefined {
  if (!amsStatus?.ams || !Array.isArray(amsStatus.ams)) return undefined;
  if (filamentColors.length === 0 || filamentIds.length === 0) return undefined;

  // Build a flat list of { globalIndex, color } from all AMS trays
  const trays: { globalIndex: number; color: string }[] = [];
  for (const ams of amsStatus.ams) {
    const amsIdx = parseInt(ams.id, 10);
    for (const tray of ams.tray || []) {
      const trayIdx = parseInt(tray.id, 10);
      const globalIndex = amsIdx * 4 + trayIdx;
      // tray_color is "RRGGBBAA", filament_colors are "#RRGGBB"
      const color = (tray.tray_color || "").substring(0, 6).toUpperCase();
      trays.push({ globalIndex, color });
    }
  }

  // Validate filamentIds/filamentColors against crafted 3MF JSON OOM
  const validIds = filamentIds.filter(
    (id) => Number.isInteger(id) && id >= 0 && id <= 63,
  );
  if (validIds.length === 0 || filamentColors.length > 64) return undefined;

  const maxId = Math.max(...validIds);
  const mapping = Array.from({ length: maxId + 1 }, (_, i) => i);

  for (let i = 0; i < filamentColors.length && i < filamentIds.length; i++) {
    const fid = filamentIds[i];
    if (!Number.isInteger(fid) || fid < 0 || fid > maxId) continue;
    const needed = String(filamentColors[i] || "").replace("#", "").toUpperCase();
    const match = trays.find((t) => t.color === needed);
    if (match) {
      mapping[fid] = match.globalIndex;
    }
  }

  return mapping;
}

export function registerPrintControlTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "pause_print",
    "Pause the current print on a printer (or all printers).",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.pausePrint();
        return "Print paused.";
      });
    },
  );

  server.tool(
    "resume_print",
    "Resume a paused print on a printer (or all printers).",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.resumePrint();
        return "Print resumed.";
      });
    },
  );

  server.tool(
    "stop_print",
    "Stop/cancel the current print on a printer (or all printers). WARNING: This cannot be undone.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.stopPrint();
        return "Print stopped.";
      });
    },
  );

  server.tool(
    "start_print",
    "Start printing a file that is already on the printer's SD card. Supports .3mf and .gcode files. Use list_files to see available files, or upload_file to add one first.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      file: z
        .string()
        .describe(
          "Filename on the printer's SD card (e.g. 'model.3mf' or 'benchy.gcode')",
        ),
      path: z
        .string()
        .optional()
        .describe(
          "Directory path where the file was found by list_files (e.g. '/', '/cache/'). If omitted, defaults based on printer model.",
        ),
      plate: z
        .number()
        .optional()
        .describe("Plate number for .3mf files (1-based, default: 1)"),
      ams_mapping: z
        .array(z.number())
        .optional()
        .describe(
          "AMS slot mapping array. Index = color in file, value = AMS slot (0-3) or -1 for external spool. Default: [0]",
        ),
      bed_type: z
        .enum(["auto", "cool_plate", "eng_plate", "hot_plate", "textured_plate"])
        .optional()
        .describe("Bed/plate type. Default: auto"),
      bed_leveling: z
        .boolean()
        .optional()
        .describe("Enable auto bed leveling. Default: true"),
      flow_cali: z
        .boolean()
        .optional()
        .describe("Enable flow calibration. Default: false"),
      vibration_cali: z
        .boolean()
        .optional()
        .describe("Enable vibration calibration. Default: false"),
      timelapse: z
        .boolean()
        .optional()
        .describe("Record timelapse. Default: false"),
      layer_inspect: z
        .boolean()
        .optional()
        .describe("Enable first layer inspection. Default: false"),
      use_ams: z
        .boolean()
        .optional()
        .describe("Use AMS for filament. Default: true"),
      nozzle_offset_cali: z
        .boolean()
        .optional()
        .describe("Enable nozzle offset calibration check before printing (H2D dual-nozzle only). Default: false"),
    },
    async ({
      printer,
      file,
      path,
      plate,
      ams_mapping,
      bed_type,
      bed_leveling,
      flow_cali,
      vibration_cali,
      timelapse,
      layer_inspect,
      use_ams,
      nozzle_offset_cali,
    }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        if (!file || /[/\\]|\.\./.test(file)) {
          throw new Error(`Invalid filename: '${file}'. Put directories in 'path', not 'file'.`);
        }
        const dir = path ? sanitizeRemotePath(path) : undefined;
        // Auto-detect plate and AMS mapping for 3MF files when not specified
        let resolvedPlate = plate;
        let resolvedAmsMapping = ams_mapping;
        const needs3mfDetection =
          file.toLowerCase().endsWith(".3mf") && (!plate || !ams_mapping);
        if (needs3mfDetection) {
          const remotePath = `${(dir || "/").replace(/\/$/, "")}/${file}`;
          const info = await detect3mfInfo(conn, remotePath);
          if (info) {
            if (!plate) resolvedPlate = info.plate;
            if (!ams_mapping) {
              // Match filament colors from 3MF to printer's AMS trays
              const status = conn.mqtt.getCachedStatus();
              resolvedAmsMapping = buildAmsMapping(
                info.filament_colors,
                info.filament_ids,
                status.ams,
              );
            }
          }
        }

        const result = await conn.mqtt.printFile({
          file,
          path: dir,
          plate: resolvedPlate,
          ams_mapping: resolvedAmsMapping,
          bed_type,
          bed_leveling,
          flow_cali,
          vibration_cali,
          timelapse,
          layer_inspect,
          use_ams,
          nozzle_offset_cali,
        });
        const resultStr = JSON.stringify(result);
        const resVal = typeof result?.result === "string" ? result.result : "";
        const reasonVal = typeof result?.reason === "string" ? result.reason : "";
        const isFail =
          resVal.toUpperCase() === "FAIL" ||
          (reasonVal && reasonVal.toLowerCase() !== "success") ||
          Boolean(result?.error) ||
          (resVal && resVal.toLowerCase() !== "success");
        if (isFail) {
          return `Failed to start print: ${resultStr}`;
        }
        return `Print started: ${file}\nPrinter response: ${resultStr}`;
      });
    },
  );

  server.tool(
    "start_prints",
    "Start multiple prints across different printers in parallel. Much faster than calling start_print multiple times.",
    {
      jobs: z
        .array(
          z.object({
            printer: z.string().describe("Printer ID"),
            file: z.string().describe("Filename on the printer"),
            path: z
              .string()
              .optional()
              .describe("Directory path (e.g. '/', '/cache/')"),
            plate: z.number().optional().describe("Plate number (1-based)"),
            ams_mapping: z
              .array(z.number())
              .optional()
              .describe("AMS slot mapping array"),
          }),
        )
        .describe("Array of print jobs to start in parallel"),
    },
    async ({ jobs }) => {
      const results = await Promise.allSettled(
        jobs.map(async (job) => {
          const conn = fleet.getPrinter(job.printer);
          if (!conn) {
            throw new Error(
              `Printer '${job.printer}' not found. Available: ${fleet.listIds().join(", ") || "none"}`,
            );
          }

          if (!job.file || /[/\\]|\.\./.test(job.file)) {
            throw new Error(`Invalid filename: '${job.file}'.`);
          }
          const dir = job.path ? sanitizeRemotePath(job.path) : undefined;
          let resolvedPlate = job.plate;
          let resolvedAmsMapping = job.ams_mapping;
          const needs3mfDetection =
            job.file.toLowerCase().endsWith(".3mf") &&
            (!job.plate || !job.ams_mapping);
          if (needs3mfDetection) {
            const remotePath = `${(dir || "/").replace(/\/$/, "")}/${job.file}`;
            const info = await detect3mfInfo(conn, remotePath);
            if (info) {
              if (!job.plate) resolvedPlate = info.plate;
              if (!job.ams_mapping) {
                const status = conn.mqtt.getCachedStatus();
                resolvedAmsMapping = buildAmsMapping(
                  info.filament_colors,
                  info.filament_ids,
                  status.ams,
                );
              }
            }
          }

          const result = await conn.mqtt.printFile({
            file: job.file,
            path: dir,
            plate: resolvedPlate,
            ams_mapping: resolvedAmsMapping,
          });
          const resultStr = JSON.stringify(result);
          const resVal = typeof result?.result === "string" ? result.result : "";
          const reasonVal = typeof result?.reason === "string" ? result.reason : "";
          const isFail =
            resVal.toUpperCase() === "FAIL" ||
            (reasonVal && reasonVal.toLowerCase() !== "success") ||
            Boolean(result?.error) ||
            (resVal && resVal.toLowerCase() !== "success");
          if (isFail) {
            return `[${conn.config.name || job.printer}] Failed: ${resultStr}`;
          }
          return `[${conn.config.name || job.printer}] Print started: ${job.file}`;
        }),
      );

      const text = results
        .map((r) =>
          r.status === "fulfilled"
            ? r.value
            : `Error: ${(r as PromiseRejectedResult).reason?.message || r.reason}`,
        )
        .join("\n\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );
}
