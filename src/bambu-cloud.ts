/**
 * Bambu Lab cloud API client.
 *
 * Implements the account login + device-discovery flow used by Bambu Handy /
 * Bambu Studio / OrcaSlicer, so printers can be controlled over the internet
 * via Bambu's cloud MQTT broker instead of the local network.
 *
 * Login can complete in one step, or return a challenge:
 *   - "verifyCode": Bambu emails a code; call login again with that code.
 *   - "tfa":        account has TOTP 2FA; complete via the tfa endpoint.
 *
 * References: the pybambu (Home Assistant ha-bambulab) cloud implementation.
 */

const API_HOST_GLOBAL = "https://api.bambulab.com";
const API_HOST_CHINA = "https://api.bambulab.cn";

function apiHost(region?: string): string {
  return (region || "").toLowerCase().startsWith("china")
    ? API_HOST_CHINA
    : API_HOST_GLOBAL;
}

// Headers mimicking the Bambu network agent — current agent version required or Cloudflare 403s.
export function baseHeaders(includeJsonContentType = true): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "bambu_network_agent/02.00.00.00",
    "X-BBL-Client-Name": "OrcaSlicer",
    "X-BBL-Client-Type": "slicer",
    "X-BBL-Client-Version": "02.00.00.00",
    "X-BBL-Language": "en-US",
    "X-BBL-OS-Type": "linux",
    "X-BBL-OS-Version": "6.2.0",
    "X-BBL-Agent-Version": "02.00.00.00",
    "X-BBL-Executable-info": "{}",
    "X-BBL-Agent-OS-Type": "linux",
    Accept: "application/json",
  };
  if (includeJsonContentType) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

export interface LoginResult {
  status: "success" | "verifyCode" | "tfa" | "error";
  accessToken?: string;
  refreshToken?: string;
  /** MQTT username derived from the token (e.g. "u_1234567"). */
  username?: string;
  /** Unix seconds expiry from the JWT, if decodable. */
  expiresAt?: number;
  /** Present when status === "tfa". */
  tfaKey?: string;
  message?: string;
}

export interface CloudDevice {
  dev_id: string;
  name: string;
  online: boolean;
  model?: string;
  productName?: string;
}

/** Decode a JWT payload without verifying (we only need claims). */
function decodeJwt(token: string): Record<string, any> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(payload, "base64").toString("utf-8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** MQTT username + expiry from an access token. */
export function deriveTokenInfo(token: string): {
  username?: string;
  expiresAt?: number;
} {
  const claims = decodeJwt(token);
  if (!claims) return {};
  // The token carries a "username" claim already in "u_<uid>" form.
  let username: string | undefined =
    typeof claims.username === "string" ? claims.username : undefined;
  if (!username && claims.uid != null) username = `u_${claims.uid}`;
  const expiresAt =
    typeof claims.exp === "number" ? claims.exp : undefined;
  return { username, expiresAt };
}

function buildLoginResult(data: any): LoginResult {
  const accessToken: string = data?.accessToken || "";
  if (accessToken) {
    const info = deriveTokenInfo(accessToken);
    return {
      status: "success",
      accessToken,
      refreshToken: data?.refreshToken || undefined,
      username: info.username,
      expiresAt: info.expiresAt,
    };
  }
  const loginType: string = data?.loginType || "";
  if (loginType === "verifyCode") {
    return { status: "verifyCode", message: "Email verification code required." };
  }
  if (loginType === "tfa") {
    return {
      status: "tfa",
      tfaKey: data?.tfaKey,
      message: "Two-factor (TOTP) code required.",
    };
  }
  return {
    status: "error",
    message:
      data?.message ||
      `Login did not return a token (loginType="${loginType || "unknown"}").`,
  };
}

async function postJson(
  url: string,
  body: Record<string, any>,
): Promise<{ ok: boolean; status: number; data: any; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: baseHeaders(),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data, text };
}

/** Step 1: password login. May succeed or return a challenge. */
export async function login(
  email: string,
  password: string,
  region?: string,
): Promise<LoginResult> {
  const { ok, status, data, text } = await postJson(
    `${apiHost(region)}/v1/user-service/user/login`,
    { account: email, password, apiError: "" },
  );
  if (!ok && !data) {
    throw new Error(
      `Login HTTP ${status}. ${status === 403 ? "Cloudflare blocked the request — try again shortly, or use a token from Bambu Handy." : text.slice(0, 200)}`,
    );
  }
  return buildLoginResult(data);
}

/** Ask Bambu to email a login verification code. */
export async function requestEmailCode(
  email: string,
  region?: string,
): Promise<void> {
  const { ok, status, text } = await postJson(
    `${apiHost(region)}/v1/user-service/user/sendemail/code`,
    { email, type: "codeLogin" },
  );
  if (!ok) {
    throw new Error(`Failed to request email code: HTTP ${status} ${text.slice(0, 160)}`);
  }
}

/** Step 2 (email path): complete login with the emailed code. */
export async function loginWithCode(
  email: string,
  code: string,
  region?: string,
): Promise<LoginResult> {
  const { data } = await postJson(
    `${apiHost(region)}/v1/user-service/user/login`,
    { account: email, code },
  );
  return buildLoginResult(data);
}

/** Step 2 (TOTP path): complete login with a 2FA authenticator code. */
export async function loginWithTfa(
  tfaKey: string,
  tfaCode: string,
  region?: string,
): Promise<LoginResult> {
  // The TFA endpoint lives on the www host and returns the token in a cookie.
  const webHost = (region || "").toLowerCase().startsWith("china")
    ? "https://bambulab.cn"
    : "https://bambulab.com";
  const res = await fetch(`${webHost}/api/sign-in/tfa`, {
    method: "POST",
    headers: baseHeaders(),
    body: JSON.stringify({ tfaKey, tfaCode }),
    redirect: "manual",
  });
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") || ""];
  let match: RegExpExecArray | null = null;
  for (const cookie of cookies) {
    match = /(?:^|;\s*)token=([^;]+)/.exec(cookie);
    if (match) break;
  }
  if (!match) {
    const text = await res.text();
    return {
      status: "error",
      message: `TFA did not return a token (HTTP ${res.status}). ${text.slice(0, 160)}`,
    };
  }
  let accessToken: string;
  try {
    accessToken = decodeURIComponent(match[1]);
  } catch {
    accessToken = match[1];
  }
  const info = deriveTokenInfo(accessToken);
  return {
    status: "success",
    accessToken,
    username: info.username,
    expiresAt: info.expiresAt,
  };
}

/** Refresh an access token using the refresh token. */
export async function refreshToken(
  refresh: string,
  region?: string,
): Promise<LoginResult> {
  const { data } = await postJson(
    `${apiHost(region)}/v1/user-service/user/refreshtoken`,
    { refreshToken: refresh },
  );
  return buildLoginResult(data);
}

/**
 * Get the MQTT username ("u_<uid>") for an account by querying the profile API.
 * Authoritative fallback when the JWT doesn't carry a usable username claim.
 */
export async function getAccountUsername(
  accessToken: string,
  region?: string,
): Promise<string> {
  const res = await fetch(
    `${apiHost(region)}/v1/design-user-service/my/preference`,
    {
      method: "GET",
      headers: { ...baseHeaders(false), Authorization: `Bearer ${accessToken}` },
    },
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`profile lookup HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("profile lookup returned non-JSON.");
  }
  const uid = data?.uid ?? data?.userId ?? data?.user_id ?? data?.uidStr;
  if (uid == null || uid === "") {
    throw new Error(
      `profile response had no uid (keys: ${Object.keys(data || {}).slice(0, 12).join(", ")})`,
    );
  }
  return `u_${uid}`;
}

/** List printers bound to the account. */
export async function listDevices(
  accessToken: string,
  region?: string,
): Promise<CloudDevice[]> {
  const res = await fetch(`${apiHost(region)}/v1/iot-service/api/user/bind`, {
    method: "GET",
    headers: { ...baseHeaders(false), Authorization: `Bearer ${accessToken}` },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`listDevices HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("listDevices returned non-JSON response.");
  }
  const devices = Array.isArray(data?.devices) ? data.devices : [];
  return devices.map((d: any) => ({
    dev_id: d.dev_id,
    name: d.name || d.dev_id,
    online: !!d.online,
    model: d.dev_model_name || d.dev_product_name,
    productName: d.dev_product_name,
  }));
}
