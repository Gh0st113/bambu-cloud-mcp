import type { PrinterConnection } from "./fleet-manager.js";
import { decodeIp, getCamera } from "./camera-store.js";

export interface LanCredentials {
  host: string;
  accessCode: string;
}

function isCloudBrokerHost(host: string): boolean {
  const normalized = host.toLowerCase().trim().replace(/\.+$/, "");
  return /(^|\.)bambulab\.(com|cn)$/.test(normalized);
}

/**
 * Resolve local LAN IP and 8-digit LAN access code for FTP / chamber camera access.
 * Supports both LAN printers and cloud-mode printers (prefers live MQTT IP over static override).
 */
export async function resolveLanAccess(
  conn: PrinterConnection,
  overrides: { ip?: string; accessCode?: string } = {},
): Promise<LanCredentials> {
  const serial = conn.config.serialNumber;
  const stored = getCamera(serial);

  let host = overrides.ip?.trim() || undefined;
  if (host && (/[\s/\\?#]/.test(host) || isCloudBrokerHost(host))) {
    throw new Error("Invalid LAN host override.");
  }
  if (!host && conn.config.mode !== "cloud" && conn.config.host && !isCloudBrokerHost(conn.config.host)) {
    host = conn.config.host;
  }
  if (!host) {
    const cached = conn.mqtt.getCachedStatus();
    host = decodeIp(cached.net?.info?.[0]?.ip) || undefined;
  }
  if (!host && conn.mqtt.isConnected()) {
    try {
      const st = await conn.mqtt.requestStatus();
      host = decodeIp(st.net?.info?.[0]?.ip) || undefined;
    } catch {}
  }
  if (!host) {
    host = stored?.ip;
  }

  if (!host || isCloudBrokerHost(host)) {
    throw new Error(
      `Could not determine LAN IP for ${conn.config.name}. Set it via set_camera_access or ensure the printer is online on your LAN.`,
    );
  }

  const accessCode =
    overrides.accessCode?.trim() ||
    stored?.accessCode ||
    conn.config.accessCode ||
    "";

  if (!accessCode) {
    throw new Error(
      `No LAN access code for ${conn.config.name}. Run set_camera_access with the 8-digit code from the printer's WLAN settings.`,
    );
  }

  return { host, accessCode };
}
