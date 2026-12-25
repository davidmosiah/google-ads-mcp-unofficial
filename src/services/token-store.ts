import { constants, promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { GoogleAdsTokenSet } from "../types.js";
import {
  decryptSecretPayload,
  encryptSecretPayload,
  enforcePrivateDirPermissions,
  formatFileMode,
  isEncryptedEnvelope,
  noticeOnce,
  parseTokenStorageMode,
  readFileStrict,
  resolveSafeLocalPath,
  writeFileAtomicPrivate,
  type CryptoKeyOptions,
  type KeychainProvider,
  type TokenStorageMode
} from "./security.js";

const LOCK_RETRY_MS = 250;
const LOCK_TIMEOUT_MS = 15_000;

const MEMORY_TOKENS = new Map<string, GoogleAdsTokenSet | null>();
const MEMORY_LOCKS = new Map<string, Promise<void>>();

export interface TokenStoreOptions {
  storageMode?: TokenStorageMode;
  envKey?: string;
  homeDir?: string;
  keychainProvider?: KeychainProvider;
  keychainAccount?: string;
  env?: Record<string, string | undefined>;
}

export interface TokenInspectionResult {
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
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTokenSetLike(value: unknown): value is GoogleAdsTokenSet {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const hasAccess = typeof record.access_token === "string" && record.access_token.length > 0;
  const hasRefresh = typeof record.refresh_token === "string" && record.refresh_token.length > 0;
  return hasAccess || hasRefresh;
}

function parseJsonSafe(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
}

export class TokenStore {
  public readonly storageMode: TokenStorageMode;
  private readonly options: TokenStoreOptions;

  constructor(private readonly tokenPath: string, options: TokenStoreOptions = {}) {
    this.options = options;
    const env = options.env ?? process.env;
    this.storageMode = options.storageMode ?? parseTokenStorageMode(env.GOOGLE_ADS_TOKEN_STORAGE);
  }

  private get lockPath(): string {
    return `${this.tokenPath}.lock`;
  }

  private get memoryKey(): string {
    return this.tokenPath || "__memory__";
  }

  private get cryptoOptions(): CryptoKeyOptions {
    const env = this.options.env ?? process.env;
    return {
      envKey: this.options.envKey ?? env.GOOGLE_ADS_TOKEN_KEY?.trim(),
      storageMode: this.storageMode,
      keychainProvider: this.options.keychainProvider,
      keychainAccount: this.options.keychainAccount
    };
  }

  private seedFromEnv(): GoogleAdsTokenSet | null {
    const env = this.options.env ?? process.env;
    const accessToken = env.GOOGLE_ADS_ACCESS_TOKEN?.trim() ?? "";
    const refreshToken = env.GOOGLE_ADS_REFRESH_TOKEN?.trim() || undefined;
    if (!accessToken && !refreshToken) return null;
    const rawExpires = env.GOOGLE_ADS_TOKEN_EXPIRES_AT?.trim();
    const parsedExpires = rawExpires ? Number(rawExpires) : undefined;
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: parsedExpires && Number.isFinite(parsedExpires) ? parsedExpires : undefined,
      token_type: "Bearer"
    };
  }

  async read(): Promise<GoogleAdsTokenSet | null> {
    if (this.storageMode === "memory") {
      if (MEMORY_TOKENS.has(this.memoryKey)) {
        const existing = MEMORY_TOKENS.get(this.memoryKey);
        return existing ? { ...existing } : null;
      }
      const seeded = this.seedFromEnv();
      if (seeded) {
        MEMORY_TOKENS.set(this.memoryKey, { ...seeded });
        return { ...seeded };
      }
      return null;
    }

    const file = await readFileStrict(this.tokenPath, {
      homeDir: this.options.homeDir,
      label: "token file",
      requirePrivatePermissions: true
    });
    if (!file) return null;

    const parsed = parseJsonSafe(file.text, "Token file");
    if (isEncryptedEnvelope(parsed)) {
      if (parsed.format !== "google-ads-mcp-token-enc-v1") {
        throw new Error("Token file has an unexpected envelope format.");
      }
      const decrypted = decryptSecretPayload(parsed, this.cryptoOptions);
      const token = parseJsonSafe(decrypted, "Decrypted token payload");
      if (!isTokenSetLike(token)) {
        throw new Error("Decrypted token file does not contain a valid OAuth token set.");
      }
      return token;
    }

    if (!isTokenSetLike(parsed)) {
      throw new Error("Token file does not contain a valid OAuth token set.");
    }

    // Move a plain-text tokens.json (0.1.7 and older) to AES-256-GCM. A read-only folder or
    // a full disk must not stop a token that still works, so a failed rewrite is only a notice.
    try {
      await this.write(parsed);
    } catch {
      noticeOnce("The existing token file could not be encrypted, so it stays as it was. Check that its folder is writable.");
    }
    return parsed;
  }

  async inspect(nowSeconds: number): Promise<TokenInspectionResult> {
    if (this.storageMode === "memory") {
      const token = MEMORY_TOKENS.has(this.memoryKey)
        ? (MEMORY_TOKENS.get(this.memoryKey) ?? null)
        : this.seedFromEnv();
      if (!token) {
        return {
          path: "memory",
          exists: false,
          readable: false,
          storage_mode: "memory",
          encrypted: true,
          secure_permissions: true
        };
      }
      const expiresAt = typeof token.expires_at === "number" ? token.expires_at : undefined;
      return {
        path: "memory",
        exists: true,
        readable: true,
        storage_mode: "memory",
        encrypted: true,
        secure_permissions: true,
        expires_at: expiresAt,
        expired: expiresAt ? expiresAt <= nowSeconds : undefined,
        has_refresh_token: typeof token.refresh_token === "string" && token.refresh_token.length > 0
      };
    }

    try {
      const file = await readFileStrict(this.tokenPath, {
        homeDir: this.options.homeDir,
        label: "token file",
        requirePrivatePermissions: false
      });
      if (!file) {
        return {
          path: this.tokenPath,
          exists: false,
          readable: false,
          storage_mode: this.storageMode
        };
      }
      const permissions = formatFileMode(file.mode);
      const parsed = parseJsonSafe(file.text, "Token file");
      if (isEncryptedEnvelope(parsed)) {
        if (parsed.format !== "google-ads-mcp-token-enc-v1") {
          return {
            path: file.path,
            exists: true,
            readable: false,
            storage_mode: this.storageMode,
            encrypted: true,
            permissions,
            secure_permissions: file.securePermissions,
            error: "Token file has an unexpected envelope format."
          };
        }
        const decrypted = decryptSecretPayload(parsed, this.cryptoOptions);
        const token = parseJsonSafe(decrypted, "Decrypted token payload") as Partial<GoogleAdsTokenSet>;
        const expiresAt = typeof token.expires_at === "number" ? token.expires_at : parsed.metadata?.expires_at;
        return {
          path: file.path,
          exists: true,
          readable: true,
          storage_mode: this.storageMode,
          encrypted: true,
          kdf: parsed.kdf,
          permissions,
          secure_permissions: file.securePermissions,
          expires_at: expiresAt,
          expired: expiresAt ? expiresAt <= nowSeconds : undefined,
          has_refresh_token: typeof token.refresh_token === "string" && token.refresh_token.length > 0
        };
      }
      if (!isTokenSetLike(parsed)) {
        return {
          path: file.path,
          exists: true,
          readable: false,
          storage_mode: this.storageMode,
          encrypted: false,
          permissions,
          secure_permissions: file.securePermissions,
          error: "Token file does not contain a valid OAuth token set."
        };
      }
      const expiresAt = typeof parsed.expires_at === "number" ? parsed.expires_at : undefined;
      return {
        path: file.path,
        exists: true,
        readable: true,
        storage_mode: this.storageMode,
        encrypted: false,
        permissions,
        secure_permissions: file.securePermissions,
        expires_at: expiresAt,
        expired: expiresAt ? expiresAt <= nowSeconds : undefined,
        has_refresh_token: typeof parsed.refresh_token === "string" && parsed.refresh_token.length > 0
      };
    } catch (error) {
      return {
        path: this.tokenPath,
        exists: false,
        readable: false,
        storage_mode: this.storageMode,
        error: (error as Error).message
      };
    }
  }

  async write(tokens: GoogleAdsTokenSet): Promise<void> {
    if (this.storageMode === "memory") {
      MEMORY_TOKENS.set(this.memoryKey, { ...tokens });
      return;
    }

    const envelope = encryptSecretPayload(
      JSON.stringify(tokens),
      "google-ads-mcp-token-enc-v1",
      this.cryptoOptions,
      {
        expires_at: tokens.expires_at,
        has_refresh_token: Boolean(tokens.refresh_token),
        scope: tokens.scope
      }
    );
    await writeFileAtomicPrivate(
      this.tokenPath,
      `${JSON.stringify(envelope, null, 2)}\n`,
      { homeDir: this.options.homeDir, label: "token file" }
    );
  }

  async clear(): Promise<void> {
    if (this.storageMode === "memory") {
      MEMORY_TOKENS.set(this.memoryKey, null);
      return;
    }
    const safePath = resolveSafeLocalPath(this.tokenPath, {
      homeDir: this.options.homeDir,
      label: "token file"
    });
    await fs.unlink(safePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.storageMode === "memory") {
      const previous = MEMORY_LOCKS.get(this.memoryKey) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => { release = resolve; });
      const chained = previous.then(() => current);
      MEMORY_LOCKS.set(this.memoryKey, chained);
      await previous;
      try {
        return await fn();
      } finally {
        release();
        if (MEMORY_LOCKS.get(this.memoryKey) === chained) {
          MEMORY_LOCKS.delete(this.memoryKey);
        }
      }
    }

    const safeLockPath = resolveSafeLocalPath(this.lockPath, {
      homeDir: this.options.homeDir,
      label: "token lock file"
    });
    await enforcePrivateDirPermissions(dirname(safeLockPath));
    resolveSafeLocalPath(safeLockPath, {
      homeDir: this.options.homeDir,
      label: "token lock file"
    });

    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const start = Date.now();
    let handle: fs.FileHandle | null = null;

    while (!handle) {
      try {
        handle = await fs.open(
          safeLockPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollow,
          0o600
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() - start > LOCK_TIMEOUT_MS) {
          throw new Error(`Timed out waiting for token lock: ${safeLockPath}`);
        }
        await sleep(LOCK_RETRY_MS);
      }
    }

    try {
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
      return await fn();
    } finally {
      await handle.close().catch(() => undefined);
      await fs.unlink(safeLockPath).catch(() => undefined);
    }
  }
}
