#!/usr/bin/env node
// Someone set up with 0.1.7 must keep working after upgrading, without touching anything.
// Each case writes the files and settings 0.1.7 left behind, starts the real server on them,
// and answers for Google from inside the process, so nothing leaves this computer.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { redactErrorMessage, redactSensitive } = await import("../dist/services/redaction.js");

const work = mkdtempSync(join(tmpdir(), "gads-upgrade-"));
const failures = [];
let count = 0;

// Stands in for Google: records each request and returns one campaign, or a fresh token.
const fakeGoogle = join(work, "fake-google.mjs");
writeFileSync(fakeGoogle, `
import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init = {}) => {
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  appendFileSync(process.env.FAKE_GOOGLE_LOG, JSON.stringify({ url: String(url), headers, body: String(init.body ?? "") }) + "\\n");
  const json = String(url).includes("oauth2.googleapis.com/token")
    ? { access_token: "ya29.refreshed", expires_in: 3600, scope: "https://www.googleapis.com/auth/adwords", token_type: "Bearer" }
    : { results: [{ campaign: { id: "11", name: "Brand", status: "ENABLED" } }] };
  return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
};
`);

const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;
const oldToken = (extra = {}) => ({
  access_token: "ya29.from_017",
  refresh_token: "1//0gfrom_017",
  expires_at: inOneHour(),
  scope: "https://www.googleapis.com/auth/adwords",
  token_type: "Bearer",
  ...extra
});

/** The folder 0.1.7 left in the home directory: plain JSON, files 600, folder 700. */
function oldHome({ token = oldToken(), config = {}, tokenMode = 0o600, configMode = 0o600 } = {}) {
  const home = mkdtempSync(join(work, "home-"));
  const dir = join(home, ".google-ads-mcp");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "config.json"), `${JSON.stringify({
    GOOGLE_ADS_DEVELOPER_TOKEN: "dev-token-017",
    GOOGLE_ADS_CLIENT_ID: "client-017.apps.googleusercontent.com",
    GOOGLE_ADS_CLIENT_SECRET: "secret-017",
    GOOGLE_ADS_REDIRECT_URI: "http://127.0.0.1:3000/callback",
    ...config
  }, null, 2)}\n`, { mode: configMode });
  if (token) writeFileSync(join(dir, "tokens.json"), JSON.stringify(token, null, 2), { mode: tokenMode });
  chmodSync(join(dir, "config.json"), configMode);
  if (token) chmodSync(join(dir, "tokens.json"), tokenMode);
  return { home, tokenPath: join(dir, "tokens.json") };
}

/** Starts dist/index.js the way an MCP client does and asks for the campaigns. */
async function listCampaigns(home, { env = {}, customerId = "123-456-7890", calls = 1 } = {}) {
  const log = join(home, "requests.log");
  writeFileSync(log, "");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", pathToFileURL(fakeGoogle).href, "dist/index.js"],
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, FAKE_GOOGLE_LOG: log, ...env },
    stderr: "pipe"
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += chunk; });
  const client = new Client({ name: "upgrade-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    let result;
    for (let i = 0; i < calls; i += 1) {
      result = await client.callTool({
        name: "google_ads_list_campaigns",
        arguments: { customer_id: customerId, response_format: "json" }
      });
    }
    const text = result.content?.[0]?.text ?? "";
    assert.notEqual(result.isError, true, `the tool must answer: ${text}\n${stderr}`);
    assert.match(text, /Brand/, "the campaign must come back");
    const requests = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { requests, search: requests.filter((r) => r.url.includes("googleAds:search")), stderr };
  } finally {
    await client.close();
  }
}

async function test(name, fn) {
  count += 1;
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}\n  ${error?.stack ?? error}`);
  }
}

try {
  await test("a normal 0.1.7 setup answers at once, and its token moves to the encrypted file", async () => {
    const { home, tokenPath } = oldHome();
    const { search, requests } = await listCampaigns(home, { calls: 2 });
    assert.equal(search[0].headers.authorization, "Bearer ya29.from_017");
    assert.equal(search[0].headers["developer-token"], "dev-token-017");
    assert.equal(requests.some((r) => r.url.includes("/token")), false, "a valid token needs no refresh");
    const stored = readFileSync(tokenPath, "utf8");
    assert.equal(stored.includes("1//0gfrom_017"), false, "the refresh token must not stay in plain text");
    // A second start reads the encrypted file.
    const again = await listCampaigns(home);
    assert.equal(again.search[0].headers.authorization, "Bearer ya29.from_017");
  });

  await test("an expired 0.1.7 token is refreshed with the refresh token it stored", async () => {
    const { home } = oldHome({ token: oldToken({ expires_at: 1_700_000_000 }) });
    const { requests, search } = await listCampaigns(home);
    const refresh = requests.find((r) => r.url === "https://oauth2.googleapis.com/token");
    assert.equal(new URLSearchParams(refresh.body).get("refresh_token"), "1//0gfrom_017");
    assert.equal(search[0].headers.authorization, "Bearer ya29.refreshed");
  });

  await test("credentials that came only from environment variables still work", async () => {
    const { home } = oldHome({ config: { GOOGLE_ADS_DEVELOPER_TOKEN: "", GOOGLE_ADS_CLIENT_ID: "", GOOGLE_ADS_CLIENT_SECRET: "" } });
    const { search } = await listCampaigns(home, {
      env: { GOOGLE_ADS_DEVELOPER_TOKEN: "dev-from-env", GOOGLE_ADS_CLIENT_ID: "id-from-env", GOOGLE_ADS_CLIENT_SECRET: "secret-from-env" }
    });
    assert.equal(search[0].headers["developer-token"], "dev-from-env");
  });

  await test("a custom token path inside the home folder still works", async () => {
    const { home } = oldHome({ token: null });
    const custom = join(home, "projects", "ads", "my-token.json");
    mkdirSync(join(home, "projects", "ads"), { recursive: true });
    writeFileSync(custom, JSON.stringify(oldToken()), { mode: 0o600 });
    const { search } = await listCampaigns(home, { env: { GOOGLE_ADS_TOKEN_PATH: custom } });
    assert.equal(search[0].headers.authorization, "Bearer ya29.from_017");
  });

  await test("account data comes back whole, and secrets still do not", async () => {
    const row = {
      search_term: "prior authorization form",
      ad_group: "Authorization software",
      final_url: "https://shop.example/sale?code=SAVE10&utm_source=ads",
      path: "https://shop.example/page1//red-shoes"
    };
    assert.deepEqual(redactSensitive(row), row);
    for (const secret of [
      "Authorization: Bearer ya29.abcdef123456",
      'authorization="Basic dXNlcjpwYXNzd29yZA=="',
      '{"authorization":"dXNlcjpwYXNzd29yZA=="}',
      "http://127.0.0.1:3000/callback?state=x&code=4/0AbCdEf123456",
      "http://127.0.0.1:3000/callback?code=4%2F0AbCdEf123456",
      "invalid_grant for 1//0gAbCdEf123456",
      "https://oauth2.googleapis.com/revoke?token=ya29.abcdef123456"
    ]) {
      const shown = redactErrorMessage(secret);
      assert.match(shown, /\[REDACTED\]/, secret);
      assert.doesNotMatch(shown, /abcdef123456|AbCdEf123456|dXNlcjpwYXNzd29yZA/, shown);
    }
  });

  for (const [form, value] of [
    ["with dashes", "987-654-3210"],
    ["as the API writes it", "customers/9876543210"],
    ["with the quotes of an env file", '"987-654-3210"']
  ]) {
    await test(`the manager account id is still sent, ${form}`, async () => {
      const { home } = oldHome();
      const { search } = await listCampaigns(home, { env: { GOOGLE_ADS_LOGIN_CUSTOMER_ID: value } });
      assert.equal(search[0].headers["login-customer-id"], "9876543210");
    });
  }

  await test("an agent can still pass customers/1234567890 as the customer id", async () => {
    const { home } = oldHome();
    const { search } = await listCampaigns(home, { customerId: "customers/1234567890" });
    assert.match(search[0].url, /\/customers\/1234567890\/googleAds:search$/);
  });

  for (const uri of ["http://localhost", "http://127.0.0.1", "https://localhost:3000/callback"]) {
    await test(`GOOGLE_ADS_REDIRECT_URI=${uri} does not stop a connected user`, async () => {
      const { home } = oldHome({ config: { GOOGLE_ADS_REDIRECT_URI: uri } });
      await listCampaigns(home);
    });
  }

  await test("extra scopes in an old setting are ignored, not fatal", async () => {
    const { home } = oldHome();
    const { stderr } = await listCampaigns(home, {
      env: { GOOGLE_ADS_SCOPES: "https://www.googleapis.com/auth/adwords openid https://www.googleapis.com/auth/userinfo.email" }
    });
    assert.match(stderr, /Only the Google Ads scope is requested/);
  });

  await test("a cache path that is no longer accepted turns the cache off, not the server", async () => {
    const { home } = oldHome();
    const { stderr } = await listCampaigns(home, { env: { GOOGLE_ADS_CACHE: "sqlite", GOOGLE_ADS_CACHE_PATH: "/data/cache.sqlite" } });
    assert.match(stderr, /Running without the cache/);
  });

  if (process.platform !== "win32") {
    await test("files copied without their permissions are closed and used", async () => {
      const { home, tokenPath } = oldHome({ tokenMode: 0o644, configMode: 0o644 });
      const { stderr } = await listCampaigns(home);
      assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
      assert.match(stderr, /permissions are now 600/);
      assert.equal(stderr.includes("ya29."), false, "a notice must never carry a token");
    });

    await test("a token in a read-only folder still works", async () => {
      const { home } = oldHome({ token: null });
      const dir = join(home, "read-only");
      mkdirSync(dir);
      const file = join(dir, "tokens.json");
      writeFileSync(file, JSON.stringify(oldToken()), { mode: 0o600 });
      chmodSync(dir, 0o500);
      try {
        const { search } = await listCampaigns(home, { env: { GOOGLE_ADS_TOKEN_PATH: file } });
        assert.equal(search[0].headers.authorization, "Bearer ya29.from_017");
      } finally {
        chmodSync(dir, 0o700);
      }
    });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\nUpgrade test failed (${failures.length} of ${count}).`);
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, suite: "upgrade-from-0.1.7", cases: count }));
