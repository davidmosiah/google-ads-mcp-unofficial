import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";

import { GoogleAdsCache } from "../dist/services/cache.js";
import { getConfig } from "../dist/services/config.js";
import { buildConnectionStatus } from "../dist/services/connection-status.js";
import { GoogleAdsClient } from "../dist/services/google-ads-client.js";
import { readLocalConfig, writeLocalConfig } from "../dist/services/local-config.js";
import { updateProfile } from "../dist/services/profile-store.js";
import { redactErrorMessage } from "../dist/services/redaction.js";
import {
  assertSafeOutboundUrl,
  isAllowedHttpHostHeader,
  isAllowedHttpOriginHeader,
  validateGoogleAuthBrowserUrl
} from "../dist/services/security.js";
import { TokenStore } from "../dist/services/token-store.js";
import { getToolCalls } from "../dist/cli/tool-calls.js";

const failures = [];
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (error) {
    failures.push({ name, error: error instanceof Error ? error.message : String(error) });
    console.error(`FAIL: ${name} -> ${error instanceof Error ? error.message : String(error)}`);
  }
}

const work = mkdtempSync(join(tmpdir(), "google-ads-sec-test-"));
const home = join(work, "home");
const outside = join(work, "outside");
mkdirSync(home, { recursive: true, mode: 0o700 });
mkdirSync(outside, { recursive: true, mode: 0o700 });

const secretSentinel = "SUPER_SECRET_SENTINEL_FILE_LINE_987654321";
const outsideFile = join(outside, "sensitive.txt");
writeFileSync(outsideFile, `${secretSentinel}\nsecond line\n`, { mode: 0o600 });

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of previous.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (error) {
    restore();
    throw error;
  }
}

async function unusedPort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function rawHttpPost({ port, hostHeader, originHeader, path = "/mcp", body }) {
  return new Promise((resolve, reject) => {
    const headers = {
      Host: hostHeader,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Content-Length": Buffer.byteLength(body)
    };
    if (originHeader !== undefined) headers.Origin = originHeader;
    const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

try {
  // ── 1. Plaintext OAuth token storage, encryption modes & permissions ───────
  await test("TokenStore encrypts OAuth tokens at rest (no plaintext refresh/access token on disk)", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "tokens.json");
    const store = new TokenStore(tokenPath, { homeDir: home });
    const sample = {
      access_token: "ya29.a0AfH6SM_test_access_token_secret_12345",
      refresh_token: "1//0gTEST_refresh_token_secret_67890",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
      scope: "https://www.googleapis.com/auth/adwords"
    };
    await store.write(sample);
    const raw = readFileSync(tokenPath, "utf8");
    assert.equal(raw.includes(sample.access_token), false, "access_token must not appear in plaintext on disk");
    assert.equal(raw.includes(sample.refresh_token), false, "refresh_token must not appear in plaintext on disk");
    const envelope = JSON.parse(raw);
    assert.equal(envelope.format, "google-ads-mcp-token-enc-v1");
    assert.equal(envelope.alg, "aes-256-gcm");
    const roundTrip = await store.read();
    assert.deepEqual(roundTrip, sample, "encrypted token must round-trip cleanly");
    if (process.platform !== "win32") {
      assert.equal(statSync(tokenPath).mode & 0o777, 0o600, "token file must be 0600");
      assert.equal(statSync(join(home, ".google-ads-mcp")).mode & 0o777, 0o700, "token dir must be 0700");
    }
  });

  await test("Default key survives a hostname change (tokens and local config stay readable)", async () => {
    // macOS changes the hostname with the network, and containers get a new one on every run.
    const tokenPath = join(home, ".google-ads-mcp", "hostname-tokens.json");
    const cfgHome = join(home, "hostname-cfg-home");
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    const sample = { access_token: "ya29.hostname_access", refresh_token: "1//0ghostname_refresh", token_type: "Bearer" };
    const realHostname = os.hostname;
    const useHostname = (value) => {
      os.hostname = () => value;
      syncBuiltinESMExports();
    };
    try {
      useHostname("laptop-at-home");
      await new TokenStore(tokenPath, { homeDir: home, env: {} }).write(sample);
      writeLocalConfig({ GOOGLE_ADS_DEVELOPER_TOKEN: "dev_token_hostname", GOOGLE_ADS_CLIENT_SECRET: "client_secret_hostname" }, cfgHome);
      useHostname("dhcp-10-0-0-7.cafe.example");
      const loaded = await new TokenStore(tokenPath, { homeDir: home, env: {} }).read();
      assert.equal(loaded?.refresh_token, sample.refresh_token);
      const config = readLocalConfig(cfgHome);
      assert.equal(config.error, undefined);
      assert.equal(config.values.GOOGLE_ADS_CLIENT_SECRET, "client_secret_hostname");
    } finally {
      os.hostname = realHostname;
      syncBuiltinESMExports();
    }
  });

  await test("Default key survives a CPU architecture change (Intel and Apple silicon Node on one Mac)", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "arch-tokens.json");
    const realArch = os.arch;
    const useArch = (value) => { os.arch = () => value; syncBuiltinESMExports(); };
    try {
      useArch("x64");
      await new TokenStore(tokenPath, { homeDir: home, env: {} }).write({ access_token: "ya29.arch", refresh_token: "1//0garch" });
      useArch("arm64");
      assert.equal((await new TokenStore(tokenPath, { homeDir: home, env: {} }).read())?.refresh_token, "1//0garch");
    } finally {
      os.arch = realArch;
      syncBuiltinESMExports();
    }
  });

  await test("TokenStore rejects tampered encrypted token envelope", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "tampered-tokens.json");
    const store = new TokenStore(tokenPath, { homeDir: home });
    await store.write({ access_token: "ya29.tamper_test", refresh_token: "1//tamper_test" });
    const parsed = JSON.parse(readFileSync(tokenPath, "utf8"));
    assert.ok(parsed.ciphertext, "encrypted envelope must contain ciphertext field");
    parsed.ciphertext = Buffer.from("corrupted-ciphertext-bytes").toString("base64");
    writeFileSync(tokenPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    await assert.rejects(() => store.read(), /decrypt.*google-ads-mcp-server auth/i, "the error must say how to recover");
  });

  if (process.platform !== "win32") {
    await test("TokenStore closes a world/group-readable token file before using it", async () => {
      const tokenPath = join(home, ".google-ads-mcp", "loose-tokens.json");
      const store = new TokenStore(tokenPath, { homeDir: home });
      await store.write({ access_token: "ya29.loose_test", refresh_token: "1//loose_test" });
      chmodSync(tokenPath, 0o644);
      assert.equal((await store.inspect(0)).secure_permissions, false, "status only reports, it does not change the file");
      assert.equal(statSync(tokenPath).mode & 0o777, 0o644);
      assert.equal((await store.read())?.refresh_token, "1//loose_test");
      assert.equal(statSync(tokenPath).mode & 0o777, 0o600, "the file must be closed to other accounts");
    });
  }

  await test("TokenStore transparently migrates legacy plaintext tokens.json on read (while connection_status stays read-only)", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "legacy-tokens.json");
    const legacy = {
      access_token: "ya29.legacy_access_token_xyz",
      refresh_token: "1//0glegacy_refresh_token_xyz",
      expires_at: Math.floor(Date.now() / 1000) + 3600
    };
    writeFileSync(tokenPath, JSON.stringify(legacy, null, 2), { mode: 0o600 });

    // Read-only connection_status must detect legacy plaintext without mutating disk
    const beforeStatus = await buildConnectionStatus({
      homeDir: home,
      env: {
        GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
        GOOGLE_ADS_CLIENT_ID: "cid",
        GOOGLE_ADS_CLIENT_SECRET: "sec",
        GOOGLE_ADS_TOKEN_PATH: tokenPath
      }
    });
    assert.equal(beforeStatus.token.encrypted, false);
    assert.equal(readFileSync(tokenPath, "utf8").includes(legacy.refresh_token), true, "read-only status must not rewrite file");

    // TokenStore.read migrates transparently to AES-256-GCM
    const store = new TokenStore(tokenPath, { homeDir: home });
    const loaded = await store.read();
    assert.equal(loaded?.access_token, legacy.access_token);
    assert.equal(loaded?.refresh_token, legacy.refresh_token);
    const rawAfter = readFileSync(tokenPath, "utf8");
    assert.equal(rawAfter.includes(legacy.refresh_token), false, "legacy token must be re-encrypted on disk");
  });

  await test("TokenStore supports explicit GOOGLE_ADS_TOKEN_KEY and fails closed with wrong/missing key", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "envkey-tokens.json");
    const store = new TokenStore(tokenPath, { homeDir: home, envKey: "strong-external-passphrase-123" });
    await store.write({ access_token: "ya29.envkey_secret", refresh_token: "1//envkey_secret" });
    const envParsed = JSON.parse(readFileSync(tokenPath, "utf8"));
    assert.equal(envParsed.kdf, "env-key-v1");
    assert.equal((await store.read())?.refresh_token, "1//envkey_secret");

    const wrongKeyStore = new TokenStore(tokenPath, { homeDir: home, envKey: "wrong-passphrase" });
    await assert.rejects(() => wrongKeyStore.read(), /decrypt|integrity|wrong/i);
    const missingKeyStore = new TokenStore(tokenPath, { homeDir: home, envKey: "" });
    await assert.rejects(() => missingKeyStore.read(), /GOOGLE_ADS_TOKEN_KEY/i);
  });

  await test("TokenStore supports OS keychain mode with injectable KeychainProvider and fails closed if key missing", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "keychain-tokens.json");
    const mockKeychain = new Map();
    const provider = {
      get: (service, account) => mockKeychain.get(`${service}:${account}`) ?? null,
      set: (service, account, secret) => { mockKeychain.set(`${service}:${account}`, secret); },
      delete: (service, account) => { mockKeychain.delete(`${service}:${account}`); }
    };
    const store = new TokenStore(tokenPath, {
      homeDir: home,
      storageMode: "keychain",
      keychainProvider: provider,
      keychainAccount: "test-account"
    });
    await store.write({ access_token: "ya29.keychain_secret", refresh_token: "1//keychain_secret" });
    const envParsed = JSON.parse(readFileSync(tokenPath, "utf8"));
    assert.equal(envParsed.kdf, "keychain-v1");
    assert.equal(readFileSync(tokenPath, "utf8").includes("keychain_secret"), false);
    assert.equal((await store.read())?.refresh_token, "1//keychain_secret");

    mockKeychain.clear();
    await assert.rejects(() => store.read(), /keychain/i);
  });

  await test("TokenStore memory-only mode never writes to disk and supports env-seeded tokens", async () => {
    const phantomPath = join(home, ".google-ads-mcp", "must-never-exist.json");
    const store = new TokenStore(phantomPath, {
      homeDir: home,
      storageMode: "memory",
      env: {
        GOOGLE_ADS_TOKEN_STORAGE: "memory",
        GOOGLE_ADS_ACCESS_TOKEN: "ya29.mem_access",
        GOOGLE_ADS_REFRESH_TOKEN: "1//mem_refresh"
      }
    });
    const seeded = await store.read();
    assert.equal(seeded?.access_token, "ya29.mem_access");
    assert.equal(seeded?.refresh_token, "1//mem_refresh");
    await store.write({ access_token: "ya29.mem_refreshed", refresh_token: "1//mem_refresh" });
    assert.equal(existsSync(phantomPath), false, "memory mode must never write a file to disk");
    assert.equal((await store.read())?.access_token, "ya29.mem_refreshed");

    const status = await buildConnectionStatus({
      homeDir: home,
      env: {
        GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
        GOOGLE_ADS_CLIENT_ID: "cid",
        GOOGLE_ADS_CLIENT_SECRET: "sec",
        GOOGLE_ADS_TOKEN_STORAGE: "memory",
        GOOGLE_ADS_TOKEN_PATH: phantomPath,
        GOOGLE_ADS_ACCESS_TOKEN: "ya29.mem_access",
        GOOGLE_ADS_REFRESH_TOKEN: "1//mem_refresh"
      }
    });
    assert.equal(status.token.storage_mode, "memory");
    assert.equal(status.token.encrypted, true);
    assert.equal(status.ready_for_google_ads_api, true);
    await store.clear();

    // Clearing memory storage must keep env-seeded tokens cleared across read/inspect and new instances.
    assert.equal(await store.read(), null, "cleared memory TokenStore must not re-seed from env on read()");
    const afterClearInspect = await store.inspect(Math.floor(Date.now() / 1000));
    assert.equal(afterClearInspect.exists, false, "cleared memory TokenStore must report exists=false on inspect()");

    const freshStore = new TokenStore(phantomPath, {
      homeDir: home,
      storageMode: "memory",
      env: {
        GOOGLE_ADS_TOKEN_STORAGE: "memory",
        GOOGLE_ADS_ACCESS_TOKEN: "ya29.mem_access",
        GOOGLE_ADS_REFRESH_TOKEN: "1//mem_refresh"
      }
    });
    assert.equal(await freshStore.read(), null, "new TokenStore on cleared memory key must not re-seed from env");
    assert.equal((await freshStore.inspect(Math.floor(Date.now() / 1000))).exists, false);

    const statusAfterClear = await buildConnectionStatus({
      homeDir: home,
      env: {
        GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
        GOOGLE_ADS_CLIENT_ID: "cid",
        GOOGLE_ADS_CLIENT_SECRET: "sec",
        GOOGLE_ADS_TOKEN_STORAGE: "memory",
        GOOGLE_ADS_TOKEN_PATH: phantomPath,
        GOOGLE_ADS_ACCESS_TOKEN: "ya29.mem_access",
        GOOGLE_ADS_REFRESH_TOKEN: "1//mem_refresh"
      }
    });
    assert.equal(statusAfterClear.token.exists, false);
    assert.equal(statusAfterClear.ready_for_google_ads_api, false);

    // Writing a fresh token after clear() must still succeed.
    await freshStore.write({ access_token: "ya29.post_clear_new", refresh_token: "1//post_clear_refresh" });
    assert.equal((await freshStore.read())?.access_token, "ya29.post_clear_new");
    await freshStore.clear();
  });

  await test("Local config encrypts developer token and client secret at rest while keeping legacy read compatibility", async () => {
    const cfgHome = join(home, "cfg-home");
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    const devTok = "DEV_TOKEN_SECRET_VALUE_ABC123";
    const clientSec = "GOCSPX-secret_client_value_XYZ789";
    const path = writeLocalConfig({
      GOOGLE_ADS_DEVELOPER_TOKEN: devTok,
      GOOGLE_ADS_CLIENT_ID: "12345.apps.googleusercontent.com",
      GOOGLE_ADS_CLIENT_SECRET: clientSec
    }, cfgHome);
    const raw = readFileSync(path, "utf8");
    assert.equal(raw.includes(devTok), false, "developer token must not be stored in plaintext");
    assert.equal(raw.includes(clientSec), false, "client secret must not be stored in plaintext");
    const loaded = readLocalConfig(cfgHome);
    assert.equal(loaded.values.GOOGLE_ADS_DEVELOPER_TOKEN, devTok);
    assert.equal(loaded.values.GOOGLE_ADS_CLIENT_SECRET, clientSec);
    assert.equal(loaded.encrypted_secrets, true);

    // Legacy plaintext config.json still readable
    const legacyHome = join(home, "legacy-cfg-home");
    mkdirSync(join(legacyHome, ".google-ads-mcp"), { recursive: true, mode: 0o700 });
    writeFileSync(join(legacyHome, ".google-ads-mcp", "config.json"), JSON.stringify({
      GOOGLE_ADS_DEVELOPER_TOKEN: devTok,
      GOOGLE_ADS_CLIENT_ID: "12345.apps.googleusercontent.com",
      GOOGLE_ADS_CLIENT_SECRET: clientSec
    }), { mode: 0o600 });
    const legacyLoaded = readLocalConfig(legacyHome);
    assert.equal(legacyLoaded.values.GOOGLE_ADS_DEVELOPER_TOKEN, devTok);
    assert.equal(legacyLoaded.values.GOOGLE_ADS_CLIENT_SECRET, clientSec);
    assert.equal(legacyLoaded.encrypted_secrets, false);
  });

  if (process.platform !== "win32") {
    await test("GoogleAdsCache enforces 0600 permissions on cache.sqlite", async () => {
      const cachePath = join(home, ".google-ads-mcp", "perm-cache.sqlite");
      const cache = new GoogleAdsCache(cachePath, 60);
      try {
        cache.set({ customerId: "1234567890", query: "SELECT 1" }, { ok: true });
        assert.equal(statSync(cachePath).mode & 0o777, 0o600, "cache.sqlite must have 0600 permissions");
      } finally {
        cache.close();
      }
    });
  }

  // ── 2. Local file disclosure & symlink escape protection ───────────────────
  await test("connection_status blocks arbitrary local file disclosure via GOOGLE_ADS_TOKEN_PATH (system files & ~/.ssh) and never leaks contents", async () => {
    const sshDir = join(home, ".ssh");
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const fakeKey = join(sshDir, "id_rsa");
    writeFileSync(fakeKey, `-----BEGIN OPENSSH PRIVATE KEY-----\n${secretSentinel}\n`, { mode: 0o600 });

    for (const target of ["/etc/hosts", fakeKey, outsideFile]) {
      const status = await buildConnectionStatus({
        homeDir: home,
        env: {
          GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
          GOOGLE_ADS_CLIENT_ID: "cid",
          GOOGLE_ADS_CLIENT_SECRET: "sec",
          GOOGLE_ADS_TOKEN_PATH: target
        }
      });
      assert.equal(status.token.readable, false, `must reject ${target}`);
      assert.match(String(status.token.error ?? ""), /outside|unsafe|sensitive|path|disallowed|refus/i);
      assert.equal(JSON.stringify(status).includes(secretSentinel), false, `must never leak content of ${target}`);
      assert.equal(JSON.stringify(status).includes("localhost"), false, `must not leak /etc/hosts content for ${target}`);
    }
  });

  await test("connection_status and TokenStore block symlink escapes and never leak file snippets on JSON parse errors", async () => {
    const symlinkTokenPath = join(home, ".google-ads-mcp", "symlink-tokens.json");
    symlinkSync(outsideFile, symlinkTokenPath);
    const status = await buildConnectionStatus({
      homeDir: home,
      env: {
        GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
        GOOGLE_ADS_CLIENT_ID: "cid",
        GOOGLE_ADS_CLIENT_SECRET: "sec",
        GOOGLE_ADS_TOKEN_PATH: symlinkTokenPath
      }
    });
    assert.equal(status.token.readable, false);
    assert.equal(JSON.stringify(status).includes(secretSentinel), false, "must never leak symlink target content");
    assert.match(String(status.token.error ?? ""), /symlink|symbolic link/i);

    const store = new TokenStore(symlinkTokenPath, { homeDir: home });
    await assert.rejects(
      () => store.read(),
      (err) => {
        assert.equal(String(err).includes(secretSentinel), false, "TokenStore error must not leak file contents");
        return /symlink|symbolic link/i.test(String(err));
      }
    );

    // Even for a regular non-JSON file inside allowed dir, JSON parse errors must not leak file contents
    const badJsonPath = join(home, ".google-ads-mcp", "bad-json.json");
    writeFileSync(badJsonPath, `${secretSentinel} not json`, { mode: 0o600 });
    const badStatus = await buildConnectionStatus({
      homeDir: home,
      env: { GOOGLE_ADS_TOKEN_PATH: badJsonPath }
    });
    assert.equal(JSON.stringify(badStatus).includes(secretSentinel), false, "connection_status must not leak non-JSON file content");
    const badStore = new TokenStore(badJsonPath, { homeDir: home });
    await assert.rejects(
      () => badStore.read(),
      (err) => {
        assert.equal(String(err).includes(secretSentinel), false, "TokenStore parse error must not leak file content");
        return true;
      }
    );
  });

  await test("file:// URI and raw '..' path traversal in GOOGLE_ADS_TOKEN_PATH / GOOGLE_ADS_CACHE_PATH are rejected", async () => {
    const rawTraversal = `${home}/.google-ads-mcp/../../outside/sensitive.txt`;
    for (const badPath of ["file:///etc/passwd", rawTraversal, "/etc/passwd"]) {
      await assert.rejects(
        () => new TokenStore(badPath, { homeDir: home }).read(),
        /file:\/\/|traversal|outside|unsafe|refus/i,
        `TokenStore should reject ${badPath}`
      );
      assert.throws(
        () => new GoogleAdsCache(badPath, 60),
        /file:\/\/|traversal|outside|unsafe|refus/i,
        `GoogleAdsCache should reject ${badPath}`
      );
    }
    await assert.rejects(
      () => new TokenStore(outsideFile, { homeDir: home }).read(),
      /outside|refus/i,
      "TokenStore must reject paths outside homeDir even inside tmpdir"
    );
  });

  // ── 3. SSRF, redirects, revoke query leak, redirectUri, scope & ID injection ─
  await test("assertSafeOutboundUrl blocks non-Google hosts, file://, private/loopback/metadata/IPv6-mapped IPs, and path traversal", async () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "http://googleads.googleapis.com/v25/customers:listAccessibleCustomers",
      "https://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/admin",
      "https://[::1]/admin",
      "https://[::ffff:127.0.0.1]/admin",
      "https://[::ffff:169.254.169.254]/latest/meta-data/",
      "https://[fd00:ec2::254]/latest/meta-data/",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://googleads.googleapis.com.evil.com/v25/customers",
      "https://user:pass@googleads.googleapis.com/v25/customers",
      "https://googleads.googleapis.com:8443/v25/customers",
      "https://googleads.googleapis.com/v25/customers/../../evil"
    ];
    for (const url of blockedUrls) {
      assert.throws(() => assertSafeOutboundUrl(url), /blocked|unsafe|disallowed/i, `must block ${url}`);
    }
    assert.equal(
      assertSafeOutboundUrl("https://googleads.googleapis.com/v25/customers:listAccessibleCustomers").hostname,
      "googleads.googleapis.com"
    );
  });

  await test("GoogleAdsClient blocks SSRF / path traversal in mutate servicePath before fetch", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "ssrf-tokens.json");
    await new TokenStore(tokenPath, { homeDir: home }).write({
      access_token: "ya29.valid",
      refresh_token: "1//valid",
      expires_at: Math.floor(Date.now() / 1000) + 3600
    });
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return new Response("{}", { status: 200 }); };
    try {
      await withEnv({ HOME: home }, async () => {
        const client = new GoogleAdsClient({
          developerToken: "dev",
          clientId: "cid",
          clientSecret: "sec",
          redirectUri: "http://127.0.0.1:3000/callback",
          scopes: ["https://www.googleapis.com/auth/adwords"],
          tokenPath,
          privacyMode: "structured",
          allowMutations: true,
          cacheEnabled: false,
          cachePath: join(home, ".google-ads-mcp", "cache.sqlite"),
          cacheTtlSeconds: 60
        });
        for (const badPath of ["../../evil", "campaigns:mutate@169.254.169.254", "http://127.0.0.1:8080/x", "campaigns:mutate?foo=bar"]) {
          await assert.rejects(() => client.mutate({ customerId: "1234567890", servicePath: badPath, body: {} }), /invalid|servicePath|unsafe|blocked/i);
        }
        assert.equal(calls, 0, "fetch must never be invoked for invalid servicePath");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await test("GoogleAdsClient refuses outbound 3xx redirects on both search and listAccessibleCustomers", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "redir-tokens.json");
    await new TokenStore(tokenPath, { homeDir: home }).write({
      access_token: "ya29.valid",
      refresh_token: "1//valid",
      expires_at: Math.floor(Date.now() / 1000) + 3600
    });
    const origFetch = globalThis.fetch;
    let seenInit;
    globalThis.fetch = async (_url, init) => {
      seenInit = init;
      return new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    };
    try {
      await withEnv({ HOME: home }, async () => {
        const client = new GoogleAdsClient({
          developerToken: "dev",
          clientId: "cid",
          clientSecret: "sec",
          redirectUri: "http://127.0.0.1:3000/callback",
          scopes: ["https://www.googleapis.com/auth/adwords"],
          tokenPath,
          privacyMode: "structured",
          allowMutations: false,
          cacheEnabled: false,
          cachePath: join(home, ".google-ads-mcp", "cache.sqlite"),
          cacheTtlSeconds: 60
        });
        await assert.rejects(
          () => client.search({ customerId: "1234567890", query: "SELECT campaign.id FROM campaign" }),
          /redirect/i
        );
        assert.equal(seenInit?.redirect, "manual", "outbound search fetch must disable automatic redirect following");
        await assert.rejects(() => client.listAccessibleCustomers(), /redirect/i);
        assert.equal(seenInit?.redirect, "manual", "outbound listAccessibleCustomers fetch must disable redirects");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await test("GoogleAdsClient.revokeAccess sends token in POST body (never URL query string) and uses refresh_token first", async () => {
    const tokenPath = join(home, ".google-ads-mcp", "revoke-tokens.json");
    const accessTok = "ya29.revoke_access_secret";
    const refreshTok = "1//0grevoke_refresh_secret";
    await new TokenStore(tokenPath, { homeDir: home }).write({ access_token: accessTok, refresh_token: refreshTok, expires_at: 100 });
    const origFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedInit;
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response("", { status: 200 });
    };
    try {
      await withEnv({ HOME: home }, async () => {
        const client = new GoogleAdsClient({
          developerToken: "dev",
          clientId: "cid",
          clientSecret: "sec",
          redirectUri: "http://127.0.0.1:3000/callback",
          scopes: ["https://www.googleapis.com/auth/adwords"],
          tokenPath,
          privacyMode: "structured",
          allowMutations: false,
          cacheEnabled: false,
          cachePath: join(home, ".google-ads-mcp", "cache.sqlite"),
          cacheTtlSeconds: 60
        });
        await client.revokeAccess();
        assert.equal(capturedUrl, "https://oauth2.googleapis.com/revoke", "revoke URL must not contain query string token");
        assert.equal(capturedUrl.includes(accessTok), false);
        assert.equal(capturedUrl.includes(refreshTok), false);
        assert.equal(capturedInit?.redirect, "manual");
        assert.match(String(capturedInit?.body ?? ""), new RegExp(`token=${encodeURIComponent(refreshTok).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
        assert.equal(existsSync(tokenPath), false, "local token file must be deleted on revoke");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await test("getConfig rejects unsafe GOOGLE_ADS_REDIRECT_URI (file://, javascript:, private/metadata/IPv6-mapped IPs, non-loopback http://)", async () => {
    const badUris = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://169.254.169.254/latest/meta-data/",
      "https://169.254.169.254/callback",
      "https://10.0.0.1/callback",
      "https://192.168.1.1/callback",
      "https://[::ffff:127.0.0.1]/callback",
      "https://[fd00:ec2::254]/callback",
      "https://metadata.google.internal/callback",
      "http://attacker.example/callback",
      "https://user:pass@app.example.com/callback"
    ];
    for (const uri of badUris) {
      withEnv({
        HOME: home,
        GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
        GOOGLE_ADS_CLIENT_ID: "cid",
        GOOGLE_ADS_CLIENT_SECRET: "sec",
        GOOGLE_ADS_REDIRECT_URI: uri
      }, () => {
        assert.throws(() => getConfig(), /redirect/i, `Expected getConfig to reject redirectUri=${uri}`);
      });
    }
    for (const goodUri of [
      "http://127.0.0.1:3000/callback",
      "http://localhost:8080/cb",
      "https://app.example.com/oauth/callback",
      // Google's "Desktop" clients ship with http://localhost; people paste the redirected URL back.
      "http://localhost",
      "http://127.0.0.1",
      "https://localhost:3000/callback"
    ]) {
      withEnv({
        HOME: home,
        GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
        GOOGLE_ADS_CLIENT_ID: "cid",
        GOOGLE_ADS_CLIENT_SECRET: "sec",
        GOOGLE_ADS_REDIRECT_URI: goodUri
      }, () => {
        assert.equal(getConfig().redirectUri, goodUri);
      });
    }
  });

  await test("validateGoogleAuthBrowserUrl rejects file:// and non-Google OAuth URLs", async () => {
    assert.throws(() => validateGoogleAuthBrowserUrl("file:///etc/passwd"), /non-Google|malformed/i);
    assert.throws(() => validateGoogleAuthBrowserUrl("https://evil.example/o/oauth2/v2/auth"), /non-Google/i);
    assert.equal(
      validateGoogleAuthBrowserUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc").hostname,
      "accounts.google.com"
    );
  });

  await test("google_ads_get_auth_url blocks OAuth scope escalation outside Google Ads scope", async () => {
    await withEnv({
      HOME: home,
      GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
      GOOGLE_ADS_CLIENT_ID: "cid",
      GOOGLE_ADS_CLIENT_SECRET: "sec",
      GOOGLE_ADS_REDIRECT_URI: "http://127.0.0.1:3000/callback"
    }, async () => {
      const calls = getToolCalls();
      const res = await calls.google_ads_get_auth_url({
        scopes: ["https://mail.google.com/"],
        response_format: "json"
      });
      assert.equal(res.isError, true, "arbitrary non-adwords OAuth scopes must be rejected");
    });
  });

  await test("Entity ID path traversal is blocked in tool schemas and handlers before network", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; return new Response("{}", { status: 200 }); };
    try {
      await withEnv({
        HOME: home,
        GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
        GOOGLE_ADS_CLIENT_ID: "cid",
        GOOGLE_ADS_CLIENT_SECRET: "sec",
        GOOGLE_ADS_ALLOW_MUTATIONS: "true"
      }, async () => {
        const calls = getToolCalls();
        const mutRes = await calls.google_ads_pause_campaign({
          customer_id: "1234567890",
          campaign_id: "../../customers/9999999999/campaigns/123",
          explicit_user_intent: true,
          response_format: "json"
        });
        assert.equal(mutRes.isError, true, "traversal campaign_id must be rejected");
        const readRes = await calls.google_ads_get_campaign({
          customer_id: "1234567890",
          campaign_id: "123 OR 1=1",
          response_format: "json"
        });
        assert.equal(readRes.isError, true, "non-numeric campaign_id must be rejected");
        assert.equal(fetchCalls, 0);
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await test("redactErrorMessage scrubs Google OAuth token formats and query-string tokens", async () => {
    const leaked = "Failed https://oauth2.googleapis.com/revoke?token=1//0gSECRET_REFRESH and ya29.a0SECRET_ACCESS and GOCSPX-SECRET_CLIENT";
    const redacted = redactErrorMessage(leaked);
    assert.equal(redacted.includes("0gSECRET_REFRESH"), false);
    assert.equal(redacted.includes("a0SECRET_ACCESS"), false);
    assert.equal(redacted.includes("GOCSPX-SECRET_CLIENT"), false);
  });

  await test("profile-store rejects Google OAuth tokens and prototype-pollution keys", async () => {
    await assert.rejects(
      () => updateProfile({ notes: "token ya29.a0AfH6SM_secret_token_value" }),
      /Refusing to store credential-shaped/i
    );
    await assert.rejects(
      () => updateProfile({ notes: "refresh 1//0g_secret_refresh_token" }),
      /Refusing to store credential-shaped/i
    );
    const protoPatch = JSON.parse('{"profile":{"__proto__":{"polluted":true}}}');
    await assert.rejects(() => updateProfile(protoPatch), /disallowed field name/i);
  });

  // ── 4. HTTP transport DNS rebinding (Host + Origin enforcement) ────────────
  await test("HTTP transport rejects DNS rebinding (untrusted Host) and cross-origin Origin headers with 403", async () => {
    const port = await unusedPort();
    const child = spawn(process.execPath, ["dist/index.js", "--http"], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        GOOGLE_ADS_MCP_HOST: "127.0.0.1",
        GOOGLE_ADS_MCP_PORT: String(port)
      },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (c) => { stderr += c.toString(); });
    try {
      let ready = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
          if (r.ok) { ready = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(ready, `HTTP server failed to start: ${stderr}`);

      const rpcBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const badHost = await rawHttpPost({ port, hostHeader: `evil.attacker.test:${port}`, body: rpcBody });
      assert.equal(badHost.status, 403, `DNS-rebound Host header must be rejected with 403, got ${badHost.status}`);

      const badOrigin = await rawHttpPost({
        port,
        hostHeader: `127.0.0.1:${port}`,
        originHeader: "https://evil.attacker.test",
        body: rpcBody
      });
      assert.equal(badOrigin.status, 403, `Disallowed Origin header must be rejected with 403, got ${badOrigin.status}`);

      const good = await rawHttpPost({ port, hostHeader: `127.0.0.1:${port}`, body: rpcBody });
      assert.equal(good.status, 200, `Trusted loopback Host without Origin must succeed, got ${good.status}`);

      const goodOrigin = await rawHttpPost({
        port,
        hostHeader: `127.0.0.1:${port}`,
        originHeader: `http://127.0.0.1:${port}`,
        body: rpcBody
      });
      assert.equal(goodOrigin.status, 200, `Trusted loopback Origin must succeed, got ${goodOrigin.status}`);
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => { child.once("exit", resolve); setTimeout(resolve, 2000).unref(); });
    }
  });

  await test("HTTP wildcard bind (0.0.0.0 / ::) separates bind address from allowed Host/Origin policy", async () => {
    const policy = {
      bindHost: "0.0.0.0",
      port: 3000,
      allowedHosts: ["mcp.example.com", "10.0.0.5", "*"],
      allowedOrigin: "https://app.example.com"
    };
    assert.equal(isAllowedHttpHostHeader("127.0.0.1:3000", policy), true, "loopback Host should work for local health checks");
    assert.equal(isAllowedHttpHostHeader("localhost:3000", policy), true);
    assert.equal(isAllowedHttpHostHeader("mcp.example.com", policy), true, "explicit allowed host without port should be accepted");
    assert.equal(isAllowedHttpHostHeader("10.0.0.5:3000", policy), true, "explicit allowed interface IP should be accepted");
    assert.equal(isAllowedHttpHostHeader("app.example.com", policy), true, "host from allowedOrigin should be accepted");
    assert.equal(isAllowedHttpHostHeader("0.0.0.0:3000", policy), false, "wildcard bind address must not be treated as a trusted Host");
    assert.equal(isAllowedHttpHostHeader("evil.attacker.test:3000", policy), false, "untrusted host must be rejected even if '*' was passed");
    assert.equal(isAllowedHttpHostHeader("10.0.0.5:9999", policy), false, "mismatched port must be rejected");
    // docker -p 8080:3000 and ssh -L: a loopback name can't be forged by DNS rebinding, so its port is free.
    assert.equal(isAllowedHttpHostHeader("localhost:8080", policy), true, "mapped port on a loopback name must work");
    assert.equal(isAllowedHttpHostHeader("127.0.0.1:8080", { bindHost: "127.0.0.1", port: 3000 }), true);
    assert.equal(isAllowedHttpHostHeader("localhost.evil.test:3000", policy), false);
    assert.equal(isAllowedHttpOriginHeader("http://localhost:8080", { bindHost: "127.0.0.1", port: 3000 }), false, "browsers still need the exact origin");

    const ipv6Policy = { bindHost: "::", port: 3000 };
    assert.equal(isAllowedHttpHostHeader("[::1]:3000", ipv6Policy), true);
    assert.equal(isAllowedHttpHostHeader("[::]:3000", ipv6Policy), false);
    assert.equal(isAllowedHttpOriginHeader("http://0.0.0.0:3000", { bindHost: "0.0.0.0", port: 3000 }), false);
    assert.equal(isAllowedHttpOriginHeader("http://127.0.0.1:3000", { bindHost: "0.0.0.0", port: 3000 }), true);

    const port = await unusedPort();
    const child = spawn(process.execPath, ["dist/index.js", "--http"], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        GOOGLE_ADS_MCP_HOST: "0.0.0.0",
        GOOGLE_ADS_MCP_PORT: String(port),
        GOOGLE_ADS_MCP_ALLOWED_HOSTS: "mcp.example.com, 10.0.0.5"
      },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (c) => { stderr += c.toString(); });
    try {
      let ready = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
          if (r.ok) { ready = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(ready, `HTTP server on 0.0.0.0 failed to respond to loopback /health: ${stderr}`);

      const rpcBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const allowedHost = await rawHttpPost({ port, hostHeader: `mcp.example.com:${port}`, body: rpcBody });
      assert.equal(allowedHost.status, 200, `Explicitly allowed Host on 0.0.0.0 must succeed, got ${allowedHost.status}`);

      const wildcardHost = await rawHttpPost({ port, hostHeader: `0.0.0.0:${port}`, body: rpcBody });
      assert.equal(wildcardHost.status, 403, `Wildcard Host 0.0.0.0 must be rejected with 403, got ${wildcardHost.status}`);

      const untrustedHost = await rawHttpPost({ port, hostHeader: `evil.attacker.test:${port}`, body: rpcBody });
      assert.equal(untrustedHost.status, 403, `Untrusted Host on 0.0.0.0 must be rejected with 403, got ${untrustedHost.status}`);
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => { child.once("exit", resolve); setTimeout(resolve, 2000).unref(); });
    }
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\nSecurity test suite failed (${failures.length} failures).`);
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, suite: "security-hardening" }, null, 2));
