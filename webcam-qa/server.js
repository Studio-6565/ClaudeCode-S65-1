// Webcam Q&A — local server.
// Serves the page and forwards each captured frame to Claude, streaming the answer back.
// Your API key never leaves this process; the browser only talks to localhost.

import http from "node:http";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { Notes, isMissingFileError } from "./notes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5177);
// Bound to loopback on purpose: anyone who can reach this port spends your API credits.
const HOST = process.env.HOST || "127.0.0.1";
const MODEL = process.env.MODEL || "claude-opus-5-5";
const EFFORT = process.env.EFFORT || "medium"; // low | medium | high | xhigh | max
// Hands-free mode asks a fast, cheap model "is there a question in view?" before paying for a
// full answer, so pointing the camera at your face or the room costs a fraction of a cent.
// Set GATE_MODEL=off to send every settled frame straight to MODEL.
const GATE_MODEL = process.env.GATE_MODEL || "claude-haiku-5-5";

// Set by the Mac app's launcher. In app mode the server shuts itself down once no window is
// open, so double-clicking the app never leaves a stray process running in the background.
const APP_MODE = process.env.WQA_APP === "1";
const IDLE_MS = Number(process.env.WQA_IDLE_MS || 180_000); // no page contact at all (background tabs ping slowly)
const BYE_MS = Number(process.env.WQA_BYE_MS || 25_000); // after the window closes; a reload cancels it

// make-app.sh stamps each build, so the launcher can tell an old server (still winding down
// after you rebuilt the app) from the current one and replace it instead of reusing it.
const BUILD = await fs.readFile(path.join(here, "BUILD"), "utf8").then((b) => b.trim(), () => "dev");

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_PROMPT_CHARS = 8000;

// Same Keychain item the Mac launcher reads, so a key changed in the page is used on the next launch too.
const USE_KEYCHAIN = APP_MODE && (process.platform === "darwin" || process.env.WQA_FORCE_KEYCHAIN === "1");
const KC_SERVICE = "webcam-qa";
const KC_ACCOUNT = "anthropic-api-key";

let client = new Anthropic();

// Reference notes live outside the app (rebuilding the Mac app replaces everything inside it).
const DATA_DIR =
  process.env.WQA_DATA_DIR ||
  (process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", "Webcam Q&A") : path.join(here, "data"));
const notes = new Notes(path.join(DATA_DIR, "notes"));
notes.model = MODEL;
const MAX_NOTE_UPLOAD_BYTES = 300 * 1024 * 1024;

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

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error(`File is over ${Math.round(limit / 1048576)} MB.`), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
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

let lastSeen = Date.now();
let activeRequests = 0;
let byeTimer = null;

function touch() {
  lastSeen = Date.now();
  if (byeTimer) {
    clearTimeout(byeTimer);
    byeTimer = null;
  }
}

function shutdown(reason) {
  if (activeRequests > 0) return; // never cut off an answer that is still streaming
  console.log(`[app] ${reason}; shutting down.`);
  process.exit(0);
}

if (APP_MODE) {
  setInterval(() => {
    if (Date.now() - lastSeen > IDLE_MS) shutdown("No window has been open for a while");
  }, Math.min(15_000, Math.max(500, IDLE_MS / 3))).unref();
}

function explain(err) {
  if (err instanceof Anthropic.AuthenticationError)
    return [
      401,
      APP_MODE
        ? "Anthropic rejected your API key. Click API key at the top right to enter a new one."
        : "Your Anthropic API key is missing or invalid. Click API key at the top right to enter a new one.",
    ];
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

const GATE_PROMPT =
  "This is a webcam photo. Does it show a readable question or task that asks for an answer, printed, handwritten " +
  "or on a screen? Count every kind: multiple choice, true/false, fill in the blank, matching, short or long answer, " +
  "essay prompts, math problems, and instructions without a question mark such as \"Explain…\" or \"Solve:\". " +
  "Reply with exactly YES or NO.";

// Returns false only when the gate model is confident there is no question. Any gate failure
// returns true so the main model still gets a look (and reports real errors such as a bad key).
async function hasQuestion(image) {
  if (GATE_MODEL === "off") return true;
  try {
    const msg = await client.messages.create({
      model: GATE_MODEL,
      max_tokens: 64,
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } },
            { type: "text", text: GATE_PROMPT },
          ],
        },
      ],
    });
    const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim().toUpperCase();
    return !text.startsWith("NO");
  } catch (err) {
    console.warn(`[gate] ${err?.message || err}; sending frame to ${MODEL} anyway`);
    return true;
  }
}

function saveToKeychain(key) {
  return new Promise((resolve) => {
    execFile(
      "security",
      ["add-generic-password", "-U", "-s", KC_SERVICE, "-a", KC_ACCOUNT, "-l", "Webcam Q&A (Anthropic API key)", "-w", key],
      { timeout: 10_000 },
      (err) => resolve(!err),
    );
  });
}

// Replace the API key from the page: check it with Anthropic, keep it in the Keychain (Mac app),
// and use it for every request from now on. The key is never logged or sent back to the page.
async function handleKey(req, res) {
  if (!isSameOrigin(req)) return sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
  if (!String(req.headers["content-type"] || "").startsWith("application/json"))
    return sendJson(res, 415, { error: "Expected application/json." });

  let key;
  try {
    key = String(JSON.parse(await readBody(req))?.key ?? "").replace(/\s+/g, "");
  } catch {
    return sendJson(res, 400, { error: "Invalid request." });
  }
  if (!/^sk-ant-[A-Za-z0-9_-]{20,300}$/.test(key))
    return sendJson(res, 400, { error: "That doesn't look like an Anthropic API key. It should start with sk-ant-." });

  const candidate = new Anthropic({ apiKey: key, authToken: null });
  try {
    await candidate.models.list({ limit: 1 }); // free; proves the key works
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError)
      return sendJson(res, 400, { error: "Anthropic rejected that key. It may be revoked or mistyped." });
    if (err instanceof Anthropic.APIConnectionError)
      return sendJson(res, 502, { error: "Couldn't reach Anthropic to check the key. Check your internet connection." });
    // Any other answer (rate limit, permissions) still means the key itself was accepted.
    if (!(err instanceof Anthropic.APIError)) return sendJson(res, 500, { error: "Couldn't check the key." });
  }

  client = candidate;
  const saved = USE_KEYCHAIN ? await saveToKeychain(key) : false;
  console.log(`[key] API key replaced${saved ? " and saved to the Keychain" : ""}.`);
  sendJson(res, 200, {
    ok: true,
    saved,
    message: saved
      ? "New API key saved. It will be used from now on, including next time you open the app."
      : USE_KEYCHAIN
        ? "New API key is in use, but it couldn't be saved to the Keychain, so you'll be asked again next launch."
        : "New API key is in use until you stop the server. To keep it, set ANTHROPIC_API_KEY when you start it.",
  });
}

// Notes uploads are raw file bytes. The custom header can't be sent by another website without
// the browser asking this server first (which it never allows), on top of the Origin check.
async function handleNotes(req, res, url) {
  if (req.method === "GET") { await notes.ready; return sendJson(res, 200, notes.summary()); }
  if (!isSameOrigin(req) || req.headers["x-wqa"] !== "1")
    return sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
  if (req.method === "DELETE") {
    await notes.remove(url.searchParams.get("id") || "", client);
    return sendJson(res, 200, notes.summary());
  }
  if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed." });
  let name;
  try {
    name = path.basename(decodeURIComponent(String(req.headers["x-filename"] || ""))).slice(0, 200);
  } catch {
    name = "";
  }
  if (!name) return sendJson(res, 400, { error: "Missing file name." });
  let data;
  try {
    data = await readRaw(req, MAX_NOTE_UPLOAD_BYTES);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
  const result = await notes.add(name, data, client);
  console.log(`[notes] ${name}: added ${result.added.length}, skipped ${result.skipped.length}`);
  sendJson(res, 200, { ...notes.summary(), ...result });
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

  const { image, prompt, mode } = body ?? {};
  if (typeof image !== "string" || !/^[A-Za-z0-9+/=]+$/.test(image))
    return sendJson(res, 400, { error: "Missing or malformed image (expected base64 JPEG)." });
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS)
    return sendJson(res, 400, { error: "Missing or oversized prompt." });

  if (mode === "auto" && !(await hasQuestion(image))) {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    return res.end("NO_QUESTION — No question in view.");
  }

  // Reference notes go first (cached between questions), then the photo and the instructions.
  await notes.ready;
  const useNotes = notes.files.length > 0;
  const buildContent = async () => [
    ...(useNotes ? await notes.blocks() : []),
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } },
    { type: "text", text: prompt },
  ];
  let content;
  try {
    if (useNotes) await notes.prepare(client);
    content = await buildContent();
  } catch (err) {
    const [status, message] = explain(err);
    return sendJson(res, status, { error: `Couldn't send your notes: ${message}` });
  }
  const makeStream = () =>
    client.beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      // If a safety classifier declines, the API retries on a fallback model in the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: EFFORT },
      messages: [{ role: "user", content }],
    });
  let stream;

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
    if (!res.writableFinished) stream?.abort();
  });

  try {
    let msg;
    for (let attempt = 0; ; attempt++) {
      stream = makeStream();
      stream.on("text", (delta) => {
        start();
        res.write(delta);
      });
      try {
        msg = await stream.finalMessage();
        break;
      } catch (err) {
        // A notes file was deleted on Anthropic's side: upload the local copies again, once.
        if (attempt > 0 || started || !useNotes || !isMissingFileError(err)) throw err;
        console.warn("[notes] uploaded notes are gone; uploading again");
        await notes.prepare(client, { force: true });
        content = await buildContent();
      }
    }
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
    if (useNotes) {
      // The passages Claude actually quoted from the notes, so the page can show them as proof.
      const seen = new Set();
      const cites = [];
      for (const b of msg.content)
        for (const c of (b.type === "text" && b.citations) || []) {
          const where = c.type === "page_location" ? `p. ${c.start_page_number}${c.end_page_number - 1 > c.start_page_number ? "–" + (c.end_page_number - 1) : ""}` : "";
          const key = `${c.document_title}|${where}|${c.cited_text}`;
          if (!c.document_title || seen.has(key)) continue;
          seen.add(key);
          cites.push({ file: c.document_title, where, text: String(c.cited_text || "").replace(/\s+/g, " ").trim().slice(0, 220) });
        }
      const u = msg.usage || {};
      console.log(`[ask] notes: ${u.cache_read_input_tokens || 0} cached, ${u.cache_creation_input_tokens || 0} written, ${u.input_tokens || 0} uncached tokens`);
      res.write("\n\u001e" + JSON.stringify({ cites: cites.slice(0, 8) }));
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
  if (url.pathname === "/api/bye" && req.method === "POST") {
    // Sent by the page as its window closes.
    if (APP_MODE && !byeTimer) byeTimer = setTimeout(() => shutdown("Window closed"), BYE_MS);
    res.writeHead(204);
    return res.end();
  }
  touch();
  activeRequests++;
  res.on("close", () => {
    activeRequests--;
    lastSeen = Date.now();
  });
  try {
    if (req.method === "GET" && url.pathname === "/api/ping") {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "GET" && url.pathname === "/api/health")
      return sendJson(res, 200, { ok: true, model: MODEL, effort: EFFORT, gate: GATE_MODEL, build: BUILD, pid: process.pid });
    if (req.method === "POST" && url.pathname === "/api/ask") return await handleAsk(req, res);
    if (req.method === "POST" && url.pathname === "/api/key") return await handleKey(req, res);
    if (url.pathname === "/api/notes") return await handleNotes(req, res, url);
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

server.on("error", (err) => {
  console.error(
    err.code === "EADDRINUSE"
      ? `Port ${PORT} is already in use. Close the other copy of Webcam Q&A, or set PORT to another number.`
      : err,
  );
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(
    `Webcam Q&A running at http://localhost:${PORT}  (model: ${MODEL}, effort: ${EFFORT}, hands-free check: ${GATE_MODEL})`,
  );
});
