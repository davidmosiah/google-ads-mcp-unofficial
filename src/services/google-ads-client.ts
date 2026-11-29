import { URLSearchParams, URL } from "node:url";
import {
  GOOGLE_ADS_API_BASE_URL,
  GOOGLE_OAUTH_AUTH_URL,
  GOOGLE_OAUTH_TOKEN_URL,
  SERVER_NAME,
  SERVER_VERSION
} from "../constants.js";
import type { GaqlSearchResponse, GoogleAdsConfig, GoogleAdsTokenSet } from "../types.js";
import { disabledCacheStatus, GoogleAdsCache, type CacheClearResult, type CacheLookupInput, type CacheStatus } from "./cache.js";
import { fetchWithRetry as fetchWithRetryMiddleware } from "./http-retry.js";
import { redactErrorMessage } from "./redaction.js";
import {
  assertSafeOutboundUrl,
  validateCustomerId,
  validateOAuthScopes,
  validateRedirectUri,
  validateServicePath
} from "./security.js";
import { TokenStore } from "./token-store.js";

const USER_AGENT = `${SERVER_NAME}/${SERVER_VERSION}`;
const GOOGLE_OAUTH_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export interface GaqlSearchOptions {
  customerId: string;
  query: string;
  pageSize?: number;
  pageToken?: string;
}

export interface MutateOperation {
  /**
   * The resource path for the operation, e.g. `keywordPlanService:mutateKeywordPlans`,
   * `campaignService:mutateCampaigns`, `adGroupCriterionService:mutateAdGroupCriteria`.
   * Wrapped by this client into `customers/{cid}/{path}`.
   */
  servicePath: string;
  /** The JSON body sent to the service, must match the Google Ads REST contract. */
  body: Record<string, unknown>;
  customerId: string;
}

/**
 * Minimal Google Ads REST client.
 *
 * Implements OAuth2 refresh-token flow, GAQL search, and generic mutate calls.
 * Does NOT depend on the heavyweight `google-ads-api` npm package — speaks
 * the REST API directly per https://developers.google.com/google-ads/api/rest/overview.
 */
export class GoogleAdsClient {
  private readonly tokenStore: TokenStore;
  private cache?: GoogleAdsCache;

  constructor(private readonly config: GoogleAdsConfig) {
    this.tokenStore = new TokenStore(config.tokenPath, {
      storageMode: config.tokenStorageMode,
      envKey: config.tokenEncryptionKey
    });
  }

  authUrl(state?: string, scopes?: string[]): string {
    const redirectUri = validateRedirectUri(this.config.redirectUri);
    const validatedScopes = validateOAuthScopes(scopes?.length ? scopes : this.config.scopes);
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      // refresh tokens require offline access and prompt=consent on the first
      // authorization so Google returns a refresh_token (it omits it on
      // subsequent grants for the same user/client otherwise).
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      scope: validatedScopes.join(" ")
    });
    if (state) params.set("state", state);
    return `${GOOGLE_OAUTH_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(input: string): Promise<{ ok: true; token_path: string; scope?: string; expires_at?: number; has_refresh_token: boolean }> {
    const code = this.extractCode(input);
    const redirectUri = validateRedirectUri(this.config.redirectUri);
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret
    });

    const tokens = await this.requestTokens(body);
    if (!tokens.refresh_token) {
      // Surface the gotcha: Google withholds refresh_token when re-granting an existing scope.
      throw new Error(
        "Google did not return a refresh_token. Revoke the prior grant at https://myaccount.google.com/permissions and re-run `google-ads-mcp-server auth` with prompt=consent (default)."
      );
    }
    await this.tokenStore.withLock(async () => this.tokenStore.write(tokens));
    return {
      ok: true,
      token_path: this.tokenStore.storageMode === "memory" ? "memory" : this.config.tokenPath,
      scope: tokens.scope,
      expires_at: tokens.expires_at,
      has_refresh_token: Boolean(tokens.refresh_token)
    };
  }

  /**
   * List accessible customer resource names via `customers:listAccessibleCustomers`.
   */
  async listAccessibleCustomers(): Promise<{ resourceNames?: string[] }> {
    const url = `${GOOGLE_ADS_API_BASE_URL}/customers:listAccessibleCustomers`;
    return this.getJson(url) as Promise<{ resourceNames?: string[] }>;
  }

  /**
   * Execute a GAQL query against `customers/{customerId}/googleAds:search`.
   * Auto-pages when callers iterate `nextPageToken`.
   *
   * `privacyMode` is recorded in the cache key (not sent to Google). Callers that
   * apply privacy AFTER the response don't need to pass it — only pass it if the
   * agent layer wants to keep responses for different privacy modes cached
   * separately.
   */
  async search(options: GaqlSearchOptions, privacyMode?: string): Promise<GaqlSearchResponse> {
    const cid = validateCustomerId(options.customerId);
    const url = `${GOOGLE_ADS_API_BASE_URL}/customers/${cid}/googleAds:search`;
    const body: Record<string, unknown> = { query: options.query };
    if (options.pageSize) body.pageSize = options.pageSize;
    if (options.pageToken) body.pageToken = options.pageToken;
    const cacheInput: CacheLookupInput | undefined = options.pageToken
      ? undefined // never cache paginated continuations — the page token already implies state
      : { customerId: cid, query: options.query, privacyMode };
    return this.postJson(url, body, cacheInput) as Promise<GaqlSearchResponse>;
  }

  /**
   * Convenience helper — exhaustively page a GAQL query and concatenate
   * `results` arrays. Caller should set sensible LIMIT in the query when the
   * dataset could be large.
   */
  async searchAll(options: GaqlSearchOptions): Promise<{ results: Array<Record<string, unknown>>; pages: number }> {
    let pageToken: string | undefined = options.pageToken;
    const aggregated: Array<Record<string, unknown>> = [];
    let pages = 0;
    do {
      const response = await this.search({ ...options, pageToken });
      pages += 1;
      if (response.results?.length) aggregated.push(...response.results);
      pageToken = response.nextPageToken;
      if (pages >= 50) break; // hard safety cap to avoid runaway agents
    } while (pageToken);
    return { results: aggregated, pages };
  }

  /**
   * Generic mutate operation — wraps any `customers/{cid}/{servicePath}` POST
   * with the same auth/retry plumbing.
   */
  async mutate(op: MutateOperation): Promise<unknown> {
    const cid = validateCustomerId(op.customerId);
    const servicePath = validateServicePath(op.servicePath);
    const url = `${GOOGLE_ADS_API_BASE_URL}/customers/${cid}/${servicePath}`;
    return this.postJson(url, op.body);
  }

  cacheStatus(): CacheStatus {
    if (!this.config.cacheEnabled) return disabledCacheStatus(this.config.cachePath, this.config.cacheTtlSeconds);
    return this.getCache().status();
  }

  clearCache(): CacheClearResult & { cache_enabled: boolean; cache_path: string } {
    if (!this.config.cacheEnabled) {
      return { cleared_entries: 0, cache_enabled: false, cache_path: this.config.cachePath };
    }
    const result = this.getCache().clear();
    return { ...result, cache_enabled: true, cache_path: this.config.cachePath };
  }

  async revokeAccess(): Promise<{ ok: true; token_path: string; local_tokens_cleared: boolean }> {
    const current = await this.tokenStore.read();
    // Prefer revoking refresh_token so the full OAuth grant is invalidated even if access_token expired.
    const token = current?.refresh_token ?? current?.access_token;
    if (token) {
      // RFC 7009: transmit the token in the POST body, never in the URL query string.
      const body = new URLSearchParams({ token }).toString();
      try {
        await this.safeFetch(GOOGLE_OAUTH_REVOKE_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": USER_AGENT
          },
          body
        });
      } catch {
        // swallow — local clear is the source of truth
      }
    }
    await this.tokenStore.withLock(async () => this.tokenStore.clear());
    return {
      ok: true,
      token_path: this.tokenStore.storageMode === "memory" ? "memory" : this.config.tokenPath,
      local_tokens_cleared: true
    };
  }

  private async getJson(url: string): Promise<unknown> {
    const token = await this.getValidToken();
    const response = await this.fetchWithRetry(url, this.buildInit("GET", token.access_token));
    if (response.status === 401) {
      const refreshed = await this.refreshToken(true);
      const retry = await this.fetchWithRetry(url, this.buildInit("GET", refreshed.access_token));
      return this.parseResponse(retry);
    }
    return this.parseResponse(response);
  }

  private async postJson(url: string, body: Record<string, unknown>, cacheInput?: CacheLookupInput): Promise<unknown> {
    const bodyText = JSON.stringify(body);

    // Try the cache first for GAQL search reads. Mutations are never cached:
    // they don't carry a cacheInput, so this short-circuit is skipped for them.
    if (this.config.cacheEnabled && cacheInput) {
      const cached = this.getCache().get(cacheInput);
      if (cached !== undefined) return cached;
    }

    const token = await this.getValidToken();
    const response = await this.fetchWithRetry(url, this.buildInit("POST", token.access_token, bodyText));
    if (response.status === 401) {
      const refreshed = await this.refreshToken(true);
      const retry = await this.fetchWithRetry(url, this.buildInit("POST", refreshed.access_token, bodyText));
      return this.parseAndCache(retry, cacheInput);
    }
    return this.parseAndCache(response, cacheInput);
  }

  private buildInit(method: string, accessToken: string, bodyText?: string): RequestInit {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      "developer-token": this.config.developerToken
    };
    if (bodyText !== undefined) headers["Content-Type"] = "application/json";
    if (this.config.loginCustomerId) headers["login-customer-id"] = this.config.loginCustomerId;
    return { method, headers, body: bodyText };
  }

  private async getValidToken(): Promise<GoogleAdsTokenSet> {
    const tokens = await this.tokenStore.read();
    if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
      throw new Error(
        "Google Ads token not found. Run `google-ads-mcp-server auth` (or call google_ads_get_auth_url + google_ads_exchange_code from the agent) to authorize."
      );
    }
    if (!tokens.access_token && tokens.refresh_token) {
      return this.refreshToken(true);
    }
    const expiresAt = tokens.expires_at ?? 0;
    const shouldRefresh = Boolean(tokens.refresh_token && expiresAt && expiresAt - Math.floor(Date.now() / 1000) < 120);
    return shouldRefresh ? this.refreshToken(false) : tokens;
  }

  private async refreshToken(force: boolean): Promise<GoogleAdsTokenSet> {
    return this.tokenStore.withLock(async () => {
      const current = await this.tokenStore.read();
      if (!current?.refresh_token) {
        throw new Error(
          "Google Ads refresh_token not found. Re-authorize with `google-ads-mcp-server auth` — Google only returns a refresh_token on the first consent (or after revoking at https://myaccount.google.com/permissions)."
        );
      }
      if (!force && current.access_token && current.expires_at && current.expires_at - Math.floor(Date.now() / 1000) >= 120) {
        return current;
      }

      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: current.refresh_token,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret
      });
      const refreshed = await this.requestTokens(body);
      // Google's refresh response typically omits refresh_token — keep the existing one.
      const next: GoogleAdsTokenSet = {
        ...current,
        access_token: refreshed.access_token,
        token_type: refreshed.token_type ?? current.token_type,
        scope: refreshed.scope ?? current.scope,
        expires_at: refreshed.expires_at ?? current.expires_at
      };
      await this.tokenStore.write(next);
      return next;
    });
  }

  private async requestTokens(body: URLSearchParams): Promise<GoogleAdsTokenSet> {
    const response = await this.fetchWithRetry(GOOGLE_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": USER_AGENT
      },
      body: body.toString()
    });
    const data = await this.parseResponse(response) as Record<string, unknown>;
    const expiresIn = typeof data.expires_in === "number" ? data.expires_in : undefined;
    return {
      access_token: String(data.access_token ?? ""),
      refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
      token_type: typeof data.token_type === "string" ? data.token_type : undefined,
      scope: typeof data.scope === "string" ? data.scope : undefined,
      expires_at: expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : undefined
    };
  }

  private async parseResponse(response: Response): Promise<unknown> {
    const text = await response.text();
    const payload = text ? safeJson(text) : null;
    if (!response.ok) {
      const details = payload && typeof payload === "object" ? JSON.stringify(payload) : text;
      throw new Error(`Google Ads API HTTP ${response.status}: ${redactErrorMessage(details || response.statusText)}`);
    }
    return payload ?? {};
  }

  private async parseAndCache(response: Response, cacheInput?: CacheLookupInput): Promise<unknown> {
    try {
      const payload = await this.parseResponse(response);
      if (this.config.cacheEnabled && cacheInput) {
        this.getCache().set(cacheInput, payload);
      }
      return payload;
    } catch (error) {
      // On a fresh API failure, fall back to the cache if we have a stale entry.
      // Pass ttlSeconds=0 so an expired row is still surfaced — better stale data
      // than no data when the upstream is down.
      if (this.config.cacheEnabled && cacheInput) {
        const cached = this.getCache().get(cacheInput, { ttlSeconds: 0 });
        if (cached !== undefined) return cached;
      }
      throw error;
    }
  }

  private getCache(): GoogleAdsCache {
    this.cache ??= new GoogleAdsCache(this.config.cachePath, this.config.cacheTtlSeconds);
    return this.cache;
  }

  private async safeFetch(url: string, init: RequestInit): Promise<Response> {
    const validatedUrl = assertSafeOutboundUrl(url).toString();
    const hardenedInit: RequestInit = {
      ...init,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
    };
    const response = await fetch(validatedUrl, hardenedInit);
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`Blocked outbound HTTP redirect (status ${response.status}).`);
    }
    return response;
  }

  private async fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    const validatedUrl = assertSafeOutboundUrl(url).toString();
    const hardenedFetch = async (targetUrl: string, targetInit?: RequestInit): Promise<Response> => {
      const safeTarget = assertSafeOutboundUrl(targetUrl).toString();
      return fetch(safeTarget, {
        ...targetInit,
        redirect: "manual",
        signal: targetInit?.signal ?? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
      });
    };
    const response = await fetchWithRetryMiddleware(hardenedFetch, validatedUrl, init, {
      vendor: "google_ads",
      envFlag: "GOOGLE_ADS_NO_RETRY"
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`Blocked outbound HTTP redirect (status ${response.status}).`);
    }
    return response;
  }

  private extractCode(input: string): string {
    const trimmed = input.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
      throw new Error("Invalid OAuth authorization code.");
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
      let url: URL;
      try {
        url = new URL(trimmed);
      } catch {
        throw new Error("Invalid OAuth redirect URL.");
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`Disallowed OAuth redirect URL scheme: ${url.protocol}`);
      }
      const code = url.searchParams.get("code")?.trim();
      if (!code) {
        throw new Error("Redirect URL does not contain an OAuth 'code' parameter.");
      }
      return code;
    }
    return trimmed;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
