import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import * as ftp from "../ftp-client.js";
import * as path from "path";
import { resolveLanAccess } from "../lan-access.js";
import { resolveSafeLocalPath, sanitizeRemotePath } from "../path-safety.js";

export function registerFileTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "list_files",
    "List files on a printer's SD card via FTP. Shows cached print files, timelapse videos, etc.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      path: z
        .string()
        .optional()
        .describe(
          "Remote directory path to list. Default: '/' (SD card root). Common paths: '/', '/timelapse/', '/cache/'",
        ),
    },
    async ({ printer, path: remotePath }) => {
      let dir: string;
      try {
        dir = sanitizeRemotePath(remotePath || "/");
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: err.message }],
        };
      }
      const printers = fleet.resolvePrinters(printer);

      const results = await Promise.allSettled(
        printers.map(async (conn) => {
          const { host, accessCode } = await resolveLanAccess(conn);
          const files = await ftp.listFiles(host, accessCode, dir);

          if (files.length === 0) {
            return printers.length > 1
              ? `[${conn.config.name || conn.config.id}] No files found in ${dir}`
              : `No files found in ${dir}`;
          }

          const header =
            printers.length > 1
              ? `### ${conn.config.name || conn.config.id} — ${dir}\n`
              : `### Files in ${dir}\n`;

          const rows = files.map((f) => {
            const sizeStr =
              f.type === "directory"
                ? "<DIR>"
                : formatSize(f.size);
            const safeName = f.name.replace(/[\r\n|]/g, " ");
            const safeDate = f.date.replace(/[\r\n|]/g, " ");
            return `| ${safeName} | ${sizeStr} | ${safeDate} | ${f.type} |`;
          });

          return `${header}| Name | Size | Modified | Type |\n|------|------|----------|------|\n${rows.join("\n")}`;
        }),
      );

      const text = results
        .map((r, i) =>
          r.status === "fulfilled"
            ? r.value
            : `[${printers[i].config.name || printers[i].config.id}] Error: ${(r as PromiseRejectedResult).reason?.message || r.reason}`,
        )
        .join("\n\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.tool(
    "upload_file",
    "Upload a local file to a printer's SD card via FTP. Supports .3mf, .gcode files. Use start_print after uploading to begin printing.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      local_path: z
        .string()
        .describe("Absolute path to the local file to upload"),
      remote_path: z
        .string()
        .optional()
        .describe(
          "Remote path on printer. Default: '/<filename>' (SD card root)",
        ),
    },
    async ({ printer, local_path, remote_path }) => {
      let safeLocalPath: string;
      let safeRemotePath: string | undefined;
      try {
        safeLocalPath = resolveSafeLocalPath(local_path, { mustExist: true });
        if (remote_path !== undefined) {
          safeRemotePath = sanitizeRemotePath(remote_path);
        }
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: err.message }],
        };
      }

      const ext = path.extname(safeLocalPath).toLowerCase();
      const allowed = [".3mf", ".gcode", ".stl"];
      if (!allowed.includes(ext)) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Only ${allowed.join(", ")} files can be uploaded. Got: ${ext || "(none)"}`,
            },
          ],
        };
      }

      return fleet.executeOnPrinters(printer, async (conn) => {
        const { host, accessCode } = await resolveLanAccess(conn);
        await ftp.uploadFile(host, accessCode, safeLocalPath, safeRemotePath);
        const filename = path.basename(safeLocalPath);
        return `Uploaded ${filename} to ${conn.config.name || conn.config.id}.`;
      });
    },
  );

  server.tool(
    "delete_file",
    "Delete a file from a printer's SD card via FTP.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      remote_path: z
        .string()
        .describe("Path of the file to delete on the printer (e.g. '/model.3mf')"),
    },
    async ({ printer, remote_path }) => {
      let safeRemotePath: string;
      try {
        safeRemotePath = sanitizeRemotePath(remote_path);
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: err.message }],
        };
      }
      if (safeRemotePath === "/") {
        return {
          content: [
            {
              type: "text" as const,
              text: "Refusing to delete SD card root '/'.",
            },
          ],
        };
      }

      return fleet.executeOnPrinters(printer, async (conn) => {
        const { host, accessCode } = await resolveLanAccess(conn);
        await ftp.deleteFile(host, accessCode, safeRemotePath);
        return `Deleted ${safeRemotePath}.`;
      });
    },
  );

  server.tool(
    "download_file",
    "Download a file from a printer's SD card to your local machine via FTP.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID (cannot use 'all' for downloads)"),
      remote_path: z
        .string()
        .describe("Path of the file on the printer (e.g. '/model.3mf')"),
      local_path: z
        .string()
        .describe("Local path to save the downloaded file"),
    },
    async ({ printer, remote_path, local_path }) => {
      let safeRemotePath: string;
      let safeLocalPath: string;
      try {
        safeRemotePath = sanitizeRemotePath(remote_path);
        safeLocalPath = resolveSafeLocalPath(local_path, { mustExist: false });
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: err.message }],
        };
      }

      const printers = fleet.resolvePrinters(printer);
      if (printers.length > 1) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Download only works with a single printer. Specify a printer ID.",
            },
          ],
        };
      }

      const conn = printers[0];
      try {
        const { host, accessCode } = await resolveLanAccess(conn);
        await ftp.downloadFile(host, accessCode, safeRemotePath, safeLocalPath);
        return {
          content: [
            {
              type: "text" as const,
              text: `Downloaded ${safeRemotePath} to ${safeLocalPath}.`,
            },
          ],
        };
      } catch (err: any) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Download failed: ${err.message}`,
            },
          ],
        };
      }
    },
  );
}

function formatSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const size = (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0);
  return `${size} ${units[i]}`;
}
