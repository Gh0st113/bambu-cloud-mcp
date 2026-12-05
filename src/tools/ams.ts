import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import { MAX_NOZZLE_TEMP } from "../gcode-guard.js";

export function registerAmsTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "change_filament",
    "Change to a different AMS filament tray on a printer.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID or omit for single printer"),
      tray: z
        .number()
        .int()
        .describe("Global AMS tray index (AMS0: 0-3, AMS1: 4-7, ..., up to 63) or 254 (external spool)"),
      target_temp: z
        .number()
        .int()
        .min(0)
        .max(MAX_NOZZLE_TEMP)
        .optional()
        .describe(`Target temperature for the filament change (0-${MAX_NOZZLE_TEMP}°C). Optional.`),
    },
    async ({ printer, tray, target_temp }) => {
      const isValidTray =
        Number.isInteger(tray) &&
        ((tray >= 0 && tray <= 63) || tray === 254 || tray === 255);
      if (!isValidTray) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Tray number must be an integer between 0 and 63 (or 254/255 for external spool).",
            },
          ],
        };
      }
      if (
        target_temp !== undefined &&
        (!Number.isFinite(target_temp) || target_temp < 0 || target_temp > MAX_NOZZLE_TEMP)
      ) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Target temperature must be between 0 and ${MAX_NOZZLE_TEMP}°C.`,
            },
          ],
        };
      }

      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.changeFilament(tray, target_temp);
        return `Changing to AMS tray ${tray}.`;
      });
    },
  );

  server.tool(
    "unload_filament",
    "Unload the current filament from the extruder on a printer (or all printers).",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.unloadFilament();
        return "Filament unload initiated.";
      });
    },
  );
}
