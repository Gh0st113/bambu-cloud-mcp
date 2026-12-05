import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import { MAX_BED_TEMP, MAX_NOZZLE_TEMP } from "../gcode-guard.js";

const SPEED_PROFILES: Record<string, number> = {
  silent: 1,
  standard: 2,
  sport: 3,
  ludicrous: 4,
};

const PERCENT_TO_SPEED_LEVEL: Record<number, { level: number; name: string }> = {
  50: { level: 1, name: "silent" },
  100: { level: 2, name: "standard" },
  124: { level: 3, name: "sport" },
  166: { level: 4, name: "ludicrous" },
};

const LEVEL_NAMES: Record<number, string> = {
  1: "silent (50%)",
  2: "standard (100%)",
  3: "sport (124%)",
  4: "ludicrous (166%)",
};

export function registerHardwareTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "set_speed",
    "Set print speed level on a printer (or all printers). Bambu firmware supports 4 discrete levels: silent (1 / 50%), standard (2 / 100%), sport (3 / 124%), ludicrous (4 / 166%).",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      profile: z
        .enum(["silent", "standard", "sport", "ludicrous"])
        .optional()
        .describe("Speed profile name. Takes priority over 'level'/'percent' if given."),
      level: z
        .number()
        .int()
        .min(1)
        .max(4)
        .optional()
        .describe("Discrete Bambu speed level (1=silent, 2=standard, 3=sport, 4=ludicrous)."),
      percent: z
        .number()
        .optional()
        .describe("Exact Bambu speed preset percentage: 50 (silent), 100 (standard), 124 (sport), or 166 (ludicrous)."),
    },
    async ({ printer, profile, level, percent }) => {
      let speed: number;
      let label: string;

      if (profile) {
        speed = SPEED_PROFILES[profile];
        label = `${profile} (level ${speed})`;
      } else if (level !== undefined) {
        if (!Number.isInteger(level) || level < 1 || level > 4) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Speed level must be an integer between 1 and 4.",
              },
            ],
          };
        }
        speed = level;
        label = `${LEVEL_NAMES[level]} (level ${speed})`;
      } else if (percent !== undefined) {
        const mapped = Number.isFinite(percent)
          ? PERCENT_TO_SPEED_LEVEL[percent]
          : undefined;
        if (!mapped) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Bambu MQTT print_speed only supports discrete presets: 50% (silent, level 1), 100% (standard, level 2), 124% (sport, level 3), or 166% (ludicrous, level 4).",
              },
            ],
          };
        }
        speed = mapped.level;
        label = `${mapped.name} (${percent}%, level ${speed})`;
      } else {
        return {
          content: [
            {
              type: "text" as const,
              text: "Specify either a profile (silent/standard/sport/ludicrous), level (1-4), or preset percent (50/100/124/166).",
            },
          ],
        };
      }

      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.setPrintSpeed(speed);
        return `Speed set to ${label}.`;
      });
    },
  );

  server.tool(
    "set_light",
    "Control the LED lights on a printer (or all printers). Supports chamber light and work light.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      light: z
        .enum(["chamber_light", "work_light"])
        .optional()
        .describe("Which light to control. Default: chamber_light"),
      mode: z.enum(["on", "off"]).describe("Turn the light on or off"),
    },
    async ({ printer, light, mode }) => {
      const node = light || "chamber_light";
      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.setLED(mode, node);
        // H2D has a second chamber light node for the right side
        if (node === "chamber_light" && conn.config.model?.toUpperCase() === "H2D") {
          await conn.mqtt.setLED(mode, "chamber_light2");
        }
        return `${node.replace("_", " ")} turned ${mode}.`;
      });
    },
  );

  server.tool(
    "set_temperature",
    "Set nozzle or bed temperature on a printer. Includes safety limits (nozzle max 300C, bed max 120C).",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      target: z
        .enum(["nozzle", "bed"])
        .describe("Which heater to set"),
      temperature: z
        .number()
        .describe("Target temperature in Celsius. Use 0 to turn off."),
    },
    async ({ printer, target, temperature }) => {
      const maxTemp = target === "nozzle" ? MAX_NOZZLE_TEMP : MAX_BED_TEMP;

      if (!Number.isFinite(temperature) || temperature < 0 || temperature > maxTemp) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Temperature must be between 0 and ${maxTemp}°C for ${target}.`,
            },
          ],
        };
      }

      const gcode =
        target === "nozzle"
          ? `M104 S${temperature}`
          : `M140 S${temperature}`;

      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.sendGcode(gcode);
        return `${target} temperature set to ${temperature}°C.`;
      });
    },
  );

  server.tool(
    "set_nozzle",
    "Set the nozzle diameter on a printer (for profile selection).",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      diameter: z
        .number()
        .finite()
        .min(0.1)
        .max(2.0)
        .describe("Nozzle diameter in mm (0.1 to 2.0, e.g. 0.4, 0.6, 0.8)"),
    },
    async ({ printer, diameter }) => {
      if (!Number.isFinite(diameter) || diameter < 0.1 || diameter > 2.0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Nozzle diameter must be between 0.1 and 2.0 mm.",
            },
          ],
        };
      }
      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.setNozzle(diameter);
        return `Nozzle diameter set to ${diameter}mm.`;
      });
    },
  );
}
