# Security Policy

## Reporting a vulnerability

Email **support@delx.ai** with subject `SECURITY: google-ads-mcp-unofficial`.

We aim to acknowledge within 72 hours and ship a fix or mitigation within 14 days for confirmed issues.

## Scope

In scope:
- The MCP server code in this repository (`src/`).
- The HTTP retry middleware, OAuth token storage, privacy redaction, and mutation gating.
- The local config file format and permissions.

Out of scope:
- The Google Ads REST API itself (report to Google).
- The user's MCP client (Claude Desktop, Cursor, Windsurf, Hermes, OpenClaw — report upstream).
- The user's OS-level credential storage.

## Hardening notes

- **OAuth tokens** are encrypted at rest with **AES-256-GCM** (`~/.google-ads-mcp/tokens.json`, `0600` file / `0700` dir, atomic `O_EXCL|O_NOFOLLOW` writes), never returned by tools, and never logged. Plaintext token files from 0.1.7 and older are moved to the encrypted format on the first authenticated read. A token file open to other accounts is closed to `0600` before it is used, and refused if that is not possible.
- **What the default key protects.** It is derived from the machine and user account, not from a secret. It keeps tokens out of plain text, but a program running as your user, or someone who copies the file and knows your account, can derive it. Use one of the modes below if that matters to you.
- **Stronger token-storage modes** (opt-in):
  - `GOOGLE_ADS_TOKEN_STORAGE=keychain` stores the 256-bit wrapping key in the OS Keychain (macOS Keychain / Linux Secret Service) off the filesystem.
  - `GOOGLE_ADS_TOKEN_KEY=<secret>` derives the AES-256-GCM key from an external secret manager / env var (never stored on disk).
  - `GOOGLE_ADS_TOKEN_STORAGE=memory` keeps OAuth tokens strictly in memory (seeded from `GOOGLE_ADS_REFRESH_TOKEN` / `GOOGLE_ADS_ACCESS_TOKEN`), with zero token writes to disk.
- **Developer token + client secret** in `~/.google-ads-mcp/config.json` (`0600`) are encrypted at rest when written via `setup` (legacy plaintext configs remain readable); you may also pass them via env vars.
- **SSRF & local file disclosure defenses**:
  - Outbound HTTP calls enforce an HTTPS allowlist (`googleads.googleapis.com`, `oauth2.googleapis.com`), reject private/loopback/link-local/cloud-metadata IPs and `file://` URIs, disable automatic redirect following (`redirect: "manual"` + 3xx rejection), and send OAuth revocation tokens in the POST body (RFC 7009) instead of query strings.
  - `GOOGLE_ADS_REDIRECT_URI` only allows loopback or public `https://` callbacks; `https://www.googleapis.com/auth/adwords` is the only OAuth scope ever requested.
  - `GOOGLE_ADS_TOKEN_PATH` and `GOOGLE_ADS_CACHE_PATH` reject `file://` URIs, `..` traversal, symlinks (`O_NOFOLLOW`), sensitive credential directories (`~/.ssh`, `~/.aws`, etc.), and paths outside user home/temp; JSON parse errors never leak file snippets.
  - Standalone HTTP transport (`--http`) rejects untrusted `Host` and `Origin` headers with `403` to prevent DNS rebinding. When binding on wildcard interfaces (`0.0.0.0` / `::`), configure trusted request hostnames via `GOOGLE_ADS_MCP_ALLOWED_HOSTS` (comma-separated, no `*`) and browser origins via `GOOGLE_ADS_MCP_ALLOWED_ORIGIN`.
- **Error messages** are scrubbed by `redactErrorMessage` to remove `Bearer ...`, Google OAuth tokens (`ya29.`, `1//`, `GOCSPX-`), query-string tokens, `access_token=...`, `refresh_token=...`, `client_secret=...`, `developer-token=...`, and email addresses before they leave the process.
- **Customer ids** are partial-redacted (`123-***-7890`) in default `structured` privacy mode. `raw` mode returns full ids — opt-in only.
- **Mutations are disabled by default** behind `GOOGLE_ADS_ALLOW_MUTATIONS`. Every mutation is logged to stderr with the resource name. Enable only after explicit user approval.
- **Stdio transport** logs to stderr exclusively to avoid corrupting JSON-RPC on stdout.

## Recommended user posture

- Use a dedicated Google Cloud OAuth client for this MCP, separate from production apps.
- Use a dedicated Google Ads developer token (not your team's shared production token).
- Review every mutation diff before re-enabling `GOOGLE_ADS_ALLOW_MUTATIONS` after a quiet period.
- Rotate the OAuth grant if you suspect leakage: revoke at https://myaccount.google.com/permissions then `google-ads-mcp-server auth`.
