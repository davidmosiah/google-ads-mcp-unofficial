#!/usr/bin/env node
import cors from "cors";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SERVER_NAME, SERVER_VERSION } from "./constants.js";
import { runCliCommand } from "./cli/commands.js";
import { redactErrorMessage } from "./services/redaction.js";
import {
  isAllowedHttpHostHeader,
  isAllowedHttpOriginHeader,
  isLoopbackHost,
  isWildcardBindHost,
  parseAllowedHttpHosts,
  type HttpOriginHostPolicy
} from "./services/security.js";
import { registerGoogleAdsTools } from "./tools/google-ads-tools.js";

function createServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { maxToolInputElements: 10_000 });
  registerGoogleAdsTools(server);
  return server;
}

async function runStdio(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function runHttp(): Promise<void> {
  const app = express();
  const host = process.env.GOOGLE_ADS_MCP_HOST ?? "127.0.0.1";
  const port = Number(process.env.GOOGLE_ADS_MCP_PORT ?? 3000);
  const explicitAllowedOrigin = process.env.GOOGLE_ADS_MCP_ALLOWED_ORIGIN?.trim() || undefined;
  const explicitAllowedHosts = parseAllowedHttpHosts(process.env.GOOGLE_ADS_MCP_ALLOWED_HOSTS);
  const policy: HttpOriginHostPolicy = {
    bindHost: host,
    port,
    allowedOrigin: explicitAllowedOrigin,
    allowedHosts: explicitAllowedHosts.length > 0 ? explicitAllowedHosts : undefined
  };

  // DNS rebinding + cross-origin enforcement: reject untrusted Host or Origin
  // BEFORE body parsing or tool dispatch.
  app.use((req, res, next) => {
    if (!isAllowedHttpHostHeader(req.headers.host, policy)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Forbidden: untrusted Host header. If you trust this name, add it to GOOGLE_ADS_MCP_ALLOWED_HOSTS on the server." },
        id: null
      });
      return;
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isAllowedHttpOriginHeader(origin, policy)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Forbidden: untrusted Origin header. If you trust this site, set it in GOOGLE_ADS_MCP_ALLOWED_ORIGIN on the server." },
        id: null
      });
      return;
    }
    next();
  });

  app.use(express.json({ limit: "1mb", inflate: false }));
  app.use(cors({
    origin: (origin, callback) => {
      if (isAllowedHttpOriginHeader(origin, policy)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    }
  }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, name: SERVER_NAME, version: SERVER_VERSION });
  });

  app.post("/mcp", async (req, res) => {
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP HTTP request failed:", redactErrorMessage(error instanceof Error ? error.message : String(error)));
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  app.listen(port, host, () => {
    console.error(`${SERVER_NAME} HTTP transport listening on http://${host}:${port}/mcp`);
    if (!isLoopbackHost(host) && !policy.allowedHosts && !policy.allowedOrigin) {
      console.error(
        `${SERVER_NAME} accepts requests addressed to ${isWildcardBindHost(host) ? "localhost" : host} only. ` +
        "To reach it by another name (a container, a proxy), list that name in GOOGLE_ADS_MCP_ALLOWED_HOSTS."
      );
    }
  });
}

const args = new Set(process.argv.slice(2));
let cliResult: number | undefined;

try {
  cliResult = await runCliCommand(process.argv.slice(2));
} catch (error) {
  console.error(`Error: ${redactErrorMessage((error as Error).message)}`);
  process.exitCode = 1;
}

if (cliResult !== undefined) {
  process.exitCode = cliResult;
} else if (process.exitCode === undefined) {
  const transport = process.env.GOOGLE_ADS_MCP_TRANSPORT ?? (args.has("--http") ? "http" : "stdio");

  if (transport === "http") {
    await runHttp();
  } else {
    await runStdio();
  }
}
