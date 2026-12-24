import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  promises as fsPromises,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { isIP, isIPv4, isIPv6 } from "node:net";
import { arch, homedir, hostname, platform, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const ALLOWED_GOOGLE_API_HOSTS = new Set<string>([
  "googleads.googleapis.com",
  "oauth2.googleapis.com"
]);

export const ALLOWED_OAUTH_SCOPES = new Set<string>([
  "https://www.googleapis.com/auth/adwords"
]);

export type TokenStorageMode = "encrypted-file" | "keychain" | "memory";

export interface EncryptedEnvelopeV1 {
  format: "google-ads-mcp-token-enc-v1" | "google-ads-mcp-secret-enc-v1";
  alg: "aes-256-gcm";
  kdf: "env-key-v1" | "keychain-v1" | "machine-scrypt-v1" | "machine-scrypt-v2";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  metadata?: {
    expires_at?: number;
    has_refresh_token?: boolean;
    scope?: string;
  };
}

export interface KeychainProvider {
  get(service: string, account: string): string | null;
  set(service: string, account: string, secret: string): void;
  delete?(service: string, account: string): void;
}

export interface CryptoKeyOptions {
  envKey?: string;
  storageMode?: TokenStorageMode;
  keychainProvider?: KeychainProvider;
  keychainAccount?: string;
}

const KEYCHAIN_SERVICE = "google-ads-mcp-unofficial";
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const MAX_LOCAL_JSON_BYTES = 1024 * 1024; // 1 MiB safety cap for local config/token files

const SENSITIVE_HOME_ENTRIES = new Set<string>([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".pgpass",
  ".bash_history",
  ".zsh_history",
  ".env"
]);

const SENSITIVE_HOME_RELATIVE_PREFIXES = [
  ["Library", "Keychains"]
];

const LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "localhost", "::1", "[::1]"]);
const WILDCARD_BIND_HOSTS = new Set<string>(["0.0.0.0", "::", "[::]"]);

const shownNotices = new Set<string>();

/** Tells the operator once, on stderr, about a setting or file that was adjusted. Never pass a secret here. */
export function noticeOnce(message: string): void {
  if (shownNotices.has(message)) return;
  shownNotices.add(message);
  console.error(`[google-ads-mcp] ${message}`);
}

// ── Outbound URL, SSRF, Redirect URI, Scope, and Entity ID Validation ────────

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

export function isWildcardBindHost(host: string): boolean {
  return WILDCARD_BIND_HOSTS.has(host.trim().toLowerCase());
}

export function isPrivateOrSpecialHost(rawHost: string): boolean {
  const cleaned = rawHost.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (!cleaned || cleaned.endsWith(".")) return true;

  if (
    cleaned === "localhost" ||
    cleaned.endsWith(".localhost") ||
    cleaned.endsWith(".local") ||
    cleaned.endsWith(".internal") ||
    cleaned === "metadata.google.internal" ||
    cleaned === "metadata.goog" ||
    cleaned === "metadata" ||
    cleaned === "instance-data"
  ) {
    return true;
  }

  if (isIPv4(cleaned)) {
    return isPrivateOrSpecialIpv4(cleaned);
  }
  if (isIPv6(cleaned)) {
    return isPrivateOrSpecialIpv6(cleaned);
  }
  return false;
}

function isPrivateOrSpecialIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isPrivateOrSpecialIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0]; // strip zone id if present
  if (lower === "::" || lower === "::1") return true;

  // Check IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice("::ffff:".length);
    if (isIPv4(tail)) return isPrivateOrSpecialIpv4(tail);
    const hexParts = tail.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isInteger(hi) && Number.isInteger(lo) && hi >= 0 && hi <= 0xffff && lo >= 0 && lo <= 0xffff) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrSpecialIpv4(ipv4);
      }
    }
    return true;
  }

  // Expand first 16-bit hextet for prefix checks
  const firstGroup = lower.startsWith("::") ? 0 : Number.parseInt(lower.split(":")[0] || "0", 16);
  if (!Number.isInteger(firstGroup)) return true;
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (includes fd00:ec2::254)
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (lower.startsWith("2001:db8:")) return true; // documentation
  if (lower.startsWith("100::")) return true; // discard
  if (lower.startsWith("64:ff9b:")) return true; // NAT64
  return false;
}

export function assertSafeOutboundUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string> = ALLOWED_GOOGLE_API_HOSTS
): URL {
  if (!rawUrl || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error("Blocked unsafe outbound URL: invalid or control characters present.");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Blocked unsafe outbound URL: malformed URL.");
  }
  if (url.protocol !== "https:") {
    throw new Error(`Blocked unsafe outbound URL scheme: ${url.protocol} (only https: is allowed).`);
  }
  if (url.username || url.password) {
    throw new Error("Blocked unsafe outbound URL: embedded credentials are not allowed.");
  }
  if (url.port && url.port !== "443") {
    throw new Error(`Blocked unsafe outbound URL port: ${url.port}.`);
  }
  const host = url.hostname.toLowerCase();
  if (isIP(host.replace(/^\[(.*)\]$/, "$1")) !== 0 || isPrivateOrSpecialHost(host)) {
    throw new Error(`Blocked unsafe outbound URL host: ${host}.`);
  }
  if (!allowedHosts.has(host)) {
    throw new Error(`Blocked outbound request to non-allowlisted host: ${host}.`);
  }
  // Reject traversal / encoded separators in path
  const rawAfterAuthority = rawUrl.slice(url.origin.length).split(/[?#]/)[0] ?? "";
  if (
    rawAfterAuthority.includes("..") ||
    rawAfterAuthority.includes("\\") ||
    rawAfterAuthority.includes("//") ||
    /%2e|%2f|%5c/i.test(rawAfterAuthority) ||
    url.pathname.includes("..")
  ) {
    throw new Error("Blocked unsafe outbound URL: path traversal or disallowed separator detected.");
  }
  return url;
}

export function validateRedirectUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new Error("Invalid GOOGLE_ADS_REDIRECT_URI: must be a well-formed URL without whitespace or control characters.");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid GOOGLE_ADS_REDIRECT_URI: malformed URL.");
  }
  if (url.username || url.password) {
    throw new Error("Invalid GOOGLE_ADS_REDIRECT_URI: embedded credentials are not allowed.");
  }
  if (url.hash) {
    throw new Error("Invalid GOOGLE_ADS_REDIRECT_URI: URL fragments are not allowed.");
  }
  // Loopback is always fine, with or without a port. Google's "Desktop" clients ship with
  // http://localhost, which people use by pasting the redirected URL back into the agent.
  if ((url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname)) {
    return trimmed;
  }
  if (url.protocol === "http:") {
    throw new Error(
      "Invalid GOOGLE_ADS_REDIRECT_URI: http:// redirect URIs are only permitted for loopback callbacks (e.g. http://127.0.0.1:3000/callback)."
    );
  }
  if (url.protocol === "https:") {
    const unbracketed = url.hostname.replace(/^\[(.*)\]$/, "$1");
    if (isIP(unbracketed) !== 0 || isPrivateOrSpecialHost(url.hostname)) {
      throw new Error("Invalid GOOGLE_ADS_REDIRECT_URI: private, loopback, link-local, or metadata targets are not permitted for https:// redirect URIs.");
    }
    if (url.port) {
      const portNum = Number(url.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        throw new Error("Invalid GOOGLE_ADS_REDIRECT_URI: invalid port.");
      }
    }
    return trimmed;
  }
  throw new Error(`Invalid GOOGLE_ADS_REDIRECT_URI: unsupported scheme '${url.protocol}' (only loopback http:// or public https:// allowed).`);
}

export function validateOAuthScopes(scopes: string[]): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error("OAuth scopes list must not be empty.");
  }
  const normalized: string[] = [];
  for (const scope of scopes) {
    const value = typeof scope === "string" ? scope.trim() : "";
    if (!ALLOWED_OAUTH_SCOPES.has(value)) {
      throw new Error(
        `Disallowed OAuth scope '${value}'. Only the Google Ads API scope (${[...ALLOWED_OAUTH_SCOPES].join(", ")}) is permitted.`
      );
    }
    if (!normalized.includes(value)) normalized.push(value);
  }
  return normalized;
}

export function validateGoogleAuthBrowserUrl(rawUrl: string): URL {
  if (!rawUrl || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error("Refusing to open malformed or unsafe OAuth URL in browser.");
  }
  const url = new URL(rawUrl);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "accounts.google.com" ||
    url.pathname !== "/o/oauth2/v2/auth" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443")
  ) {
    throw new Error("Refusing to open non-Google OAuth URL in browser.");
  }
  return url;
}

export function validateServicePath(servicePath: string): string {
  const trimmed = String(servicePath ?? "").trim();
  if (!/^[a-zA-Z][a-zA-Z0-9]*:[a-zA-Z][a-zA-Z0-9]*$/.test(trimmed)) {
    throw new Error(`Invalid Google Ads mutate servicePath: '${trimmed}'.`);
  }
  return trimmed;
}

export function validateNumericId(value: string, fieldName = "id"): string {
  const trimmed = String(value ?? "").trim();
  if (!/^\d{1,20}$/.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: must be a numeric Google Ads ID (digits only).`);
  }
  return trimmed;
}

export function validateCustomerId(value: string): string {
  const trimmed = String(value ?? "").trim();
  if (!/^[\d\s-]{7,20}$/.test(trimmed)) {
    throw new Error("Invalid customer_id: must contain 7-15 digits (optional dashes).");
  }
  const digits = trimmed.replace(/[^\d]/g, "");
  if (!/^\d{7,15}$/.test(digits)) {
    throw new Error("Invalid customer_id: must contain 7-15 digits.");
  }
  return digits;
}

// ── Local Path Boundary & Symlink Protection ─────────────────────────────────

export interface SafePathOptions {
  homeDir?: string;
  label?: string;
  allowTmpDir?: boolean;
}

function getAllowedRoots(options: SafePathOptions = {}): Array<{ raw: string; real: string; isHome: boolean }> {
  const homeCandidates = new Set<string>();
  if (options.homeDir) {
    homeCandidates.add(resolve(options.homeDir));
  } else {
    homeCandidates.add(resolve(homedir()));
    if (process.env.HOME) homeCandidates.add(resolve(process.env.HOME));
  }

  const roots: Array<{ raw: string; real: string; isHome: boolean }> = [];
  const seen = new Set<string>();

  const addRoot = (candidate: string, isHome: boolean) => {
    const raw = resolve(candidate);
    let real = raw;
    try {
      if (existsSync(raw)) real = realpathSync(raw);
    } catch {
      real = raw;
    }
    const key = `${raw}\0${real}\0${isHome}`;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push({ raw, real, isHome });
    }
  };

  for (const h of homeCandidates) addRoot(h, true);
  if (options.allowTmpDir === true) {
    addRoot(tmpdir(), false);
  }

  // Match more-specific roots first (e.g. a temp HOME inside tmpdir)
  roots.sort((a, b) => Math.max(b.raw.length, b.real.length) - Math.max(a.raw.length, a.real.length));
  return roots;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isSensitiveHomeRelativePath(relPath: string): boolean {
  const segments = relPath.split(sep).filter(Boolean);
  if (segments.length === 0) return false;
  if (SENSITIVE_HOME_ENTRIES.has(segments[0])) return true;
  for (const prefix of SENSITIVE_HOME_RELATIVE_PREFIXES) {
    if (segments.length >= prefix.length && prefix.every((part, idx) => segments[idx] === part)) {
      return true;
    }
  }
  return false;
}

export function resolveSafeLocalPath(rawPath: string, options: SafePathOptions = {}): string {
  const label = options.label ?? "local file path";
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error(`Refusing empty ${label}.`);
  }
  const trimmed = rawPath.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Refusing unsafe ${label}: control characters or null bytes are not allowed.`);
  }
  if (/^file:/i.test(trimmed) || URI_SCHEME_RE.test(trimmed)) {
    throw new Error(`Refusing unsafe ${label}: URI schemes such as file:// are not allowed.`);
  }
  const rawSegments = trimmed.split(/[/\\]+/);
  if (rawSegments.includes("..")) {
    throw new Error(`Refusing unsafe ${label}: path traversal segments ('..') are not allowed.`);
  }

  const resolved = resolve(trimmed);
  const roots = getAllowedRoots(options);
  const matched = roots.find((r) => isWithinRoot(resolved, r.raw) || isWithinRoot(resolved, r.real));
  if (!matched) {
    throw new Error(
      options.allowTmpDir === true
        ? `Refusing ${label} outside allowed user home or temp directory. Move it inside your home folder.`
        : `Refusing ${label} outside allowed user home directory. Move the file inside your home folder; in a container, mount the volume there or point HOME at it.`
    );
  }

  // Determine the relative path from whichever representation matched
  const baseRoot = isWithinRoot(resolved, matched.raw) ? matched.raw : matched.real;
  const relFromRoot = relative(baseRoot, resolved);

  if (matched.isHome && isSensitiveHomeRelativePath(relFromRoot)) {
    throw new Error(`Refusing ${label} pointing to a sensitive user credential location.`);
  }

  // Walk every component BELOW the matched root and reject any symbolic link
  const relParts = relFromRoot ? relFromRoot.split(sep).filter(Boolean) : [];
  let current = baseRoot;
  for (const part of relParts) {
    current = join(current, part);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to follow symbolic link in ${label}.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      throw error;
    }
  }

  // Also ensure the nearest existing ancestor's realpath stays inside the matched real root
  let ancestor = resolved;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (existsSync(ancestor)) {
    const realAncestor = realpathSync(ancestor);
    if (!isWithinRoot(realAncestor, matched.real)) {
      throw new Error(`Refusing ${label} resolving outside allowed directory boundary.`);
    }
  }

  return resolved;
}

export function isSecureFileMode(mode: number): boolean {
  if (platform() === "win32") return true;
  return (mode & 0o077) === 0;
}

export function formatFileMode(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
}

export function readFileStrictSync(
  rawPath: string,
  options: SafePathOptions & { requirePrivatePermissions?: boolean; maxBytes?: number } = {}
): { path: string; text: string; mode: number; securePermissions: boolean } | null {
  const safePath = resolveSafeLocalPath(rawPath, options);
  const label = options.label ?? "file";
  let fd: number;
  try {
    fd = openSync(safePath, constants.O_RDONLY | noFollowFlag());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new Error(`Refusing to follow symbolic link for ${label}.`);
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file for ${label}.`);
    }
    const maxBytes = options.maxBytes ?? MAX_LOCAL_JSON_BYTES;
    if (st.size > maxBytes) {
      throw new Error(`Refusing oversized ${label} (exceeds ${maxBytes} bytes).`);
    }
    const securePermissions = isSecureFileMode(st.mode);
    if (options.requirePrivatePermissions && !securePermissions) {
      throw new Error(
        `Refusing to read ${label} with insecure permissions (${formatFileMode(st.mode)}). Restrict permissions with: chmod 600 ${safePath}`
      );
    }
    const text = readFileSync(fd, "utf8");
    return { path: safePath, text, mode: st.mode, securePermissions };
  } finally {
    closeSync(fd);
  }
}

export async function readFileStrict(
  rawPath: string,
  options: SafePathOptions & { requirePrivatePermissions?: boolean; maxBytes?: number } = {}
): Promise<{ path: string; text: string; mode: number; securePermissions: boolean } | null> {
  const safePath = resolveSafeLocalPath(rawPath, options);
  const label = options.label ?? "file";
  let handle: fsPromises.FileHandle;
  try {
    handle = await fsPromises.open(safePath, constants.O_RDONLY | noFollowFlag());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new Error(`Refusing to follow symbolic link for ${label}.`);
    }
    throw error;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file for ${label}.`);
    }
    const maxBytes = options.maxBytes ?? MAX_LOCAL_JSON_BYTES;
    if (st.size > maxBytes) {
      throw new Error(`Refusing oversized ${label} (exceeds ${maxBytes} bytes).`);
    }
    let mode = st.mode;
    if (options.requirePrivatePermissions && !isSecureFileMode(mode)) {
      // Versions up to 0.1.7 read these files as they were. Close them to other accounts
      // instead of stopping someone whose setup worked yesterday.
      await handle.chmod(0o600).catch(() => undefined);
      mode = (await handle.stat()).mode;
      if (isSecureFileMode(mode)) {
        noticeOnce(`The ${label} was open to other accounts on this computer (${formatFileMode(st.mode)}). Its permissions are now 600.`);
      }
    }
    const securePermissions = isSecureFileMode(mode);
    if (options.requirePrivatePermissions && !securePermissions) {
      throw new Error(
        `Refusing to read ${label} with insecure permissions (${formatFileMode(mode)}). Restrict permissions with: chmod 600 ${safePath}`
      );
    }
    const text = await handle.readFile("utf8");
    return { path: safePath, text, mode, securePermissions };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isOwnedPrivateDirName(dirPath: string): boolean {
  const base = basename(dirPath);
  return base === ".google-ads-mcp" || base === ".delx-wellness" || base === "mcp-configs";
}

export function enforcePrivateDirPermissionsSync(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (platform() !== "win32" && isOwnedPrivateDirName(dirPath)) {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      // ignore if directory permissions cannot be tightened
    }
  }
}

export async function enforcePrivateDirPermissions(dirPath: string): Promise<void> {
  await fsPromises.mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (platform() !== "win32" && isOwnedPrivateDirName(dirPath)) {
    await fsPromises.chmod(dirPath, 0o700).catch(() => undefined);
  }
}

export function writeFileAtomicPrivateSync(rawPath: string, content: string, options: SafePathOptions = {}): string {
  const safePath = resolveSafeLocalPath(rawPath, options);
  const dir = dirname(safePath);
  enforcePrivateDirPermissionsSync(dir);
  // Re-verify safePath after directory creation to eliminate symlink swaps
  resolveSafeLocalPath(safePath, options);

  const tmpPath = `${safePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  const fd = openSync(
    tmpPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag(),
    0o600
  );
  try {
    writeFileSync(fd, content, "utf8");
  } catch (error) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
  closeSync(fd);
  try {
    if (platform() !== "win32") chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, safePath);
    if (platform() !== "win32") chmodSync(safePath, 0o600);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
  return safePath;
}

export async function writeFileAtomicPrivate(
  rawPath: string,
  content: string,
  options: SafePathOptions = {}
): Promise<string> {
  const safePath = resolveSafeLocalPath(rawPath, options);
  const dir = dirname(safePath);
  await enforcePrivateDirPermissions(dir);
  resolveSafeLocalPath(safePath, options);

  const tmpPath = `${safePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  const handle = await fsPromises.open(
    tmpPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag(),
    0o600
  );
  try {
    await handle.writeFile(content, "utf8");
    if (platform() !== "win32") {
      await handle.chmod(0o600).catch(() => undefined);
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fsPromises.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await fsPromises.rename(tmpPath, safePath);
    if (platform() !== "win32") {
      await fsPromises.chmod(safePath, 0o600).catch(() => undefined);
    }
  } catch (error) {
    await fsPromises.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  return safePath;
}

// ── Authenticated Encryption (AES-256-GCM) & OS Keychain Support ─────────────

let cachedMachineId: string | undefined;

function getMachineId(): string {
  if (cachedMachineId !== undefined) return cachedMachineId;
  const candidates = ["/etc/machine-id", "/var/lib/dbus/machine-id"];
  for (const candidate of candidates) {
    try {
      const value = readFileSync(candidate, "utf8").trim();
      if (value) {
        cachedMachineId = value;
        return cachedMachineId;
      }
    } catch {
      // ignore
    }
  }
  cachedMachineId = "";
  return cachedMachineId;
}

// Hostname and CPU architecture are not stable: macOS renames itself with the network,
// containers get a new name on every run, and an Intel and an Apple silicon Node can share
// one Mac. Only v1 envelopes, never released on npm, still use them.
function getMachineUserSeed(kdf: "machine-scrypt-v1" | "machine-scrypt-v2"): string {
  let username = "";
  let uid = "";
  let osHome = "";
  try {
    const info = userInfo();
    username = info.username ?? "";
    uid = String(info.uid ?? "");
    osHome = info.homedir ?? "";
  } catch {
    osHome = homedir();
  }
  return [
    kdf === "machine-scrypt-v1" ? "google-ads-mcp-machine-key-v1" : "google-ads-mcp-machine-key-v2",
    getMachineId(),
    ...(kdf === "machine-scrypt-v1" ? [hostname()] : []),
    platform(),
    ...(kdf === "machine-scrypt-v1" ? [arch()] : []),
    username,
    uid,
    osHome
  ].join("\0");
}

export const defaultKeychainProvider: KeychainProvider = {
  get(service: string, account: string): string | null {
    try {
      if (platform() === "darwin") {
        const out = execFileSync(
          "/usr/bin/security",
          ["find-generic-password", "-s", service, "-a", account, "-w"],
          { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }
        ).trim();
        return out || null;
      }
      if (platform() === "linux") {
        const out = execFileSync(
          "secret-tool",
          ["lookup", "service", service, "account", account],
          { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }
        ).trim();
        return out || null;
      }
      return null;
    } catch {
      return null;
    }
  },
  set(service: string, account: string, secret: string): void {
    if (platform() === "darwin") {
      execFileSync(
        "/usr/bin/security",
        ["add-generic-password", "-U", "-s", service, "-a", account, "-w", secret],
        { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }
      );
      return;
    }
    if (platform() === "linux") {
      execFileSync(
        "secret-tool",
        ["store", "--label=Google Ads MCP Encryption Key", "service", service, "account", account],
        { encoding: "utf8", input: secret, timeout: 5000, stdio: ["pipe", "pipe", "pipe"] }
      );
      return;
    }
    throw new Error(`OS keychain storage is not supported on platform '${platform()}'. Use GOOGLE_ADS_TOKEN_KEY or GOOGLE_ADS_TOKEN_STORAGE=memory.`);
  },
  delete(service: string, account: string): void {
    try {
      if (platform() === "darwin") {
        execFileSync(
          "/usr/bin/security",
          ["delete-generic-password", "-s", service, "-a", account],
          { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }
        );
      } else if (platform() === "linux") {
        execFileSync(
          "secret-tool",
          ["clear", "service", service, "account", account],
          { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }
        );
      }
    } catch {
      // best effort
    }
  }
};

function getOrCreateKeychainMasterKey(options: CryptoKeyOptions): Buffer {
  const provider = options.keychainProvider ?? defaultKeychainProvider;
  const account = options.keychainAccount ?? "default";
  const existing = provider.get(KEYCHAIN_SERVICE, account);
  if (existing) {
    const buf = Buffer.from(existing, "hex");
    if (buf.length === 32) return buf;
  }
  const fresh = randomBytes(32);
  provider.set(KEYCHAIN_SERVICE, account, fresh.toString("hex"));
  return fresh;
}

function getKeychainMasterKeyForDecrypt(options: CryptoKeyOptions): Buffer {
  const provider = options.keychainProvider ?? defaultKeychainProvider;
  const account = options.keychainAccount ?? "default";
  const existing = provider.get(KEYCHAIN_SERVICE, account);
  if (!existing) {
    throw new Error("OS keychain encryption key not found. Unlock your OS keychain or re-authorize with `google-ads-mcp-server auth`.");
  }
  const buf = Buffer.from(existing, "hex");
  if (buf.length !== 32) {
    throw new Error("OS keychain encryption key is malformed.");
  }
  return buf;
}

function deriveKeyForEncrypt(
  salt: Buffer,
  format: EncryptedEnvelopeV1["format"],
  options: CryptoKeyOptions
): { key: Buffer; kdf: EncryptedEnvelopeV1["kdf"] } {
  if (options.storageMode === "keychain") {
    const master = getOrCreateKeychainMasterKey(options);
    try {
      const key = Buffer.from(hkdfSync("sha256", master, salt, Buffer.from(format, "utf8"), 32));
      return { key, kdf: "keychain-v1" };
    } finally {
      master.fill(0);
    }
  }
  const envKey = options.envKey ?? process.env.GOOGLE_ADS_TOKEN_KEY?.trim();
  if (envKey) {
    const key = scryptSync(envKey, salt, 32, { N: 16384, r: 8, p: 1 });
    return { key, kdf: "env-key-v1" };
  }
  const key = scryptSync(getMachineUserSeed("machine-scrypt-v2"), salt, 32, { N: 16384, r: 8, p: 1 });
  return { key, kdf: "machine-scrypt-v2" };
}

function deriveKeyForDecrypt(
  envelope: EncryptedEnvelopeV1,
  salt: Buffer,
  options: CryptoKeyOptions
): Buffer {
  if (envelope.kdf === "keychain-v1") {
    const master = getKeychainMasterKeyForDecrypt(options);
    try {
      return Buffer.from(hkdfSync("sha256", master, salt, Buffer.from(envelope.format, "utf8"), 32));
    } finally {
      master.fill(0);
    }
  }
  if (envelope.kdf === "env-key-v1") {
    const envKey = options.envKey ?? process.env.GOOGLE_ADS_TOKEN_KEY?.trim();
    if (!envKey) {
      throw new Error("Encrypted credentials require GOOGLE_ADS_TOKEN_KEY to decrypt.");
    }
    return scryptSync(envKey, salt, 32, { N: 16384, r: 8, p: 1 });
  }
  if (envelope.kdf === "machine-scrypt-v1" || envelope.kdf === "machine-scrypt-v2") {
    return scryptSync(getMachineUserSeed(envelope.kdf), salt, 32, { N: 16384, r: 8, p: 1 });
  }
  throw new Error("Unsupported encryption KDF in credential envelope.");
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelopeV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.format === "google-ads-mcp-token-enc-v1" || record.format === "google-ads-mcp-secret-enc-v1") &&
    record.alg === "aes-256-gcm" &&
    typeof record.kdf === "string" &&
    typeof record.salt === "string" &&
    typeof record.iv === "string" &&
    typeof record.tag === "string" &&
    typeof record.ciphertext === "string"
  );
}

export function encryptSecretPayload(
  plaintext: string,
  format: EncryptedEnvelopeV1["format"],
  options: CryptoKeyOptions = {},
  metadata?: EncryptedEnvelopeV1["metadata"]
): EncryptedEnvelopeV1 {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const { key, kdf } = deriveKeyForEncrypt(salt, format, options);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${format}:aes-256-gcm:${kdf}`, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedEnvelopeV1 = {
      format,
      alg: "aes-256-gcm",
      kdf,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: encrypted.toString("base64")
    };
    if (metadata) envelope.metadata = metadata;
    return envelope;
  } finally {
    key.fill(0);
  }
}

export function decryptSecretPayload(
  envelope: EncryptedEnvelopeV1,
  options: CryptoKeyOptions = {}
): string {
  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  if (salt.length < 16 || iv.length !== 12 || tag.length !== 16) {
    throw new Error("Failed to decrypt stored credentials: corrupted envelope parameters.");
  }
  const key = deriveKeyForDecrypt(envelope, salt, options);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(`${envelope.format}:aes-256-gcm:${envelope.kdf}`, "utf8"));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  } catch (error) {
    if (error instanceof Error && /GOOGLE_ADS_TOKEN_KEY|keychain/i.test(error.message)) {
      throw error;
    }
    throw new Error(
      "Failed to decrypt stored credentials (integrity check failed or wrong encryption key). " +
      `Run \`google-ads-mcp-server ${envelope.format === "google-ads-mcp-secret-enc-v1" ? "setup" : "auth"}\` to create them again.`
    );
  } finally {
    key.fill(0);
  }
}

export function parseTokenStorageMode(value: string | undefined): TokenStorageMode {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "keychain") return "keychain";
  if (normalized === "memory" || normalized === "env") return "memory";
  return "encrypted-file";
}

// ── HTTP Transport DNS Rebinding (Host + Origin) Validation ──────────────────

export interface HttpOriginHostPolicy {
  bindHost: string;
  port: number;
  allowedOrigin?: string;
  allowedHosts?: readonly string[];
}

interface ParsedHostPort {
  host: string;
  port?: string;
}

function parseHttpHostAndPort(value: string): ParsedHostPort | null {
  const raw = value.trim().toLowerCase();
  if (!raw || raw === "*" || /\s/.test(raw) || CONTROL_CHAR_RE.test(raw) || raw.includes("/") || raw.includes("@")) {
    return null;
  }

  let parsedHost = raw;
  let parsedPort: string | undefined;
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]");
    if (closeIdx < 2) return null;
    parsedHost = raw.slice(0, closeIdx + 1);
    const rest = raw.slice(closeIdx + 1);
    if (rest) {
      if (!rest.startsWith(":")) return null;
      parsedPort = rest.slice(1);
    }
  } else {
    const firstColon = raw.indexOf(":");
    const lastColon = raw.lastIndexOf(":");
    if (firstColon !== lastColon) {
      // Bare IPv6 literal without brackets (e.g. from config like "::1" or "2001:db8::1").
      parsedHost = `[${raw}]`;
    } else if (lastColon > -1) {
      parsedHost = raw.slice(0, lastColon);
      parsedPort = raw.slice(lastColon + 1);
    }
  }

  if (!parsedHost || parsedHost.includes("*")) return null;
  if (parsedPort !== undefined && !/^\d{1,5}$/.test(parsedPort)) return null;
  return { host: parsedHost, port: parsedPort };
}

export function parseAllowedHttpHosts(value: string | undefined): string[] {
  if (!value) return [];
  const results: string[] = [];
  for (const part of value.split(",")) {
    const parsed = parseHttpHostAndPort(part);
    if (!parsed || isWildcardBindHost(parsed.host)) continue;
    results.push(parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host);
  }
  return results;
}

function matchesExplicitAllowedHost(
  incoming: ParsedHostPort,
  policy: HttpOriginHostPolicy
): boolean {
  const candidates: ParsedHostPort[] = [];

  for (const entry of policy.allowedHosts ?? []) {
    const parsed = parseHttpHostAndPort(entry);
    if (parsed && !isWildcardBindHost(parsed.host)) {
      candidates.push(parsed);
    }
  }

  if (policy.allowedOrigin) {
    const explicit = policy.allowedOrigin.trim();
    if (explicit && explicit !== "*") {
      try {
        const originUrl = new URL(explicit);
        const parsedOriginHost = parseHttpHostAndPort(originUrl.host);
        if (parsedOriginHost && !isWildcardBindHost(parsedOriginHost.host)) {
          candidates.push(parsedOriginHost);
        }
      } catch {
        // Ignore malformed allowedOrigin here; isAllowedHttpOriginHeader fails closed.
      }
    }
  }

  const expectedBindPort = String(policy.port);
  return candidates.some((allowed) => {
    if (incoming.host !== allowed.host) return false;
    if (allowed.port !== undefined) {
      return incoming.port === allowed.port;
    }
    return incoming.port === undefined || incoming.port === expectedBindPort;
  });
}

export function isAllowedHttpHostHeader(hostHeader: string | undefined, policy: HttpOriginHostPolicy): boolean {
  if (!hostHeader) return false;
  const incoming = parseHttpHostAndPort(hostHeader);
  if (!incoming || isWildcardBindHost(incoming.host)) return false;

  if (matchesExplicitAllowedHost(incoming, policy)) {
    return true;
  }

  // DNS rebinding can't forge a loopback name, so its port doesn't matter here. It differs
  // from ours whenever a port is mapped or forwarded (docker -p 8080:3000, ssh -L).
  // Browsers are still held to an exact Origin below.
  if (isLoopbackHost(policy.bindHost) || isWildcardBindHost(policy.bindHost)) {
    return isLoopbackHost(incoming.host);
  }

  if (incoming.port !== undefined && incoming.port !== String(policy.port)) {
    return false;
  }

  const normalizedBind = parseHttpHostAndPort(policy.bindHost)?.host;
  if (!normalizedBind || isWildcardBindHost(normalizedBind)) {
    return false;
  }
  return incoming.host === normalizedBind;
}

export function isAllowedHttpOriginHeader(originHeader: string | undefined, policy: HttpOriginHostPolicy): boolean {
  if (originHeader === undefined) return true; // Non-browser MCP clients omit Origin
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed === "null" || trimmed === "*") return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const normalizedOrigin = parsed.origin.toLowerCase();

  if (policy.allowedOrigin) {
    const explicit = policy.allowedOrigin.trim();
    if (explicit === "*") return false;
    try {
      return normalizedOrigin === new URL(explicit).origin.toLowerCase();
    } catch {
      return false;
    }
  }

  if (isLoopbackHost(policy.bindHost) || isWildcardBindHost(policy.bindHost)) {
    const allowed = new Set([
      `http://127.0.0.1:${policy.port}`,
      `http://localhost:${policy.port}`,
      `http://[::1]:${policy.port}`
    ]);
    return allowed.has(normalizedOrigin);
  }

  return normalizedOrigin === `http://${policy.bindHost.toLowerCase()}:${policy.port}`;
}
