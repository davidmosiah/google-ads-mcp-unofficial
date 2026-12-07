import { homedir } from "node:os";
import { join } from "node:path";
import {
  decryptSecretPayload,
  encryptSecretPayload,
  formatFileMode,
  isEncryptedEnvelope,
  readFileStrictSync,
  writeFileAtomicPrivateSync
} from "./security.js";

export const LOCAL_CONFIG_KEYS = [
  "GOOGLE_ADS_DEVELOPER_TOKEN",
  "GOOGLE_ADS_CLIENT_ID",
  "GOOGLE_ADS_CLIENT_SECRET",
  "GOOGLE_ADS_REDIRECT_URI",
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
  "GOOGLE_ADS_TOKEN_PATH",
  "GOOGLE_ADS_TOKEN_STORAGE",
  "GOOGLE_ADS_SCOPES",
  "GOOGLE_ADS_PRIVACY_MODE",
  "GOOGLE_ADS_ALLOW_MUTATIONS",
  "GOOGLE_ADS_CACHE",
  "GOOGLE_ADS_CACHE_PATH",
  "GOOGLE_ADS_CACHE_TTL_SECONDS"
] as const;

const SECRET_CONFIG_KEYS = new Set<LocalConfigKey>([
  "GOOGLE_ADS_DEVELOPER_TOKEN",
  "GOOGLE_ADS_CLIENT_SECRET"
]);

export type LocalConfigKey = typeof LOCAL_CONFIG_KEYS[number];
export type LocalGoogleAdsConfig = Partial<Record<LocalConfigKey, string>>;

export interface LocalConfigReadResult {
  path: string;
  exists: boolean;
  values: LocalGoogleAdsConfig;
  permissions?: string;
  secure_permissions?: boolean;
  encrypted_secrets?: boolean;
  error?: string;
}

export interface EffectiveConfigSources {
  values: LocalGoogleAdsConfig;
  local: LocalConfigReadResult;
  source: "env" | "local_config" | "mixed" | "missing";
}

export function getLocalConfigPath(homeDir = homedir()): string {
  return join(homeDir, ".google-ads-mcp", "config.json");
}

export function readLocalConfig(homeDir = homedir()): LocalConfigReadResult {
  const path = getLocalConfigPath(homeDir);
  try {
    const file = readFileStrictSync(path, {
      homeDir,
      label: "local config file",
      requirePrivatePermissions: false
    });
    if (!file) return { path, exists: false, values: {} };
    const permissions = formatFileMode(file.mode);
    let raw: unknown;
    try {
      raw = JSON.parse(file.text);
    } catch {
      return {
        path: file.path,
        exists: true,
        values: {},
        permissions,
        secure_permissions: file.securePermissions,
        error: "Local config file is not valid JSON."
      };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        path: file.path,
        exists: true,
        values: {},
        permissions,
        secure_permissions: file.securePermissions,
        error: "Local config file must be a JSON object."
      };
    }
    const record = raw as Record<string, unknown>;
    const values: LocalGoogleAdsConfig = {};
    let sawSecret = false;
    let allSecretsEncrypted = true;

    for (const key of LOCAL_CONFIG_KEYS) {
      const entry = record[key];
      if (SECRET_CONFIG_KEYS.has(key) && isEncryptedEnvelope(entry)) {
        sawSecret = true;
        const decrypted = decryptSecretPayload(entry).trim();
        if (decrypted) values[key] = decrypted;
      } else if (typeof entry === "string" && entry.trim()) {
        if (SECRET_CONFIG_KEYS.has(key)) {
          sawSecret = true;
          allSecretsEncrypted = false;
        }
        values[key] = entry.trim();
      }
    }

    return {
      path: file.path,
      exists: true,
      values,
      permissions,
      secure_permissions: file.securePermissions,
      encrypted_secrets: sawSecret ? allSecretsEncrypted : undefined
    };
  } catch (error) {
    return { path, exists: false, values: {}, error: (error as Error).message };
  }
}

export function writeLocalConfig(values: LocalGoogleAdsConfig, homeDir = homedir()): string {
  const path = getLocalConfigPath(homeDir);
  const serialized: Record<string, unknown> = {};
  for (const key of LOCAL_CONFIG_KEYS) {
    const val = values[key];
    if (typeof val !== "string" || !val.trim()) continue;
    const trimmed = val.trim();
    if (SECRET_CONFIG_KEYS.has(key)) {
      serialized[key] = encryptSecretPayload(trimmed, "google-ads-mcp-secret-enc-v1");
    } else {
      serialized[key] = trimmed;
    }
  }
  return writeFileAtomicPrivateSync(
    path,
    `${JSON.stringify(serialized, null, 2)}\n`,
    { homeDir, label: "local config file" }
  );
}

export function loadConfigSources(env: Record<string, string | undefined> = process.env, homeDir = homedir()): EffectiveConfigSources {
  const local = readLocalConfig(homeDir);
  const values: LocalGoogleAdsConfig = {};
  let envUsed = false;
  let localUsed = false;

  for (const key of LOCAL_CONFIG_KEYS) {
    const envValue = env[key]?.trim();
    if (envValue) {
      values[key] = envValue;
      envUsed = true;
    } else if (local.values[key]) {
      values[key] = local.values[key];
      localUsed = true;
    }
  }

  return {
    values,
    local,
    source: envUsed && localUsed ? "mixed" : envUsed ? "env" : localUsed ? "local_config" : "missing"
  };
}
