import { homedir } from "node:os";
import { join } from "node:path";
import { PINNED_NPM_PACKAGE } from "../constants.js";
import type { PrivacyMode } from "../types.js";
import { HERMES_DIRECT_TOOLS, type AgentClientName } from "./agent-manifest.js";
import { DEFAULT_CACHE_TTL_SECONDS, disabledCacheStatus, GoogleAdsCache } from "./cache.js";
import { loadConfigSources } from "./local-config.js";
import {
  isLoopbackHost,
  parseTokenStorageMode,
  readFileStrict,
  resolveSafeLocalPath,
  validateRedirectUri,
  type TokenStorageMode
} from "./security.js";
import { TokenStore } from "./token-store.js";

type Env = Record<string, string | undefined>;

export interface ConnectionStatusOptions {
  env?: Env;
  homeDir?: string;
  nowMs?: number;
  client?: AgentClientName;
}

export interface ConnectionStatus extends Record<string, unknown> {
  ok: boolean;
  ready_for_google_ads_api: boolean;
  client?: AgentClientName;
  node: { version: string; supported: boolean };
  privacy_mode: PrivacyMode;
  mutations_allowed: boolean;
  required_env: Record<string, boolean>;
  missing_env: string[];
  login_customer_id?: string;
  redirect_uri?: string;
  redirect_uri_valid: boolean;
  redirect_uri_error?: string;
  automatic_auth_supported: boolean;
  config: {
    source: "env" | "local_config" | "mixed" | "missing";
    path: string;
    exists: boolean;
    secure_permissions?: boolean;
    encrypted_secrets?: boolean;
    error?: string;
  };
  token: {
    path: string;
    exists: boolean;
    readable: boolean;
    storage_mode: TokenStorageMode;
    encrypted?: boolean;
    kdf?: string;
    permissions?: string;
    secure_permissions?: boolean;
    expires_at?: number;
    expired?: boolean;
    has_refresh_token?: boolean;
    error?: string;
  };
  cache: {
    enabled: boolean;
    path: string;
    entries_count: number;
    oldest_age_ms?: number;
    newest_age_ms?: number;
    default_ttl_seconds: number;
    error?: string;
  };
  retry: { enabled: boolean; max_attempts: number; env_disable_flag: string };
  client_checks?: { hermes?: HermesClientCheck };
  next_steps: string[];
}

export interface HermesClientCheck {
  config_path: string;
  config_exists: boolean;
  google_ads_server_configured: boolean;
  package_pinned: boolean;
  mcp_reload_confirmation_disabled?: boolean;
  skill_path: string;
  skill_installed: boolean;
  direct_tool_prefix: string;
  expected_direct_tools: string[];
  recommendations: string[];
  error?: string;
}

const REQUIRED_ENV = ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET"];

export async function buildConnectionStatus(options: ConnectionStatusOptions = {}): Promise<ConnectionStatus> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const sources = loadConfigSources(env, homeDir);
  const value = (name: keyof typeof sources.values) => sources.values[name];
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const tokenStorageMode = parseTokenStorageMode(value("GOOGLE_ADS_TOKEN_STORAGE"));
  const tokenPath = value("GOOGLE_ADS_TOKEN_PATH") ?? join(homeDir, ".google-ads-mcp", "tokens.json");
  const cachePath = value("GOOGLE_ADS_CACHE_PATH") ?? join(homeDir, ".google-ads-mcp", "cache.sqlite");
  const redirectUri = value("GOOGLE_ADS_REDIRECT_URI") ?? "http://127.0.0.1:3000/callback";

  let redirectUriValid = true;
  let redirectUriError: string | undefined;
  try {
    validateRedirectUri(redirectUri);
  } catch (error) {
    redirectUriValid = false;
    redirectUriError = (error as Error).message;
  }

  const requiredEnv = Object.fromEntries(REQUIRED_ENV.map((name) => [name, Boolean(value(name as keyof typeof sources.values))]));
  const missingEnv = REQUIRED_ENV.filter((name) => !requiredEnv[name]);
  const tokenStore = new TokenStore(tokenPath, {
    storageMode: tokenStorageMode,
    envKey: env.GOOGLE_ADS_TOKEN_KEY?.trim(),
    homeDir,
    env
  });
  const token = await tokenStore.inspect(nowSeconds);
  const nodeSupported = Number(process.versions.node.split(".")[0] ?? 0) >= 20;
  const automaticAuthSupported = Boolean(redirectUriValid && redirectUri && isLocalHttpRedirect(redirectUri));
  const tokenUsable = token.exists && token.readable && token.secure_permissions !== false && (token.expired !== true || token.has_refresh_token === true);
  const ready = missingEnv.length === 0 && redirectUriValid && tokenUsable;
  const ok = ready && nodeSupported;
  const clientChecks = options.client === "hermes" ? { hermes: await inspectHermesClient(homeDir) } : undefined;

  return {
    ok,
    ready_for_google_ads_api: ready,
    client: options.client,
    node: { version: process.versions.node, supported: nodeSupported },
    privacy_mode: parsePrivacyMode(value("GOOGLE_ADS_PRIVACY_MODE")),
    mutations_allowed: parseBool(value("GOOGLE_ADS_ALLOW_MUTATIONS")),
    required_env: requiredEnv,
    missing_env: missingEnv,
    login_customer_id: value("GOOGLE_ADS_LOGIN_CUSTOMER_ID"),
    redirect_uri: redirectUri,
    redirect_uri_valid: redirectUriValid,
    redirect_uri_error: redirectUriError,
    automatic_auth_supported: automaticAuthSupported,
    config: {
      source: sources.source,
      path: sources.local.path,
      exists: sources.local.exists,
      secure_permissions: sources.local.secure_permissions,
      encrypted_secrets: sources.local.encrypted_secrets,
      error: sources.local.error
    },
    token,
    cache: inspectCache(parseBool(value("GOOGLE_ADS_CACHE")), cachePath, parseTtlSeconds(value("GOOGLE_ADS_CACHE_TTL_SECONDS")), homeDir),
    retry: {
      enabled: env.GOOGLE_ADS_NO_RETRY !== "true",
      max_attempts: 3,
      env_disable_flag: "GOOGLE_ADS_NO_RETRY"
    },
    client_checks: clientChecks,
    next_steps: buildNextSteps({ missingEnv, token, nodeSupported, automaticAuthSupported, redirectUri, redirectUriError })
  };
}

function parsePrivacyMode(value: string | undefined): PrivacyMode {
  if (value === "summary" || value === "structured" || value === "raw") return value;
  return "structured";
}

function parseBool(value: string | undefined): boolean {
  return Boolean(value && ["1", "true", "yes", "on", "sqlite"].includes(value.toLowerCase()));
}

function parseTtlSeconds(value: string | undefined): number {
  if (!value) return DEFAULT_CACHE_TTL_SECONDS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_CACHE_TTL_SECONDS;
  return Math.floor(n);
}

function inspectCache(
  enabled: boolean,
  path: string,
  ttlSeconds: number,
  homeDir: string
): ConnectionStatus["cache"] {
  if (!enabled) {
    const disabled = disabledCacheStatus(path, ttlSeconds);
    return {
      enabled: false,
      path: disabled.cache_path,
      entries_count: disabled.entries_count,
      default_ttl_seconds: disabled.default_ttl_seconds
    };
  }
  let cache: GoogleAdsCache | undefined;
  try {
    const safePath = resolveSafeLocalPath(path, { homeDir, label: "GOOGLE_ADS_CACHE_PATH", allowTmpDir: true });
    cache = new GoogleAdsCache(safePath, ttlSeconds);
    const status = cache.status();
    return {
      enabled: true,
      path: status.cache_path,
      entries_count: status.entries_count,
      oldest_age_ms: status.oldest_age_ms,
      newest_age_ms: status.newest_age_ms,
      default_ttl_seconds: status.default_ttl_seconds
    };
  } catch (error) {
    return { enabled: true, path, entries_count: 0, default_ttl_seconds: ttlSeconds, error: (error as Error).message };
  } finally {
    cache?.close();
  }
}

function isLocalHttpRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && isLoopbackHost(url.hostname) && Boolean(url.port);
  } catch {
    return false;
  }
}

async function inspectHermesClient(homeDir: string): Promise<HermesClientCheck> {
  const configPath = join(homeDir, ".hermes", "config.yaml");
  const skillPath = join(homeDir, ".hermes", "skills", "google-ads-mcp", "SKILL.md");
  const base: Omit<HermesClientCheck, "recommendations"> = {
    config_path: configPath,
    config_exists: false,
    google_ads_server_configured: false,
    package_pinned: false,
    skill_path: skillPath,
    skill_installed: false,
    direct_tool_prefix: "mcp_google_ads_",
    expected_direct_tools: HERMES_DIRECT_TOOLS
  };

  try {
    const [configFile, skillFile] = await Promise.all([
      readFileStrict(configPath, { homeDir, label: "Hermes config" }),
      readFileStrict(skillPath, { homeDir, label: "Hermes skill" })
    ]);
    const configText = configFile?.text ?? "";
    const check = {
      ...base,
      config_exists: Boolean(configFile),
      google_ads_server_configured: /google-ads-mcp-unofficial|google-ads-mcp-server|google-ads-mcp/.test(configText) && /^\s*google[-_]ads\s*:/m.test(configText),
      package_pinned: /google-ads-mcp-unofficial@\d+\.\d+\.\d+/.test(configText),
      mcp_reload_confirmation_disabled: configFile ? /mcp_reload_confirm\s*:\s*false/.test(configText) : undefined,
      skill_installed: Boolean(skillFile)
    };
    return { ...check, recommendations: buildHermesRecommendations(check) };
  } catch (error) {
    const check = { ...base, error: (error as Error).message };
    return { ...check, recommendations: buildHermesRecommendations(check) };
  }
}

function buildHermesRecommendations(check: Omit<HermesClientCheck, "recommendations">): string[] {
  const recommendations: string[] = [];
  if (!check.config_exists) {
    recommendations.push("Run `google-ads-mcp-server setup --client hermes --no-auth` to create a Hermes MCP config and local skill.");
  } else if (!check.google_ads_server_configured) {
    recommendations.push("Add a `google-ads` MCP server block to `~/.hermes/config.yaml`.");
  }
  if (check.config_exists && check.google_ads_server_configured && !check.package_pinned) {
    recommendations.push(`Pin the Hermes MCP command to \`${PINNED_NPM_PACKAGE}\` to avoid stale npx cache surprises.`);
  }
  if (!check.skill_installed) {
    recommendations.push("Install the Hermes skill at `~/.hermes/skills/google-ads-mcp/SKILL.md` so agents prefer direct MCP tools over terminal workarounds.");
  }
  if (check.config_exists && check.mcp_reload_confirmation_disabled !== true) {
    recommendations.push("Optional for lower friction: set `approvals.mcp_reload_confirm: false` if your Hermes policy allows MCP reload without confirmation.");
  }
  recommendations.push("After Hermes config changes, use `/reload-mcp` or `hermes mcp test google-ads`; do not run `hermes gateway restart` for normal data access.");
  return recommendations;
}

function buildNextSteps(input: {
  missingEnv: string[];
  token: ConnectionStatus["token"];
  nodeSupported: boolean;
  automaticAuthSupported: boolean;
  redirectUri?: string;
  redirectUriError?: string;
}): string[] {
  const steps: string[] = [];
  if (!input.nodeSupported) steps.push("Install Node.js 20 or newer.");
  for (const name of input.missingEnv) {
    if (name === "GOOGLE_ADS_DEVELOPER_TOKEN") {
      steps.push("Request a Google Ads developer token at https://developers.google.com/google-ads/api/docs/first-call/dev-token (requires an MCC account). Then set GOOGLE_ADS_DEVELOPER_TOKEN.");
    } else if (name === "GOOGLE_ADS_CLIENT_ID" || name === "GOOGLE_ADS_CLIENT_SECRET") {
      steps.push(`Create an OAuth2 desktop client in Google Cloud Console and set ${name}.`);
    } else {
      steps.push(`Set ${name}.`);
    }
  }
  if (input.redirectUriError) {
    steps.push(`Fix GOOGLE_ADS_REDIRECT_URI: ${input.redirectUriError}`);
  } else if (input.redirectUri && !input.automaticAuthSupported) {
    steps.push("For one-command auth, set GOOGLE_ADS_REDIRECT_URI to a local callback such as http://127.0.0.1:3000/callback.");
  }
  if (input.token.error) {
    steps.push(`Fix token configuration: ${input.token.error}`);
  } else if (!input.token.exists) {
    steps.push(
      input.token.storage_mode === "memory"
        ? "Provide GOOGLE_ADS_REFRESH_TOKEN (or run google_ads_exchange_code) for memory-only token storage."
        : "Run `google-ads-mcp-server auth` to authorize Google Ads and save encrypted local tokens."
    );
  } else if (!input.token.readable) {
    steps.push(`Fix token file readability at ${input.token.path}.`);
  } else if (input.token.secure_permissions === false) {
    steps.push(`Restrict token file permissions with: chmod 600 ${input.token.path}`);
  } else if (input.token.encrypted === false) {
    steps.push("Legacy plaintext token file detected; it will be automatically encrypted at rest on the next authenticated call (or re-run `google-ads-mcp-server auth`).");
  } else if (input.token.expired && !input.token.has_refresh_token) {
    steps.push("Re-authorize with `google-ads-mcp-server auth`; the current token is expired and has no refresh token.");
  }
  if (steps.length === 0) steps.push("Ready. Add this MCP server to your agent and start with google_ads_list_accounts.");
  return steps;
}
