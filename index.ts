import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const app = express();
app.use(express.json());

const DIALPROOF_API_KEY = process.env.DIALPROOF_API_KEY;
const DIALPROOF_BASE_URL =
  process.env.DIALPROOF_BASE_URL || "https://autocaller-ops-api-production.up.railway.app";

const VALID_FIELDS = [
  "calls",
  "outcomes",
  "daily",
  "hourly_utc",
  "qa",
  "compliance",
] as const;

if (!DIALPROOF_API_KEY) {
  console.warn("WARNING: DIALPROOF_API_KEY is not set in environment variables.");
}

async function fetchDialProofStats(days: number, fields: string[]) {
  if (!DIALPROOF_API_KEY) {
    throw new Error("Server misconfiguration: DIALPROOF_API_KEY is missing.");
  }

  const url = new URL("/v1/stats", DIALPROOF_BASE_URL);
  url.searchParams.set("days", String(days));
  url.searchParams.set("fields", fields.join(","));

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "x-api-key": DIALPROOF_API_KEY,
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    const body = await res.text();
    const errorHints: Record<number, string> = {
      400: "Bad request (invalid field or key placed in URL).",
      401: "Unauthorized (missing, wrong, or revoked API key).",
      429: "Daily rate limit reached (1,000 requests/day, resets 00:00 UTC).",
      500: "Temporary DialProof API error. Try again shortly.",
    };
    const hint = errorHints[res.status] || `HTTP ${res.status}`;
    throw new Error(`DialProof API error (${res.status}): ${hint} Details: ${body}`);
  }

  return res.json();
}

function createServer() {
  const server = new McpServer({
    name: "dialproof-stats",
    version: "1.0.0",
    instructions:
      "Use get_dialproof_stats to query AutoCaller / DialProof call performance, outcomes, QA scores, daily/hourly UTC charts, and calling-hours compliance. Stats only (no phone numbers, names, or transcripts). All timestamps are UTC.",
  });

  server.tool(
    "get_dialproof_stats",
    "Retrieve read-only call statistics from DialProof / AutoCaller Ops API. Returns aggregate stats only (no PII, phone numbers, names, or transcripts). Bookings count only appointments booked by the AI on a call. Opt-outs and qualified counts come from scored calls with a real conversation.",
    {
      days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .default(30)
        .describe("Number of days back from now to query (1 to 365, default 30)."),
      fields: z
        .array(z.enum(VALID_FIELDS))
        .min(1)
        .default(["calls", "outcomes"])
        .describe(
          "Sections to return. Options: calls (totals, reached, conversations, voicemail, no answer, booked contacts, QA score, sentiment, length), outcomes (call endings, goal reached, qualified/not qualified/opt-out, latency, per-day counts), daily (per-day chart data), hourly_utc (calls by hour in UTC), qa (QA dimensions & top issues), compliance (calls outside allowed calling hours by area code & time zone)."
        ),
    },
    async ({ days, fields }) => {
      const data = await fetchDialProofStats(days, fields);
      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  return server;
}

// Health check for Railway
app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "dialproof-mcp" });
});

// Streamable HTTP MCP endpoint for ChatGPT
app.post("/mcp", async (req, res) => {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    transport.close();
    server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal MCP server error" });
    }
  }
});

// Handle GET / DELETE probes from ChatGPT (prevents 404 on endpoint check)
app.get("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. Use POST for Streamable HTTP MCP." },
    id: null,
  });
});

app.delete("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").end();
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => {
  console.log(`DialProof MCP server listening on port ${PORT}`);
});