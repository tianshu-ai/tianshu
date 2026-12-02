// Encrypted storage for MCP request headers.
//
// MCP servers are usually authenticated with a bearer token in an
// `Authorization` header. Keeping that token in config.json — even at
// mode 0600 — means it travels with every backup, config export, or
// stray `git add`. Permission bits are not encryption.
//
// Shape:
//   <home>/secrets.key                    32 random bytes, hex, mode 0600
//   <tenant>/secrets/mcp-<serverId>.json  { "<Header>": "enc:v1:iv:tag:ct" }
//
// The key file is generated on first write and never rotated
// automatically: rotating it without re-encrypting every stored value
// would silently lose them. Losing the file means the ciphertext cannot
// be recovered, which is the point of encrypting it.
//
// Plaintext values are still accepted on read (`enc:v1:` prefix is the
// discriminator), so an entry written by an older build keeps working
// until its next save rewrites it.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getTianshuHome } from "./paths.js";

const PREFIX = "enc:v1:";
const ALGO = "aes-256-gcm";

/**
 * Header names whose values are encrypted at rest. Everything else
 * (Accept, Content-Type, custom routing headers) stays in config.json —
 * it is diagnostic metadata, not a credential, and keeping it readable
 * makes misconfiguration much easier to debug.
 *
 * Matching is case-insensitive; HTTP header names are.
 */
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "apikey",
  "x-auth-token",
  "x-access-token",
  "cookie",
  "set-cookie",
]);

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADERS.has(name.toLowerCase());
}

function keyPath(home: string): string {
  return path.join(home, "secrets.key");
}

/**
 * Read the master key, creating it on first use.
 *
 * A short key file (< 64 hex chars) is treated as corrupt rather than
 * padded: silently deriving a different key would make every existing
 * ciphertext undecryptable with a confusing "bad decrypt" instead of a
 * clear "the key file is wrong".
 */
function getMasterKey(home: string): Buffer {
  const file = keyPath(home);
  if (fs.existsSync(file)) {
    const hex = fs.readFileSync(file, "utf8").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new Error(
        `invalid secrets key at ${file}: expected 64 hex chars (32 bytes)`,
      );
    }
    return Buffer.from(hex, "hex");
  }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${key.toString("hex")}\n`, { mode: 0o600 });
  return key;
}

export function encryptValue(plain: string, home: string = getTianshuHome()): string {
  const key = getMasterKey(home);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

/**
 * Decrypt a stored value.
 *
 * Values without the `enc:v1:` prefix are returned as-is: they were
 * written before encryption existed (or by a caller that deliberately
 * stores a non-secret). A value WITH the prefix that fails to decrypt
 * returns "" rather than throwing — one corrupt header should not take
 * down the whole MCP server, and an empty value fails loudly at the
 * upstream anyway.
 */
export function decryptValue(stored: string, home: string = getTianshuHome()): string {
  if (!stored.startsWith(PREFIX)) return stored;
  try {
    const [ivB64, tagB64, ctB64] = stored.slice(PREFIX.length).split(":");
    if (!ivB64 || !tagB64 || !ctB64) return "";
    const key = getMasterKey(home);
    const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(ctB64, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return "";
  }
}

function secretFile(home: string, tenantId: string, serverId: string): string {
  // serverId is validated as [a-z0-9-] upstream; belt and braces here so
  // a malformed id can never escape the secrets directory.
  const safe = serverId.replace(/[^a-z0-9-]/gi, "_");
  return path.join(home, "tenants", tenantId, "secrets", `mcp-${safe}.json`);
}

export function readMcpHeaders(
  home: string,
  tenantId: string,
  serverId: string,
): Record<string, string> {
  const file = secretFile(home, tenantId, serverId);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Replace the stored header set for one server. Empty map deletes the file. */
export function writeMcpHeaders(
  home: string,
  tenantId: string,
  serverId: string,
  headers: Record<string, string>,
): void {
  const file = secretFile(home, tenantId, serverId);
  if (Object.keys(headers).length === 0) {
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    return;
  }
  // Encrypt HERE, not at the call site: every writer (tenant PUT, platform
  // PUT, any future route) goes through this one function, and a caller
  // that forgets to encrypt would silently persist a cleartext token.
  const encrypted: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    // Already-encrypted values pass through unchanged so a read-modify-write
    // of an untouched header does not double-encrypt it.
    encrypted[k] = v.startsWith(PREFIX) ? v : encryptValue(v, home);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(encrypted, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function deleteMcpHeaders(
  home: string,
  tenantId: string,
  serverId: string,
): void {
  const file = secretFile(home, tenantId, serverId);
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
}

/**
 * Split an incoming headers map into "keep in config" and "encrypt".
 * Values equal to the mask sentinel mean "unchanged" — callers pass the
 * previously stored value in that case, so the sentinel never reaches
 * disk.
 */
export function splitHeaders(
  headers: Record<string, string>,
): { plain: Record<string, string>; secret: Record<string, string> } {
  const plain: Record<string, string> = {};
  const secret: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (isSensitiveHeader(k)) secret[k] = v;
    else plain[k] = v;
  }
  return { plain, secret };
}

/** Merge stored (encrypted) headers with the plaintext part for runtime use. */
export function resolveHeaders(
  home: string,
  tenantId: string,
  serverId: string,
  plainHeaders: Record<string, string> | undefined,
): Record<string, string> {
  const stored = readMcpHeaders(home, tenantId, serverId);
  const out: Record<string, string> = { ...(plainHeaders ?? {}) };
  for (const [k, v] of Object.entries(stored)) {
    out[k] = decryptValue(v, home);
  }
  return out;
}
