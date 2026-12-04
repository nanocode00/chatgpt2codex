import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function normalizePublicHostname(value: string): string {
  const hostname = value.trim().toLowerCase();
  const labels = hostname.split(".");
  const suffix = labels.at(-1) ?? "";
  if (hostname.length > 253 || labels.length < 2 || !/[a-z]/.test(suffix) ||
      ["local", "localhost", "internal", "test", "invalid"].includes(suffix) ||
      /(^|\.)trycloudflare\.com$/.test(hostname) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("invalid Cloudflare hostname");
  }
  return hostname;
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_+/=.-]{20,4096}$/i.test(value);
}

async function dpapi(input: Buffer, encrypt: boolean): Promise<Buffer> {
  const method = encrypt ? "Protect" : "Unprotect";
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $result = [Security.Cryptography.ProtectedData]::${method}(
      $inputBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($result))
  `;
  const executable = path.join(process.env.SystemRoot ?? "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Windows DPAPI tunnel credential is unavailable"));
    const child = spawn(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    const output: Buffer[] = [];
    const timeout = setTimeout(() => { child.kill(); fail(); }, 8_000);
    child.stdout.on("data", chunk => output.push(chunk));
    child.stdin.on("error", fail);
    child.on("error", fail);
    child.on("close", code => {
      clearTimeout(timeout);
      if (code !== 0) return fail();
      const encoded = Buffer.concat(output).toString("ascii");
      if (!/^[a-z0-9+/]+={0,2}$/i.test(encoded)) return fail();
      resolve(Buffer.from(encoded, "base64"));
    });
    child.stdin.end(input.toString("base64"));
  });
}

function credentialPath(configDir: string, instance: string, hostname: string): string {
  const key = createHash("sha256").update(instance + "\0" + hostname).digest("hex");
  return path.join(configDir, "tunnel-credentials", key + ".dpapi");
}

async function readProtected(file: string): Promise<Buffer | undefined> {
  try {
    const encrypted = await readFile(file);
    if (encrypted.length > 8192) throw new Error("invalid protected tunnel credential");
    return dpapi(encrypted, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readLegacyWindowsTunnel(instance: string) {
  if (process.platform !== "win32" || instance !== "tauri-preview-v1") return undefined;
  const decoded = await readProtected(path.join(os.homedir(), ".config", "named-tunnel.dpapi"));
  if (!decoded) return undefined;
  const value = JSON.parse(decoded.toString("utf8")) as { hostname?: string; token?: string };
  if (typeof value.hostname !== "string" || !validToken(value.token)) throw new Error("invalid legacy tunnel credential");
  return { hostname: normalizePublicHostname(value.hostname), token: value.token };
}

export async function readWindowsTunnelToken(configDir: string, instance: string, hostname: string) {
  if (process.platform !== "win32") return undefined;
  const decoded = await readProtected(credentialPath(configDir, instance, hostname));
  if (decoded) {
    const token = decoded.toString("utf8");
    if (!validToken(token)) throw new Error("invalid protected tunnel credential");
    return token;
  }
  const legacy = await readLegacyWindowsTunnel(instance);
  return legacy?.hostname === hostname ? legacy.token : undefined;
}

export async function saveWindowsTunnelToken(configDir: string, instance: string, hostname: string, token: string) {
  if (process.platform !== "win32") throw new Error("Windows DPAPI storage is only available on Windows");
  if (!validToken(token)) throw new Error("invalid Cloudflare tunnel token");
  const target = credentialPath(configDir, instance, hostname);
  const temp = target + "." + randomUUID() + ".tmp";
  const encrypted = await dpapi(Buffer.from(token, "utf8"), true);
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await writeFile(temp, encrypted, { flag: "wx", mode: 0o600 });
    await rename(temp, target);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
