// Reference notes: files you add (a ZIP, PDFs, Word, PowerPoint, text, photos) that Claude reads
// before answering. Kept on this computer, and sent to Anthropic's Files API once so each question
// doesn't re-upload them. Only plain text goes inline; PDFs and photos go by file ID.

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { unzipSync, strFromU8 } from "fflate";
import Anthropic, { toFile } from "@anthropic-ai/sdk";

const MAX_FILES = 300;
const MAX_UNZIPPED_BYTES = 400 * 1024 * 1024; // guards against "zip bombs"
const MAX_TEXT_CHARS = 3_000_000; // ~750k tokens; anything bigger can't fit in one request anyway
const IMAGE_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp" };
const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".tex", ".rtf", ".html", ".htm", ".xml", ".srt", ".vtt"]);
const SAVE_AS_PDF = new Set([".doc", ".ppt", ".pages", ".key", ".numbers", ".xls", ".xlsx", ".odt", ".odp", ".epub", ".heic"]);

export class Notes {
  constructor(dir) {
    this.dir = dir;
    this.indexPath = path.join(dir, "index.json");
    this.files = [];
    this.tokens = null; // input tokens the notes add to every question, when known
    this.ready = this.load();
    this.lock = Promise.resolve();
  }

  async load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.indexPath, "utf8"));
      this.files = Array.isArray(saved.files) ? saved.files : [];
      this.tokens = saved.tokens ?? null;
    } catch {
      this.files = [];
    }
  }

  async save() {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = this.indexPath + ".tmp";
    await fs.writeFile(tmp, JSON.stringify({ files: this.files, tokens: this.tokens }, null, 1));
    await fs.rename(tmp, this.indexPath);
  }

  // One change at a time, so two uploads can't overwrite each other's index.
  serial(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  summary() {
    return {
      files: this.files.map(({ id, name, kind, pages, chars }) => ({ id, name, kind, pages, chars })),
      tokens: this.tokens,
    };
  }

  // Adds one uploaded file. ZIPs (and ZIPs inside ZIPs) are opened; returns what was added/skipped.
  add(name, buf, client) {
    return this.serial(async () => {
      await this.ready;
      const added = [], skipped = [];
      const entries = [];
      collect(name, buf, entries, skipped, 0, { bytes: 0 });
      for (const e of entries) {
        if (this.files.length >= MAX_FILES) { skipped.push({ name: e.name, reason: `limit of ${MAX_FILES} files reached` }); continue; }
        let item;
        try {
          item = await this.store(e.name, e.data);
        } catch (err) {
          skipped.push({ name: e.name, reason: err.message || "couldn't be read" });
          continue;
        }
        if (!item) continue;
        if (item.skip) { skipped.push({ name: e.name, reason: item.skip }); continue; }
        // Same file added twice (e.g. the same ZIP again): replace the old copy.
        const dup = this.files.find((f) => f.name === item.name && f.hash === item.hash);
        if (dup) { await this.removeFile(dup, client); this.files = this.files.filter((f) => f !== dup); }
        this.files.push(item);
        added.push(item.name);
      }
      if (added.length) {
        this.tokens = null;
        await this.save();
        await this.prepare(client).catch((err) => console.warn(`[notes] upload deferred: ${err.message}`));
        await this.count(client);
      }
      return { added, skipped };
    });
  }

  async store(name, data) {
    const ext = path.extname(name).toLowerCase();
    const base = path.basename(name);
    const id = crypto.randomBytes(6).toString("hex");
    const hash = crypto.createHash("sha256").update(data).digest("hex").slice(0, 16);
    const rec = { id, name, hash };
    if (ext === ".pdf") {
      if (!data.subarray(0, 1024).includes("%PDF")) return { skip: "not a valid PDF" };
      await this.write(id + ".pdf", data);
      return { ...rec, kind: "pdf", file: id + ".pdf", mime: "application/pdf", pages: countPdfPages(data) };
    }
    if (IMAGE_TYPES[ext]) {
      if (data.length > 30 * 1024 * 1024) return { skip: "photo is over 30 MB" };
      await this.write(id + ext, data);
      return { ...rec, kind: "image", file: id + ext, mime: IMAGE_TYPES[ext] };
    }
    let text;
    if (ext === ".docx") text = docxText(data);
    else if (ext === ".pptx") text = pptxText(data);
    else if (TEXT_EXT.has(ext)) text = plainText(ext, data);
    else if (SAVE_AS_PDF.has(ext)) return { skip: "this format can't be read; save it as a PDF and add that" };
    else return base.startsWith(".") ? null : { skip: "unsupported file type" };
    text = text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!text) return { skip: "no text found in it" };
    if (text.length > MAX_TEXT_CHARS) return { skip: "too much text for one file" };
    await this.write(id + ".txt", Buffer.from(text, "utf8"));
    return { ...rec, kind: "text", file: id + ".txt", chars: text.length };
  }

  async write(file, data) {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(path.join(this.dir, file), data);
  }

  // Deletes the copy on this computer and, when it's still under the current key, the uploaded copy.
  async removeFile(f, client) {
    await fs.rm(path.join(this.dir, f.file), { force: true }).catch(() => {});
    if (f.fileId && client && f.keyTag === keyTag(client))
      await client.files.delete(f.fileId).catch((err) => console.warn(`[notes] couldn't delete uploaded copy: ${err.message}`));
  }

  remove(id, client) {
    return this.serial(async () => {
      await this.ready;
      const keep = [];
      for (const f of this.files) if (id === "all" || f.id === id) await this.removeFile(f, client); else keep.push(f);
      const changed = keep.length !== this.files.length;
      this.files = keep;
      if (changed) {
        this.tokens = this.files.length ? null : 0;
        await this.save();
        if (this.files.length && client) await this.count(client);
      }
      return changed;
    });
  }

  // PDFs and photos are uploaded to Anthropic once per API key. A new key (or a file someone
  // deleted in the Console) just means uploading again from the copy kept here.
  async prepare(client, { force = false } = {}) {
    const tag = keyTag(client);
    let changed = false;
    for (const f of this.files) {
      if (f.kind === "text") continue;
      if (!force && f.fileId && f.keyTag === tag) continue;
      const data = await fs.readFile(path.join(this.dir, f.file));
      const up = await client.files.upload({ file: await toFile(data, path.basename(f.name), { type: f.mime }) });
      f.fileId = up.id;
      f.keyTag = tag;
      changed = true;
    }
    if (changed) await this.save();
  }

  // Content blocks for the start of every question. They are identical from one question to the
  // next, so the API caches them: after the first question they cost about a tenth as much.
  async blocks() {
    const out = [];
    for (const f of this.files) {
      if (f.kind === "text") {
        const data = await fs.readFile(path.join(this.dir, f.file), "utf8");
        out.push({ type: "document", source: { type: "text", media_type: "text/plain", data }, title: f.name, citations: { enabled: true } });
      } else if (f.kind === "pdf") {
        out.push({ type: "document", source: { type: "file", file_id: f.fileId }, title: f.name, citations: { enabled: true } });
      } else {
        out.push({ type: "text", text: `Photo from the notes: ${f.name}` });
        out.push({ type: "image", source: { type: "file", file_id: f.fileId } });
      }
    }
    if (!out.length) return out;
    out.push({ type: "text", text: NOTES_RULES, cache_control: { type: "ephemeral", ttl: "1h" } });
    return out;
  }

  async count(client, model) {
    try {
      const content = await this.blocks();
      if (!content.length) { this.tokens = 0; return; }
      const r = await client.beta.messages.countTokens({
        model: model || this.model,
        messages: [{ role: "user", content: [...content, { type: "text", text: "." }] }],
      });
      this.tokens = r.input_tokens;
    } catch (err) {
      console.warn(`[notes] couldn't count tokens: ${err.message}`);
      this.tokens = null;
    }
    await this.save();
  }
}

const NOTES_RULES = [
  "The documents and photos above are the user's own reference notes for this subject. When you answer:",
  "1. Look in the notes first. If they answer the question, base your answer on them, using their terms and methods.",
  "2. If the notes don't cover it, answer from your own knowledge.",
  "3. End each answer with one line saying where it came from, exactly like one of these:",
  "Source: your notes (file name, page or slide if known)",
  "Source: not in your notes (general knowledge)",
  "4. Never say an answer comes from the notes unless it does. If the notes look wrong, give their answer, then say on the next line what you think is correct and why.",
  "5. If there is no question in the photo, NO_QUESTION still comes first and nothing else is needed.",
].join("\n");

// ---------- reading files ----------

function collect(name, data, out, skipped, depth, budget) {
  if (path.extname(name).toLowerCase() !== ".zip") { out.push({ name, data: Buffer.from(data) }); return; }
  if (depth > 2) { skipped.push({ name, reason: "ZIP nested too deep" }); return; }
  let files;
  try {
    files = unzipSync(data instanceof Uint8Array ? data : new Uint8Array(data), {
      filter: (f) => {
        budget.bytes += f.originalSize;
        if (budget.bytes > MAX_UNZIPPED_BYTES) throw new Error("ZIP is over 400 MB when unzipped");
        return !/(^|\/)(__MACOSX|\.)/.test(f.name) && !f.name.endsWith("/");
      },
    });
  } catch (err) {
    skipped.push({ name, reason: /400 MB/.test(err.message) ? err.message : "couldn't open this ZIP" });
    return;
  }
  const prefix = depth === 0 ? "" : name.replace(/\.zip$/i, "") + "/";
  for (const [inner, bytes] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })))
    collect(prefix + inner, bytes, out, skipped, depth + 1, budget);
}

const decode = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");

function docxText(buf) {
  const z = unzipSync(new Uint8Array(buf), { filter: (f) => /^word\/(document|footnotes|endnotes)\.xml$/.test(f.name) });
  const xml = z["word/document.xml"];
  if (!xml) throw new Error("not a valid Word file");
  const toText = (x) => decode(strFromU8(x)
    .replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n").replace(/<\/w:p>/g, "\n").replace(/<\/w:tc>/g, "\t")
    .replace(/<[^>]+>/g, ""));
  return [toText(xml), z["word/footnotes.xml"] && "Footnotes:\n" + toText(z["word/footnotes.xml"])].filter(Boolean).join("\n\n");
}

function pptxText(buf) {
  const z = unzipSync(new Uint8Array(buf), { filter: (f) => /^ppt\/(slides|notesSlides)\/\w+\.xml$/.test(f.name) });
  const num = (k) => +(/(\d+)\.xml$/.exec(k) || [0, 0])[1];
  const slides = Object.keys(z).filter((k) => k.startsWith("ppt/slides/")).sort((a, b) => num(a) - num(b));
  if (!slides.length) throw new Error("not a valid PowerPoint file");
  const toText = (x) => decode(strFromU8(x).replace(/<\/a:p>/g, "\n").replace(/<a:br\/>/g, "\n").replace(/<[^>]+>/g, "")).trim();
  return slides.map((k) => {
    const n = num(k);
    const notes = z[`ppt/notesSlides/notesSlide${n}.xml`];
    const speaker = notes ? toText(notes).replace(/^\d+$/m, "").trim() : "";
    return `Slide ${n}:\n${toText(z[k])}${speaker ? `\nSpeaker notes: ${speaker}` : ""}`;
  }).join("\n\n");
}

function plainText(ext, buf) {
  let s = Buffer.from(buf).toString("utf8");
  if (ext === ".html" || ext === ".htm" || ext === ".xml")
    s = decode(s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<\/(p|div|li|h\d|tr)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""));
  if (ext === ".rtf") s = s.replace(/\\par[d]?/g, "\n").replace(/\{\\[^{}]*\}|\\[a-z]+-?\d* ?|[{}]/g, "");
  return s;
}

// Best effort, for display only (compressed page trees report 0).
function countPdfPages(buf) {
  const m = Buffer.from(buf).toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g);
  return m ? m.length : null;
}

function keyTag(client) {
  const k = client.apiKey || client.authToken || "";
  return crypto.createHash("sha256").update(String(k)).digest("hex").slice(0, 12);
}

export function isMissingFileError(err) {
  return err instanceof Anthropic.NotFoundError || (err instanceof Anthropic.BadRequestError && /file/i.test(err.message || ""));
}
