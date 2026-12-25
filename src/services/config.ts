import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SCOPES } from "../constants.js";
import { DEFAULT_CACHE_TTL_SECONDS } from "./cache.js";
import type { GoogleAdsConfig, PrivacyMode } from "../types.js";
import { loadConfigSources } from "./local-config.js";
import {
  ALLOWED_OAUTH_SCOPES,
  noticeOnce,
  parseTokenStorageMode,
  resolveSafeLocalPath,
  validateOAuthScopes,
  validateRedirectUri
} from "./security.js";

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

export function getConfig(): GoogleAdsConfig {
  const homeDir = homedir();
  const sources = loadConfigSources(process.env, homeDir);
  const value = (name: keyof typeof sources.values) => env(name) ?? sources.values[name];
  const developerToken = value("GOOGLE_ADS_DEVELOPER_TOKEN");
  const clientId = value("GOOGLE_ADS_CLIENT_ID");
  const clientSecret = value("GOOGLE_ADS_CLIENT_SECRET");
  const rawRedirectUri = value("GOOGLE_ADS_REDIRECT_URI") ?? "http://127.0.0.1:3000/callback";
  const rawLoginCustomerId = value("GOOGLE_ADS_LOGIN_CUSTOMER_ID");
  const loginCustomerId = sanitizeCustomerId(rawLoginCustomerId);
  if (rawLoginCustomerId && !loginCustomerId) {
    noticeOnce("GOOGLE_ADS_LOGIN_CUSTOMER_ID is not a customer id such as 123-456-7890, so it is not being sent.");
  }
  const tokenStorageMode = parseTokenStorageMode(value("GOOGLE_ADS_TOKEN_STORAGE"));
  const tokenEncryptionKey = env("GOOGLE_ADS_TOKEN_KEY");
  const rawTokenPath = value("GOOGLE_ADS_TOKEN_PATH") ?? join(homeDir, ".google-ads-mcp", "tokens.json");
  const rawCachePath = value("GOOGLE_ADS_CACHE_PATH") ?? join(homeDir, ".google-ads-mcp", "cache.sqlite");
  const scopes = configuredScopes(value("GOOGLE_ADS_SCOPES"));
  const privacyMode = parsePrivacyMode(value("GOOGLE_ADS_PRIVACY_MODE"));
  const allowMutations = parseBool(value("GOOGLE_ADS_ALLOW_MUTATIONS"), false);
  const cacheRequested = parseBool(value("GOOGLE_ADS_CACHE"), false);
  const cacheTtlSeconds = parseTtlSeconds(value("GOOGLE_ADS_CACHE_TTL_SECONDS"));

  const missing = [
    ["GOOGLE_ADS_DEVELOPER_TOKEN", developerToken],
    ["GOOGLE_ADS_CLIENT_ID", clientId],
    ["GOOGLE_ADS_CLIENT_SECRET", clientSecret]
  ].filter(([, v]) => !v).map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(
      `Missing required Google Ads environment variables: ${missing.join(", ")}. ` +
      "Create a Google Cloud OAuth2 client and request a Google Ads developer token, then run `google-ads-mcp-server setup`."
    );
  }

  const redirectUri = validateRedirectUri(rawRedirectUri);
  const tokenPath = tokenStorageMode === "memory"
    ? rawTokenPath
    : resolveSafeLocalPath(rawTokenPath, { homeDir, label: "GOOGLE_ADS_TOKEN_PATH" });
  const safeCachePath = cacheRequested ? usableCachePath(rawCachePath, homeDir) : undefined;
  const cacheEnabled = safeCachePath !== undefined;
  const cachePath = safeCachePath ?? rawCachePath;

  return {
    developerToken: developerToken!,
    clientId: clientId!,
    clientSecret: clientSecret!,
    redirectUri,
    loginCustomerId,
    scopes,
    tokenPath,
    tokenStorageMode,
    tokenEncryptionKey,
    privacyMode,
    allowMutations,
    cacheEnabled,
    cachePath,
    cacheTtlSeconds
  };
}

function parseTtlSeconds(value: string | undefined): number {
  if (!value) return DEFAULT_CACHE_TTL_SECONDS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_CACHE_TTL_SECONDS;
  return Math.floor(n);
}

function parsePrivacyMode(value: string | undefined): PrivacyMode {
  if (value === "summary" || value === "structured" || value === "raw") return value;
  return "structured";
}

/**
 * This connector only ever asks for the Google Ads scope. Others in an old setting
 * (openid, email, the retired AdWords alias) are dropped instead of stopping the server.
 */
function configuredScopes(value: string | undefined): string[] {
  const requested = value?.split(/[\s,]+/).filter(Boolean) ?? [];
  const allowed = requested.filter((scope) => ALLOWED_OAUTH_SCOPES.has(scope));
  if (allowed.length < requested.length) {
    noticeOnce("GOOGLE_ADS_SCOPES has scopes this connector does not use. Only the Google Ads scope is requested.");
  }
  return validateOAuthScopes(allowed.length > 0 ? allowed : DEFAULT_SCOPES);
}

/** The cache is optional: a path that is no longer accepted turns it off, it does not stop the server. */
function usableCachePath(rawPath: string, homeDir: string): string | undefined {
  try {
    return resolveSafeLocalPath(rawPath, { homeDir, label: "GOOGLE_ADS_CACHE_PATH", allowTmpDir: true });
  } catch (error) {
    noticeOnce(`Running without the cache. ${(error as Error).message}`);
    return undefined;
  }
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  return ["1", "true", "yes", "on", "sqlite"].includes(value.toLowerCase());
}

/**
 * Returns the digits of a customer id, or undefined for anything else. Accepts the forms 0.1.7
 * took: "1234567890", "123-456-7890", the API's "customers/1234567890", and a value that kept
 * its quotes in an env file.
 */
export function sanitizeCustomerId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/^(["'])(.*)\1$/, "$2").trim().replace(/^customers\//, "");
  if (!/^[\d\s-]{7,20}$/.test(trimmed)) return undefined;
  const digits = trimmed.replace(/[^\d]/g, "");
  return /^\d{7,15}$/.test(digits) ? digits : undefined;
}
