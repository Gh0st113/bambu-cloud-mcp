export const BLOCKED_GCODE_PREFIXES = [
  "M112", // Emergency stop
  "M302", // Allow cold extrusion
  "M502", // Factory reset
  "M500", // Save to EEPROM
  "M501", // Restore from EEPROM
  "M997", // Firmware update
  "M999", // Reset after emergency stop
] as const;

export const MAX_NOZZLE_TEMP = 300;
export const MAX_BED_TEMP = 120;
export const MAX_CHAMBER_TEMP = 70;

const BLOCKED_SET = new Set<string>(BLOCKED_GCODE_PREFIXES);

/**
 * Strip G-code comments (; to EOL and (...) inline), optional line numbers (N123),
 * and checksums (*42), returning the normalized uppercase command string.
 */
function normalizeGcodeLine(rawLine: string): string {
  let line = rawLine.replace(/\([^)]*\)/g, " ");
  const semiIdx = line.indexOf(";");
  if (semiIdx >= 0) {
    line = line.slice(0, semiIdx);
  }
  const starIdx = line.indexOf("*");
  if (starIdx >= 0) {
    line = line.slice(0, starIdx);
  }
  line = line.trim().toUpperCase();
  // Strip optional leading line number token like N10 or N0010
  line = line.replace(/^N\d+\s*/, "").trim();
  return line;
}

/**
 * Validate a single or multi-line G-code payload before sending over MQTT.
 * Returns an error message if unsafe, or null if valid.
 */
export function validateGcodeCommand(command: string): string | null {
  if (typeof command !== "string" || command.includes("\0")) {
    return "Invalid G-code command.";
  }

  const lines = command.split(/\r\n|\r|\n/);
  let hasEffectiveCommand = false;

  for (const raw of lines) {
    const clean = normalizeGcodeLine(raw);
    if (!clean) continue;
    hasEffectiveCommand = true;

    const codeMatch = /^([GM])\s*(\d+)/.exec(clean);
    const code = codeMatch ? `${codeMatch[1]}${codeMatch[2]}` : undefined;

    if (code && BLOCKED_SET.has(code)) {
      return `G-code '${code}' is blocked for safety. Blocked commands: ${BLOCKED_GCODE_PREFIXES.join(", ")}`;
    }

    if (
      code === "M104" ||
      code === "M109" ||
      code === "M140" ||
      code === "M190" ||
      code === "M141" ||
      code === "M191"
    ) {
      const isNozzle = code === "M104" || code === "M109";
      const isChamber = code === "M141" || code === "M191";
      const maxTemp = isNozzle
        ? MAX_NOZZLE_TEMP
        : isChamber
          ? MAX_CHAMBER_TEMP
          : MAX_BED_TEMP;
      const targetName = isNozzle ? "nozzle" : isChamber ? "chamber" : "bed";

      const rest = clean.slice(codeMatch![0].length);
      const paramRe = /([A-Z])\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?=\s|[A-Z]|$)|[^\s]*)/g;
      let sCount = 0;
      let paramMatch: RegExpExecArray | null;
      while ((paramMatch = paramRe.exec(rest)) !== null) {
        if (paramMatch[1] !== "S") continue;
        sCount++;
        const rawVal = paramMatch[2];
        const temp = rawVal ? Number(rawVal) : NaN;
        if (!Number.isFinite(temp) || temp < 0 || temp > maxTemp) {
          return `G-code '${code}' rejected: ${targetName} temperature must be between 0 and ${maxTemp}°C.`;
        }
      }
      if (sCount > 1) {
        return `G-code '${code}' rejected: multiple S temperature parameters on one line.`;
      }
    }
  }

  if (!hasEffectiveCommand) {
    return "G-code command is empty.";
  }

  return null;
}
