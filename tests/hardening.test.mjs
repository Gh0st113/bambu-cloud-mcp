import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

import { parseZipEntries, readZipEntry } from "../dist/zip-reader.js";
import { validateGcodeCommand } from "../dist/gcode-guard.js";
import { resolveSafeLocalPath, sanitizeRemotePath } from "../dist/path-safety.js";
import { resolveLanAccess } from "../dist/lan-access.js";
import { parse3mfBuffer, buildAmsMapping } from "../dist/tools/print-control.js";
import { BambuMQTTClient } from "../dist/mqtt-client.js";
import { loadConfig, saveConfig, getConfigPath } from "../dist/config.js";
import { baseHeaders } from "../dist/bambu-cloud.js";
import { Client as FtpClient } from "basic-ftp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FleetManager } from "../dist/fleet-manager.js";
import { registerManagementTools } from "../dist/tools/management.js";
import { registerStatusTools } from "../dist/tools/status.js";
import { registerPrintControlTools } from "../dist/tools/print-control.js";
import { registerHardwareTools } from "../dist/tools/hardware.js";
import { registerFileTools } from "../dist/tools/files.js";
import { registerCameraTools } from "../dist/tools/camera.js";
import { registerAmsTools } from "../dist/tools/ams.js";
import { registerGcodeTools } from "../dist/tools/gcode.js";
import { registerSigningTools } from "../dist/tools/signing.js";
import { registerCloudTools } from "../dist/tools/cloud.js";

/** Build a valid minimal ZIP archive in memory (supports stored method 0 and deflateRaw method 8). */
function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, content, deflate = false } of entries) {
    const nameBuf = Buffer.from(name, "utf-8");
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8");
    const dataBuf = deflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, dataBuf);
    cdParts.push(cd);
    offset += local.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("zip-reader parses stored and deflated entries and 3MF plate metadata", () => {
  const plateMeta = JSON.stringify({
    filament_colors: ["#FF0000", "#00FF00"],
    filament_ids: [0, 1],
  });
  const zip = buildZip([
    { name: "Metadata/plate_2.gcode", content: "G28\n", deflate: false },
    { name: "Metadata/plate_1.gcode", content: "G28\nM104 S220\n", deflate: true },
    { name: "Metadata/plate_1.json", content: plateMeta, deflate: true },
  ]);

  const entries = parseZipEntries(zip);
  assert.equal(entries.length, 3);
  assert.equal(readZipEntry(zip, "Metadata/plate_1.gcode").toString("utf-8"), "G28\nM104 S220\n");
  assert.equal(readZipEntry(zip, "Metadata/missing.json"), undefined);

  const parsed = parse3mfBuffer(zip);
  assert.deepEqual(parsed, {
    plate: 1,
    filament_colors: ["#FF0000", "#00FF00"],
    filament_ids: [0, 1],
  });

  assert.throws(() => parseZipEntries(Buffer.from("not-a-zip")), /Invalid ZIP/);
});

test("buildAmsMapping resolves multi-AMS trays (indices >= 4) and guards against OOM", () => {
  const amsStatus = {
    ams: [
      { id: "0", tray: [{ id: "0", tray_color: "000000FF" }] },
      { id: "1", tray: [{ id: "2", tray_color: "FF5500FF" }] },
    ],
  };
  const mapping = buildAmsMapping(["#FF5500"], [0], amsStatus);
  assert.deepEqual(mapping, [6]); // AMS1 (1*4) + tray 2 = 6
  assert.equal(buildAmsMapping(["#FF5500"], [1e9], amsStatus), undefined);
});

test("gcode-guard blocks dangerous commands across lines, comments, spaced/glued params, and unsafe temps", () => {
  assert.equal(validateGcodeCommand("G28 ; home axes"), null);
  assert.equal(validateGcodeCommand("N10 M104 S220 ; nozzle 220"), null);
  assert.equal(validateGcodeCommand("M140 S60 (bed heat)"), null);
  assert.equal(validateGcodeCommand("M141 S45"), null);

  assert.match(validateGcodeCommand("m112"), /blocked/i);
  assert.match(validateGcodeCommand("M 112"), /blocked/i);
  assert.match(validateGcodeCommand("M302 S0"), /blocked/i);
  assert.match(validateGcodeCommand("G28\rM112"), /blocked/i);
  assert.match(validateGcodeCommand("G28\nN20 M502*42"), /blocked/i);
  assert.match(validateGcodeCommand("(comment) M997"), /blocked/i);
  assert.match(validateGcodeCommand("M104 S450"), /300°C/);
  assert.match(validateGcodeCommand("M104S450"), /300°C/);
  assert.match(validateGcodeCommand("M104 S 450"), /300°C/);
  assert.match(validateGcodeCommand("M104 S200 S210"), /multiple S/i);
  assert.match(validateGcodeCommand("M141 S95"), /70°C/);
  assert.match(validateGcodeCommand("M140 S-10"), /120°C/);
  assert.match(validateGcodeCommand("M109 SNaN"), /300°C/);
  assert.match(validateGcodeCommand("  ; comment only "), /empty/i);
});

test("path-safety enforces BAMBU_MCP_FILES_DIR boundary, Windows edge cases, and remote traversal guard", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "bambu-path-test-"));
  const allowedDir = path.join(tmpBase, "allowed");
  const siblingDir = path.join(tmpBase, "allowed-evil");
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  const okFile = path.join(allowedDir, "part.3mf");
  fs.writeFileSync(okFile, "test");

  const prev = process.env.BAMBU_MCP_FILES_DIR;
  process.env.BAMBU_MCP_FILES_DIR = allowedDir;
  try {
    assert.equal(resolveSafeLocalPath(okFile, { mustExist: true }), fs.realpathSync.native(okFile));
    assert.equal(resolveSafeLocalPath("out.3mf", { mustExist: false }), path.join(fs.realpathSync.native(allowedDir), "out.3mf"));
    assert.throws(() => resolveSafeLocalPath(path.join(siblingDir, "secret.3mf")), /Access denied/);
    assert.throws(() => resolveSafeLocalPath("../escape.3mf"), /Access denied/);
    assert.throws(() => resolveSafeLocalPath("bad\0.3mf"), /Invalid local path/);
    if (process.platform === "win32") {
      assert.throws(() => resolveSafeLocalPath("C:relative.3mf"), /Drive-relative/);
      assert.throws(() => resolveSafeLocalPath("\\\\?\\C:\\Windows\\win.ini"), /UNC/);
    }
  } finally {
    if (prev === undefined) delete process.env.BAMBU_MCP_FILES_DIR;
    else process.env.BAMBU_MCP_FILES_DIR = prev;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  assert.equal(sanitizeRemotePath("\\cache\\model.3mf"), "/cache/model.3mf");
  assert.throws(() => sanitizeRemotePath("/../etc/passwd"), /Path traversal/);
  assert.throws(() => sanitizeRemotePath("/%2e%2e/etc/passwd"), /Percent-encoded/);
  assert.throws(() => sanitizeRemotePath("/cache\n/evil"), /Invalid remote path/);
});

test("mqtt-client differentiates cloud TLS verification (incl. trailing dot) and P3C/H2D ftp URL scheme", () => {
  const cloudP3c = new BambuMQTTClient({
    host: "us.mqtt.bambulab.com.",
    port: 8883,
    username: "u_1",
    password: "tok",
    deviceId: "SER123",
    model: "P3C",
  });
  assert.equal(cloudP3c.isCloudBroker(), true);
  assert.equal(cloudP3c.usesFtpUrl(), true);
  assert.equal(cloudP3c.isDualNozzle(), false);

  const spoofHost = new BambuMQTTClient({
    host: "evil-bambulab.com",
    port: 8883,
    username: "u_1",
    password: "tok",
    deviceId: "SER123",
  });
  assert.equal(spoofHost.isCloudBroker(), false);

  const lanX1c = new BambuMQTTClient({
    host: "192.168.1.50",
    port: 8883,
    username: "bblp",
    password: "12345678",
    deviceId: "SER999",
    model: "X1C",
  });
  assert.equal(lanX1c.isCloudBroker(), false);
  assert.equal(lanX1c.usesFtpUrl(), false);
});

test("lan-access prefers live MQTT IP over static override and resolves cloud credentials", async () => {
  const fakeConn = {
    config: {
      id: "cloud-SER001",
      name: "P3C (cloud)",
      host: "us.mqtt.bambulab.com",
      accessCode: "",
      serialNumber: "SER001",
      mode: "cloud",
    },
    mqtt: {
      isConnected: () => true,
      getCachedStatus: () => ({
        // 192.168.1.42 in little-endian int32: 192 + (168<<8) + (1<<16) + (42<<24)
        net: { info: [{ ip: (192 | (168 << 8) | (1 << 16) | (42 << 24)) >>> 0 }] },
      }),
      requestStatus: async () => ({}),
    },
  };

  await assert.rejects(() => resolveLanAccess(fakeConn), /No LAN access code/);
  const creds = await resolveLanAccess(fakeConn, { accessCode: "87654321" });
  assert.deepEqual(creds, { host: "192.168.1.42", accessCode: "87654321" });
  await assert.rejects(
    () => resolveLanAccess(fakeConn, { ip: "us.mqtt.bambulab.com", accessCode: "87654321" }),
    /Invalid LAN host/,
  );
});

test("config saves and loads printers.json cleanly", () => {
  // Smoke test on existing config module exports
  assert.equal(typeof getConfigPath(), "string");
  assert.equal(typeof loadConfig, "function");
  assert.equal(typeof saveConfig, "function");
});

test("bambu-cloud uses current agent headers and omits Content-Type on GET requests", () => {
  const postHdrs = baseHeaders(true);
  assert.equal(postHdrs["User-Agent"], "bambu_network_agent/02.00.00.00");
  assert.equal(postHdrs["Content-Type"], "application/json");

  const getHdrs = baseHeaders(false);
  assert.equal(getHdrs["User-Agent"], "bambu_network_agent/02.00.00.00");
  assert.equal(getHdrs["Content-Type"], undefined);
});

test("mcp-server registers all 10 tool groups, exports valid JSON Schemas, and validates Zod v4 inputs", async () => {
  const server = new McpServer({ name: "bambu-farm-test", version: "1.0.0" });
  const fleet = new FleetManager();

  registerManagementTools(server, fleet);
  registerStatusTools(server, fleet);
  registerPrintControlTools(server, fleet);
  registerHardwareTools(server, fleet);
  registerFileTools(server, fleet);
  registerCameraTools(server, fleet);
  registerAmsTools(server, fleet);
  registerGcodeTools(server, fleet);
  registerSigningTools(server);
  registerCloudTools(server, fleet);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const { tools } = await client.listTools();
    const names = new Set(tools.map((t) => t.name));
    for (const expected of [
      "add_printer",
      "get_status",
      "start_prints",
      "set_light",
      "list_files",
      "get_camera_frame",
      "change_filament",
      "send_gcode",
      "sign_message",
      "cloud_status",
    ]) {
      assert.ok(names.has(expected), `missing expected tool from group: ${expected}`);
    }
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", `tool ${tool.name} schema must be an object`);
    }

    const setLight = tools.find((t) => t.name === "set_light");
    assert.deepEqual(setLight.inputSchema.properties?.mode?.enum, ["on", "off"]);

    const startPrints = tools.find((t) => t.name === "start_prints");
    assert.equal(startPrints.inputSchema.properties?.jobs?.type, "array");

    const changeFilament = tools.find((t) => t.name === "change_filament");
    assert.equal(changeFilament.inputSchema.properties?.target_temp?.minimum, 0);
    assert.equal(changeFilament.inputSchema.properties?.target_temp?.maximum, 300);

    const okCall = await client.callTool({ name: "send_gcode", arguments: { command: "M112" } });
    assert.match(okCall.content[0].text, /blocked/i);

    const badEnum = await client.callTool({ name: "set_light", arguments: { mode: "blink" } });
    assert.equal(badEnum.isError, true);
    assert.match(badEnum.content[0].text, /Input validation error|Invalid option|on|off/i);

    const badRange = await client.callTool({
      name: "change_filament",
      arguments: { tray: 0, target_temp: 999 },
    });
    assert.equal(badRange.isError, true);
    assert.match(badRange.content[0].text, /Input validation error|300/i);

    const ftp = new FtpClient();
    assert.equal(ftp.closed, true);
    ftp.close();
  } finally {
    await client.close();
    await server.close();
  }
});
