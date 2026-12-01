// Webcam Q&A — local server.
// Serves the page and forwards each captured frame to Claude, streaming the answer back.
// Your API key never leaves this process; the browser only talks to localhost.

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5177);
// Bound to loopback on purpose: anyone who can reach this port spends your API credits.
const HOST = process.env.HOST || "127.0.0.1";
const MODEL = process.env.MODEL || "claude-opus-5-5";
const EFFORT = process.env.EFFORT || "medium"; // low | medium | high | xhigh | max

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_PROMPT_CHARS = 8000;

const client = new Anthropic();

if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  console.warn(
    "Warning: ANTHROPIC_API_KEY is not set. Requests will fail unless you are logged in with `ant auth login`.",
  );
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Image too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Blocks other websites you have open from using this server (and your key) behind your back.
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin GET/POST from some browsers, curl
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function explain(err) {
  if (err instanceof Anthropic.AuthenticationError)
    return [401, "Your Anthropic API key is missing or invalid. Set ANTHROPIC_API_KEY and restart the server."];
  if (err instanceof Anthropic.PermissionDeniedError)
    return [403, "This API key is not allowed to use the selected model."];
  if (err instanceof Anthropic.RateLimitError)
    return [429, "Rate limit reached. Wait a moment, then try again."];
  if (err instanceof Anthropic.BadRequestError)
    return [400, `Claude rejected the request: ${err.message}`];
  if (err instanceof Anthropic.APIConnectionError)
    return [502, "Could not reach the Anthropic API. Check your internet connection."];
  if (err instanceof Anthropic.APIError)
    return [502, `Anthropic API error ${err.status ?? ""}: ${err.message}`];
  return [500, err?.message || "Unexpected server error."];
}

async function handleAsk(req, res) {
  if (!isSameOrigin(req)) return sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
  if (!String(req.headers["content-type"] || "").startsWith("application/json"))
    return sendJson(res, 415, { error: "Expected application/json." });

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.status ? err.message : "Invalid JSON." });
  }

  const { image, prompt } = body ?? {};
  if (typeof image !== "string" || !/^[A-Za-z0-9+/=]+$/.test(image))
    return sendJson(res, 400, { error: "Missing or malformed image (expected base64 JPEG)." });
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS)
    return sendJson(res, 400, { error: "Missing or oversized prompt." });

  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    // If a safety classifier declines, the API retries on a fallback model in the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: EFFORT },
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } },
          { type: "text", text: prompt },
        ],
      },
    ],
  });

  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  };

  // The user pressed Stop or closed the tab: stop paying for tokens nobody will read.
  res.on("close", () => {
    if (!res.writableFinished) stream.abort();
  });

  stream.on("text", (delta) => {
    start();
    res.write(delta);
  });

  try {
    const msg = await stream.finalMessage();
    if (msg.stop_reason === "refusal") {
      start();
      res.write("\n\n[Claude declined to answer this one.]");
    } else if (msg.stop_reason === "max_tokens") {
      start();
      res.write("\n\n[Answer cut off — try one question at a time.]");
    }
    if (!started) {
      start();
      res.write("NO_QUESTION — Claude returned an empty answer. Try again with the question filling more of the frame.");
    }
    res.end();
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError) return res.end();
    const [status, message] = explain(err);
    console.error(`[ask] ${status}: ${message}`);
    if (!started) return sendJson(res, status, { error: message });
    res.end(`\n\n[Interrupted: ${message}]`);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === "GET" && url.pathname === "/api/health")
      return sendJson(res, 200, { ok: true, model: MODEL, effort: EFFORT });
    if (req.method === "POST" && url.pathname === "/api/ask") return await handleAsk(req, res);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      // index.html is written without a doctype so the same file can also be published as a
      // claude.ai Artifact (which adds its own); add it here to keep the browser out of quirks mode.
      const html = await fs.readFile(path.join(here, "public", "index.html"), "utf8");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
      });
      return res.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"></head><body>${html}</body></html>`,
      );
    }
    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: "Unexpected server error." });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Webcam Q&A running at http://localhost:${PORT}  (model: ${MODEL}, effort: ${EFFORT})`);
});
