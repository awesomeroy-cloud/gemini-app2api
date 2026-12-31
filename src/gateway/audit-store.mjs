/** Persistent SQLite request/response audit store (zero runtime dependencies, node:sqlite). */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let cachedDatabaseSync = null;
function loadDatabaseSync() {
  if (!cachedDatabaseSync) cachedDatabaseSync = require("node:sqlite").DatabaseSync;
  return cachedDatabaseSync;
}

const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_REPLY_BYTES = 512 * 1024;
const MAX_RENDERED_PROMPT_BYTES = 256 * 1024;
const MAX_TOOL_CALLS_BYTES = 256 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const PREVIEW_MAX_CHARS = 200;
const DEFAULT_RETENTION_DAYS = 30;
const MAX_ROWS = 10000;
const DEFAULT_MAX_MEDIA_BYTES = 200 * 1024 * 1024;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const MIME_TO_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "video/mp4": "mp4",
};
const EXT_TO_MIME = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
};
const MEDIA_EXTS = ["jpg", "png", "webp", "gif", "jpeg", "mp3", "wav", "mp4"];
const MEDIA_FILE_RE = /^(\d+)\.(jpg|jpeg|png|webp|gif|mp3|wav|mp4)$/;

function parseMaxMediaBytes(overrideBytes) {
  if (Number.isFinite(overrideBytes) && overrideBytes >= 0) return Math.floor(overrideBytes);
  const rawMb = process.env.GATEWAY_AUDIT_MEDIA_MAX_MB;
  if (typeof rawMb === "string" && rawMb.trim() !== "") {
    const mb = Number(rawMb.trim());
    if (Number.isFinite(mb) && mb >= 0) return Math.min(2048, Math.floor(mb)) * 1024 * 1024;
  }
  return DEFAULT_MAX_MEDIA_BYTES;
}

const DATA_URI_RE = /data:((?:(?:image|audio|video|text)\/[a-zA-Z0-9.+_-]+)|application\/(?:pdf|json|xml|vnd\.openxmlformats-officedocument\.[a-zA-Z0-9.+_-]+))(?:;[a-zA-Z0-9=_-]+)*;base64,[A-Za-z0-9+/=_\r\n-]+/g;
const SENSITIVE_HEADERS = new Set(["authorization", "cookie", "set-cookie", "x-csrf-token", "x-api-key", "x-goog-api-key", "proxy-authorization"]);
const LIKE_ESCAPE_RE = /[\\%_]/g;

function escapeLike(str) {
  return str.replace(LIKE_ESCAPE_RE, (ch) => "\\" + ch);
}

function parseAuditEnabled(retentionDays) {
  const rawEnabled = process.env.GATEWAY_AUDIT_ENABLED;
  if (typeof rawEnabled === "string") {
    const norm = rawEnabled.trim().toLowerCase();
    if (norm === "0" || norm === "false" || norm === "off" || norm === "no") return false;
  }
  const rawRetention = retentionDays ?? process.env.GATEWAY_AUDIT_RETENTION_DAYS;
  if (rawRetention === 0 || (typeof rawRetention === "string" && rawRetention.trim() === "0")) return false;
  return true;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_meta (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  req_id          TEXT NOT NULL DEFAULT '',
  ts              INTEGER NOT NULL,
  client_ip       TEXT NOT NULL DEFAULT '',
  method          TEXT NOT NULL DEFAULT '',
  path            TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  served_model    TEXT NOT NULL DEFAULT '',
  stream          INTEGER NOT NULL DEFAULT 0,
  status          INTEGER NOT NULL DEFAULT 0,
  failed          INTEGER NOT NULL DEFAULT 0,
  ttfb_ms         INTEGER NOT NULL DEFAULT 0,
  total_ms        INTEGER NOT NULL DEFAULT 0,
  prompt_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  total_tokens    INTEGER NOT NULL DEFAULT 0,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  account         TEXT NOT NULL DEFAULT '',
  key_fp          TEXT NOT NULL DEFAULT '',
  issue           TEXT NOT NULL DEFAULT '',
  finish_reason   TEXT NOT NULL DEFAULT '',
  request_preview TEXT NOT NULL DEFAULT '',
  reply_preview   TEXT NOT NULL DEFAULT '',
  error_preview   TEXT NOT NULL DEFAULT '',
  user_agent      TEXT NOT NULL DEFAULT '',
  raw_bytes       INTEGER NOT NULL DEFAULT 0,
  raw_truncated   INTEGER NOT NULL DEFAULT 0,
  first_data_ms   INTEGER NOT NULL DEFAULT 0,
  chunks          INTEGER NOT NULL DEFAULT 0,
  frames          INTEGER NOT NULL DEFAULT 0,
  thinking_level  INTEGER NOT NULL DEFAULT -1
);
CREATE INDEX IF NOT EXISTS idx_audit_meta_ts ON audit_meta(ts);
CREATE INDEX IF NOT EXISTS idx_audit_meta_status ON audit_meta(status);
CREATE INDEX IF NOT EXISTS idx_audit_meta_model ON audit_meta(model);
CREATE INDEX IF NOT EXISTS idx_audit_meta_account ON audit_meta(account);
CREATE INDEX IF NOT EXISTS idx_audit_meta_issue ON audit_meta(issue);
CREATE INDEX IF NOT EXISTS idx_audit_meta_path ON audit_meta(path);

CREATE TABLE IF NOT EXISTS audit_body (
  id              INTEGER PRIMARY KEY,
  request_body    TEXT NOT NULL DEFAULT '',
  reply           TEXT NOT NULL DEFAULT '',
  tool_calls      TEXT NOT NULL DEFAULT '',
  error           TEXT NOT NULL DEFAULT '',
  params          TEXT NOT NULL DEFAULT '',
  req_headers     TEXT NOT NULL DEFAULT '',
  res_headers     TEXT NOT NULL DEFAULT '',
  rendered_prompt TEXT NOT NULL DEFAULT '',
  annotations     TEXT NOT NULL DEFAULT '',
  failover_chain  TEXT NOT NULL DEFAULT '',
  native_evidence TEXT NOT NULL DEFAULT ''
);
`;

function truncateUtf8(str, maxBytes) {
  if (typeof str !== "string" || !str) return { text: "", truncated: false, bytes: 0 };
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return { text: str, truncated: false, bytes: buf.length };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true, bytes: buf.length };
}

function previewText(str, maxChars = PREVIEW_MAX_CHARS) {
  if (typeof str !== "string" || !str) return "";
  const cleaned = str.replace(DATA_URI_RE, (_, mime) => `[${mime}]`).replace(/\s+/g, " ").trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) + "…" : cleaned;
}

export function sanitizeBase64(str) {
  if (typeof str !== "string" || !str) return "";
  return str.replace(DATA_URI_RE, (match, mime) => `[media:${mime} ${match.length} chars redacted]`);
}

function stringifySanitizedBody(body) {
  if (!body) return "";
  return JSON.stringify(body, function replacer(key, value) {
    if (typeof value !== "string") return value;
    if (
      (key === "file_data" || key === "b64_json" || key === "blob") &&
      value.length > 64
    ) {
      if (value.includes("data:") && value.includes(";base64,")) return sanitizeBase64(value);
      const hint = String(this?.mime_type || this?.mimeType || this?.media_type || (key === "file_data" ? "application/pdf" : "binary")).toLowerCase();
      return `[media:${hint} ${value.length} chars redacted]`;
    }
    if (
      key === "data" &&
      value.length > 64 &&
      this &&
      typeof this === "object" &&
      (typeof this.format === "string" || typeof this.mime_type === "string" || typeof this.mimeType === "string" || typeof this.media_type === "string" || this.type === "input_audio" || this.type === "audio")
    ) {
      if (value.includes("data:") && value.includes(";base64,")) return sanitizeBase64(value);
      const fmt = (this.format || this.mime_type || this.mimeType || this.media_type || "binary").toLowerCase();
      const mime = fmt.includes("/") ? fmt : `audio/${fmt}`;
      return `[media:${mime} ${value.length} chars redacted]`;
    }
    if (value.length > 64 && value.includes("data:") && value.includes(";base64,")) {
      return sanitizeBase64(value);
    }
    return value;
  });
}

function clipStringUtf8(str, maxBytes) {
  if (typeof str !== "string" || !str) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  if (maxBytes < 128) return truncateUtf8(str, maxBytes).text;
  const markerBudget = 48;
  const usable = Math.max(64, maxBytes - markerBudget);
  const headBytes = Math.floor(usable * 0.75);
  const tailBytes = Math.max(16, usable - headBytes);
  let headEnd = headBytes;
  while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) headEnd--;
  let tailStart = Math.max(headEnd, buf.length - tailBytes);
  while (tailStart < buf.length && (buf[tailStart] & 0xc0) === 0x80) tailStart++;
  const head = buf.subarray(0, headEnd).toString("utf8");
  const tail = buf.subarray(tailStart).toString("utf8");
  const omitted = Math.max(0, str.length - head.length - tail.length);
  return `${head}\n…[truncated ${omitted} chars]…\n${tail}`;
}

function compactJsonValue(val, maxStrBytes, depth = 0) {
  if (typeof val === "string") return clipStringUtf8(val, maxStrBytes);
  if (!val || typeof val !== "object") return val;
  if (depth >= 6) return "[nested value omitted]";
  if (Array.isArray(val)) {
    const limit = Math.min(val.length, 64);
    const perItem = limit > 1 ? Math.max(256, Math.floor(maxStrBytes / Math.min(limit, 4))) : maxStrBytes;
    const arr = [];
    for (let i = 0; i < limit; i++) arr.push(compactJsonValue(val[i], perItem, depth + 1));
    if (val.length > limit) arr.push(`[audit: omitted ${val.length - limit} array items]`);
    return arr;
  }
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = compactJsonValue(v, maxStrBytes, depth + 1);
  }
  return out;
}

function buildCompactedRequestBody(parsed, origBytes, maxBytes, { instructionsCap, toolsCap, headCap, itemStrCap, extraFieldCap }) {
  const out = {};
  const special = new Set(["messages", "input", "contents", "tools", "instructions", "system", "systemInstruction", "system_instruction", "prompt"]);
  for (const [k, v] of Object.entries(parsed)) {
    if (special.has(k)) continue;
    let size = 0;
    try { size = Buffer.byteLength(JSON.stringify(v), "utf8"); } catch { continue; }
    if (size <= extraFieldCap) out[k] = v;
    else out[k] = compactJsonValue(v, Math.max(256, Math.floor(extraFieldCap / 2)));
  }
  if (typeof parsed.instructions === "string") {
    out.instructions = clipStringUtf8(parsed.instructions, instructionsCap);
  }
  if (parsed.system !== undefined) {
    out.system = typeof parsed.system === "string"
      ? clipStringUtf8(parsed.system, instructionsCap)
      : compactJsonValue(parsed.system, Math.max(512, Math.floor(instructionsCap / 2)));
  }
  for (const sysKey of ["systemInstruction", "system_instruction"]) {
    if (parsed[sysKey] !== undefined) {
      out[sysKey] = compactJsonValue(parsed[sysKey], Math.max(512, Math.floor(instructionsCap / 2)));
    }
  }
  if (typeof parsed.prompt === "string") {
    out.prompt = clipStringUtf8(parsed.prompt, Math.max(instructionsCap, Math.floor(maxBytes * 0.5)));
  }
  let toolsSummarized = 0;
  if (Array.isArray(parsed.tools)) {
    const rawToolsBytes = Buffer.byteLength(JSON.stringify(parsed.tools), "utf8");
    if (rawToolsBytes <= toolsCap) {
      out.tools = parsed.tools;
    } else {
      toolsSummarized = parsed.tools.length;
      const slim = parsed.tools.map((t) => {
        const name = t?.name || t?.function?.name || t?.type || "tool";
        const desc = typeof t?.description === "string" ? t.description : (typeof t?.function?.description === "string" ? t.function.description : "");
        return { type: t?.type || "function", name, ...(desc ? { description: clipStringUtf8(desc, 160) } : {}) };
      });
      if (Buffer.byteLength(JSON.stringify(slim), "utf8") <= toolsCap) {
        out.tools = slim;
      } else {
        out.tools = parsed.tools.slice(0, 80).map((t) => t?.name || t?.function?.name || t?.type || "tool");
      }
    }
  }
  const listKey = Array.isArray(parsed.messages) ? "messages" : Array.isArray(parsed.input) ? "input" : Array.isArray(parsed.contents) ? "contents" : null;
  let totalItems = 0;
  let keptItems = 0;
  let omittedItems = 0;
  if (listKey) {
    const list = parsed[listKey];
    totalItems = list.length;
    const baseBytes = Buffer.byteLength(JSON.stringify(out), "utf8");
    const remaining = Math.max(4096, maxBytes - baseBytes - 1024);
    const headBudget = Math.min(headCap, Math.floor(remaining * 0.25));
    const head = [];
    let headBytes = 0;
    let headIdx = 0;
    while (headIdx < list.length) {
      const item = list[headIdx];
      const role = item?.role;
      if (role !== "system" && role !== "developer") break;
      const compacted = compactJsonValue(item, Math.min(itemStrCap, headBudget));
      const b = Buffer.byteLength(JSON.stringify(compacted), "utf8") + 1;
      if (headBytes + b > headBudget) break;
      head.push(compacted);
      headBytes += b;
      headIdx++;
    }
    const tailBudget = Math.max(2048, remaining - headBytes - 256);
    const tail = [];
    let tailBytes = 0;
    for (let i = list.length - 1; i >= headIdx; i--) {
      let compacted = compactJsonValue(list[i], itemStrCap);
      let b = Buffer.byteLength(JSON.stringify(compacted), "utf8") + 1;
      if (tail.length === 0 && b > tailBudget) {
        compacted = compactJsonValue(list[i], Math.max(512, Math.floor(tailBudget * 0.6)));
        b = Buffer.byteLength(JSON.stringify(compacted), "utf8") + 1;
      }
      if (tailBytes + b > tailBudget) break;
      tail.push(compacted);
      tailBytes += b;
    }
    tail.reverse();
    keptItems = head.length + tail.length;
    omittedItems = Math.max(0, totalItems - keptItems);
    const marker = omittedItems > 0
      ? (listKey === "messages"
        ? { role: "system", content: `[audit: omitted ${omittedItems} of ${totalItems} earlier messages to keep valid JSON within ${Math.round(maxBytes / 1024)} KiB]` }
        : listKey === "contents"
          ? { role: "user", parts: [{ text: `[audit: omitted ${omittedItems} of ${totalItems} earlier contents to keep valid JSON within ${Math.round(maxBytes / 1024)} KiB]` }] }
          : { type: "message", role: "system", content: `[audit: omitted ${omittedItems} of ${totalItems} earlier input items to keep valid JSON within ${Math.round(maxBytes / 1024)} KiB]` })
      : null;
    out[listKey] = [...head, ...(marker ? [marker] : []), ...tail];
  } else if (typeof parsed.input === "string") {
    const baseBytes = Buffer.byteLength(JSON.stringify(out), "utf8");
    const remaining = Math.max(2048, maxBytes - baseBytes - 1024);
    out.input = clipStringUtf8(parsed.input, remaining);
  }
  out._audit_compacted = {
    original_bytes: origBytes,
    max_bytes: maxBytes,
    ...(listKey ? { total_items: totalItems, kept_items: keptItems, omitted_items: omittedItems } : {}),
    ...(toolsSummarized ? { tools_summarized: toolsSummarized } : {}),
  };
  return JSON.stringify(out);
}

function capRequestBodyJson(rawJson, maxBytes) {
  if (typeof rawJson !== "string" || !rawJson) return { text: "", truncated: false, bytes: 0 };
  const origBytes = Buffer.byteLength(rawJson, "utf8");
  if (origBytes <= maxBytes) return { text: rawJson, truncated: false, bytes: origBytes };
  try {
    const parsed = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const pass1 = buildCompactedRequestBody(parsed, origBytes, maxBytes, {
        instructionsCap: 24 * 1024,
        toolsCap: 24 * 1024,
        headCap: 24 * 1024,
        itemStrCap: 24 * 1024,
        extraFieldCap: 8 * 1024,
      });
      if (Buffer.byteLength(pass1, "utf8") <= maxBytes) {
        return { text: pass1, truncated: true, bytes: origBytes };
      }
      const pass2 = buildCompactedRequestBody(parsed, origBytes, maxBytes, {
        instructionsCap: 4 * 1024,
        toolsCap: 2 * 1024,
        headCap: 4 * 1024,
        itemStrCap: 2 * 1024,
        extraFieldCap: 1024,
      });
      if (Buffer.byteLength(pass2, "utf8") <= maxBytes) {
        return { text: pass2, truncated: true, bytes: origBytes };
      }
      const fallback = JSON.stringify({
        ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
        _audit_compacted: { original_bytes: origBytes, max_bytes: maxBytes, fallback: true },
        preview: extractRequestPreview(parsed),
      });
      if (Buffer.byteLength(fallback, "utf8") <= maxBytes) {
        return { text: fallback, truncated: true, bytes: origBytes };
      }
    }
  } catch {}
  return truncateUtf8(rawJson, maxBytes);
}

export function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (SENSITIVE_HEADERS.has(key)) out[key] = "[REDACTED]";
    else if (typeof v === "string") out[key] = v.slice(0, 512);
    else if (typeof v === "number") out[key] = String(v);
    else if (Array.isArray(v)) out[key] = v.map((s) => String(s).slice(0, 512)).join(", ");
  }
  return out;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") parts.push(item);
    else if (typeof item?.text === "string") parts.push(item.text);
    else if (item?.type === "image_url" || item?.type === "input_image" || item?.type === "image") parts.push("[image]");
    else if (item?.type === "document") parts.push("[document]");
    else if (item?.type === "file" || item?.type === "input_file") {
      const rawName = typeof item?.file?.filename === "string" && item.file.filename.trim()
        ? item.file.filename.trim()
        : (typeof item?.filename === "string" ? item.filename.trim() : "");
      parts.push(rawName ? `[file:${rawName.slice(0, 64)}]` : "[file]");
    } else if (item?.type === "tool_result") {
      const nested = textFromContent(item.content);
      if (nested) parts.push(nested);
    } else if (item?.inlineData || item?.inline_data) {
      const inline = item.inlineData || item.inline_data;
      const mime = String(inline?.mimeType || inline?.mime_type || "media").toLowerCase();
      parts.push(`[${mime}]`);
    } else if (item?.type === "input_audio" || item?.type === "audio") {
      const fmt = item?.input_audio?.format || item?.format || "";
      parts.push(fmt ? `[audio:${String(fmt).toLowerCase()}]` : "[audio]");
    } else if (item?.type === "video_url" || item?.type === "input_video" || item?.type === "video") {
      parts.push("[video]");
    }
  }
  return parts.join(" ");
}

export function extractRequestPreview(body) {
  if (!body || typeof body !== "object") return "";
  if (Array.isArray(body.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const m = body.messages[i];
      if (m?.role === "user") {
        const text = previewText(textFromContent(m.content));
        if (text) return text;
      }
    }
    const last = body.messages[body.messages.length - 1];
    if (last) return previewText(textFromContent(last.content));
  }
  if (typeof body.input === "string") return previewText(body.input);
  if (Array.isArray(body.input)) {
    for (let i = body.input.length - 1; i >= 0; i--) {
      const item = body.input[i];
      if (item?.role === "user") {
        const text = previewText(textFromContent(item.content));
        if (text) return text;
      }
      if (typeof item?.text === "string") {
        const text = previewText(item.text);
        if (text) return text;
      }
    }
  }
  if (Array.isArray(body.contents)) {
    for (let i = body.contents.length - 1; i >= 0; i--) {
      const c = body.contents[i];
      if (!c?.role || c.role === "user") {
        const text = previewText(textFromContent(c?.parts));
        if (text) return text;
      }
    }
    const last = body.contents[body.contents.length - 1];
    if (last) return previewText(textFromContent(last.parts));
  }
  if (typeof body.prompt === "string") return previewText(body.prompt);
  return "";
}

function isTrustedProxyPeer(remoteAddress) {
  const rawTrust = process.env.GATEWAY_TRUST_PROXY;
  if (typeof rawTrust === "string" && rawTrust.trim()) {
    const norm = rawTrust.trim().toLowerCase();
    if (norm === "0" || norm === "false" || norm === "off" || norm === "no") return false;
    if (norm === "1" || norm === "true" || norm === "on" || norm === "yes") return true;
  }
  if (!remoteAddress) return true;
  const ip = remoteAddress.replace(/^::ffff:/, "");
  if (ip === "127.0.0.1" || ip === "::1" || ip === "localhost") return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
  if (/^(fc|fd|fe80:)/i.test(ip)) return true;
  return false;
}

export function extractClientIp(req) {
  const addr = typeof req?.socket?.remoteAddress === "string" ? req.socket.remoteAddress : "";
  if (isTrustedProxyPeer(addr)) {
    const real = req?.headers?.["x-real-ip"];
    if (typeof real === "string" && real.trim()) return real.trim().slice(0, 64);
    const fwd = req?.headers?.["x-forwarded-for"];
    if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim().slice(0, 64);
  }
  return addr ? addr.replace(/^::ffff:/, "").slice(0, 64) : "";
}

export class AuditStore {
  constructor(directory, { retentionDays, maxRows = MAX_ROWS, maxMediaBytes, enabled } = {}) {
    this.enabled = typeof enabled === "boolean" ? enabled : parseAuditEnabled(retentionDays);
    const parsedRetention = Number(retentionDays ?? process.env.GATEWAY_AUDIT_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS);
    this.retentionDays = !this.enabled
      ? 0
      : (Number.isFinite(parsedRetention) && parsedRetention > 0 ? Math.min(365, Math.floor(parsedRetention)) : DEFAULT_RETENTION_DAYS);
    this.maxRows = maxRows;
    this.maxMediaBytes = parseMaxMediaBytes(maxMediaBytes);
    this.directory = directory;
    this.dbPath = directory ? path.join(directory, "audit.db") : ":memory:";
    this.mediaDir = directory ? path.join(directory, "audit-media") : null;
    this._memMedia = directory ? null : new Map();
    this.db = null;
    this._stmts = null;
    this._openWarned = false;
    this.pruneTimer = null;
    if (this.enabled && (!directory || fs.existsSync(this.dbPath))) {
      this._open();
    }
  }

  _chmodDbFiles() {
    if (!this.directory) return;
    for (const suffix of ["", "-wal", "-shm"]) {
      const target = this.dbPath + suffix;
      if (fs.existsSync(target)) {
        try { fs.chmodSync(target, 0o600); } catch {}
      }
    }
  }

  _open() {
    if (!this.enabled) return null;
    if (this.db) return this.db;
    try {
      if (this.directory) fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const DatabaseSync = loadDatabaseSync();
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
      this.db.exec(SCHEMA);
      this._migrate();
      this._prepareStatements();
      this._chmodDbFiles();
      this.prune();
      if (!this.pruneTimer) {
        this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
        this.pruneTimer.unref();
      }
    } catch (err) {
      this.db = null;
      this._stmts = null;
      if (!this._openWarned) {
        this._openWarned = true;
        console.warn(`[audit-store] failed to open SQLite database (${this.dbPath}): ${err?.message || err}`);
      }
    }
    return this.db;
  }

  _prepareStatements() {
    if (!this.db) return;
    this._stmts = {
      insertMeta: this.db.prepare(`
        INSERT INTO audit_meta (
          req_id, ts, client_ip, method, path, model, served_model, stream, status, failed,
          ttfb_ms, total_ms, prompt_tokens, output_tokens, total_tokens, tool_call_count,
          attempts, account, key_fp, issue, finish_reason, request_preview, reply_preview,
          error_preview, user_agent, raw_bytes, raw_truncated,
          first_data_ms, chunks, frames, thinking_level
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?
        )
      `),
      insertBody: this.db.prepare(`
        INSERT INTO audit_body (
          id, request_body, reply, tool_calls, error, params, req_headers,
          res_headers, rendered_prompt, annotations, failover_chain, native_evidence
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getMeta: this.db.prepare("SELECT * FROM audit_meta WHERE id = ?"),
      getBody: this.db.prepare("SELECT * FROM audit_body WHERE id = ?"),
      deleteBody: this.db.prepare("DELETE FROM audit_body WHERE id = ?"),
      deleteMeta: this.db.prepare("DELETE FROM audit_meta WHERE id = ?"),
      countAll: this.db.prepare("SELECT COUNT(*) AS c FROM audit_meta"),
    };
  }

  _migrate() {
    if (!this.db) return;
    const ensureColumns = (table, cols) => {
      const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
      for (const [name, ddl] of cols) {
        if (!existing.has(name)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
        }
      }
    };
    ensureColumns("audit_meta", [
      ["first_data_ms", "INTEGER NOT NULL DEFAULT 0"],
      ["chunks", "INTEGER NOT NULL DEFAULT 0"],
      ["frames", "INTEGER NOT NULL DEFAULT 0"],
      ["thinking_level", "INTEGER NOT NULL DEFAULT -1"],
    ]);
    ensureColumns("audit_body", [
      ["res_headers", "TEXT NOT NULL DEFAULT ''"],
      ["rendered_prompt", "TEXT NOT NULL DEFAULT ''"],
      ["annotations", "TEXT NOT NULL DEFAULT ''"],
      ["failover_chain", "TEXT NOT NULL DEFAULT ''"],
      ["native_evidence", "TEXT NOT NULL DEFAULT ''"],
    ]);
  }

  record(entry) {
    if (!this._open()) return null;
    try {
      const ts = Number.isFinite(entry.ts) ? Math.floor(entry.ts) : Date.now();
      let reqJson = "";
      try { reqJson = entry.requestBody ? stringifySanitizedBody(entry.requestBody) : ""; } catch { reqJson = ""; }
      const reqCap = capRequestBodyJson(reqJson, MAX_REQUEST_BODY_BYTES);
      const replyStr = typeof entry.reply === "string" ? entry.reply : "";
      const replyCap = truncateUtf8(replyStr, MAX_REPLY_BYTES);
      const renderedPromptStr = typeof entry.renderedPrompt === "string" ? sanitizeBase64(entry.renderedPrompt) : "";
      const renderedPromptCap = truncateUtf8(renderedPromptStr, MAX_RENDERED_PROMPT_BYTES);
      let toolsJson = "";
      try { toolsJson = Array.isArray(entry.toolCalls) && entry.toolCalls.length ? JSON.stringify(entry.toolCalls) : ""; } catch { toolsJson = ""; }
      const toolsCap = truncateUtf8(toolsJson, MAX_TOOL_CALLS_BYTES);
      let errJson = "";
      try { errJson = entry.error ? (typeof entry.error === "string" ? entry.error : JSON.stringify(entry.error)) : ""; } catch { errJson = ""; }
      const errCap = truncateUtf8(errJson, MAX_ERROR_BYTES);
      let paramsJson = "";
      try { paramsJson = entry.params ? stringifySanitizedBody(entry.params) : ""; } catch { paramsJson = ""; }
      let headersJson = "";
      try { headersJson = entry.reqHeaders ? JSON.stringify(sanitizeHeaders(entry.reqHeaders)) : ""; } catch { headersJson = ""; }
      let resHeadersJson = "";
      try { resHeadersJson = entry.resHeaders && Object.keys(entry.resHeaders).length ? JSON.stringify(sanitizeHeaders(entry.resHeaders)) : ""; } catch { resHeadersJson = ""; }
      const resHeadersCap = truncateUtf8(resHeadersJson, MAX_ERROR_BYTES);
      let annotationsJson = "";
      try { annotationsJson = entry.annotations ? JSON.stringify(entry.annotations) : ""; } catch { annotationsJson = ""; }
      const annotationsCap = truncateUtf8(annotationsJson, MAX_TOOL_CALLS_BYTES);
      let failoverChainJson = "";
      try { failoverChainJson = Array.isArray(entry.failoverChain) && entry.failoverChain.length ? JSON.stringify(entry.failoverChain) : ""; } catch { failoverChainJson = ""; }
      const failoverChainCap = truncateUtf8(failoverChainJson, MAX_ERROR_BYTES);
      let nativeEvidenceJson = "";
      try { nativeEvidenceJson = entry.nativeEvidence ? JSON.stringify(entry.nativeEvidence) : ""; } catch { nativeEvidenceJson = ""; }
      const nativeEvidenceCap = truncateUtf8(nativeEvidenceJson, MAX_ERROR_BYTES);

      const reqPreview = entry.requestPreview || extractRequestPreview(entry.requestBody);
      let replyPreview = previewText(replyStr);
      if (!replyPreview && Array.isArray(entry.toolCalls) && entry.toolCalls.length) {
        const names = entry.toolCalls.map((c) => c?.name || c?.function?.name || "tool").slice(0, 5).join(", ");
        replyPreview = `[tool_calls: ${names}]`;
      }
      const rawErrorPreview = entry.errorCode || (typeof entry.error === "string" ? entry.error : entry.error?.code || entry.error?.message || "");
      const reportReason = entry.error && typeof entry.error === "object" && typeof entry.error.native_tool_report_reason === "string"
        ? entry.error.native_tool_report_reason
        : "";
      const errorPreview = previewText(reportReason && rawErrorPreview && !rawErrorPreview.includes(reportReason) ? `${rawErrorPreview} (${reportReason})` : rawErrorPreview);
      const rawBytes = reqCap.bytes + replyCap.bytes + renderedPromptCap.bytes + toolsCap.bytes + errCap.bytes + annotationsCap.bytes + failoverChainCap.bytes + nativeEvidenceCap.bytes;
      const rawTruncated = reqCap.truncated || replyCap.truncated || renderedPromptCap.truncated || toolsCap.truncated || errCap.truncated || resHeadersCap.truncated || annotationsCap.truncated || failoverChainCap.truncated || nativeEvidenceCap.truncated ? 1 : 0;
      const thinkingLevel = Number.isSafeInteger(entry.thinkingLevel) ? entry.thinkingLevel : -1;

      this.db.exec("BEGIN");
      try {
        const info = this._stmts.insertMeta.run(
          String(entry.reqId || ""),
          ts,
          String(entry.clientIp || ""),
          String(entry.method || "POST"),
          String(entry.path || ""),
          String(entry.model || ""),
          String(entry.servedModel || ""),
          entry.stream ? 1 : 0,
          Number(entry.status || 0),
          entry.failed ? 1 : 0,
          Math.max(0, Math.floor(Number(entry.ttfbMs || 0))),
          Math.max(0, Math.floor(Number(entry.totalMs || 0))),
          Math.max(0, Math.floor(Number(entry.promptTokens || 0))),
          Math.max(0, Math.floor(Number(entry.outputTokens || 0))),
          Math.max(0, Math.floor(Number(entry.totalTokens || 0))),
          Math.max(0, Math.floor(Number(entry.toolCallCount || 0))),
          Math.max(0, Math.floor(Number(entry.attempts || 0))),
          String(entry.account || ""),
          String(entry.keyFp || ""),
          String(entry.issue || ""),
          String(entry.finishReason || ""),
          reqPreview,
          replyPreview,
          errorPreview,
          String(entry.userAgent || "").slice(0, 256),
          rawBytes,
          rawTruncated,
          Math.max(0, Math.floor(Number(entry.firstDataMs || 0))),
          Math.max(0, Math.floor(Number(entry.chunks || 0))),
          Math.max(0, Math.floor(Number(entry.frames || 0))),
          thinkingLevel,
        );
        const id = Number(info.lastInsertRowid);
        this._stmts.insertBody.run(
          id, reqCap.text, replyCap.text, toolsCap.text, errCap.text, paramsJson, headersJson,
          resHeadersCap.text, renderedPromptCap.text, annotationsCap.text, failoverChainCap.text, nativeEvidenceCap.text,
        );
        this.db.exec("COMMIT");
        if (entry.media && Buffer.isBuffer(entry.media.data) && entry.media.data.length > 0) {
          this.saveMedia(id, entry.media);
        }
        return id;
      } catch (innerErr) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw innerErr;
      }
    } catch {
      return null;
    }
  }

  sizeBytes() {
    if (!this.directory) return 0;
    let total = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      try { total += fs.statSync(this.dbPath + suffix).size; } catch {}
    }
    return total;
  }

  _listMediaFiles() {
    if (!this.mediaDir) return [];
    try {
      const entries = fs.readdirSync(this.mediaDir);
      const out = [];
      for (const name of entries) {
        const m = MEDIA_FILE_RE.exec(name);
        if (!m) continue;
        const full = path.join(this.mediaDir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) out.push({ id: Number(m[1]), ext: m[2], mimeType: EXT_TO_MIME[m[2]], filePath: full, size: st.size });
        } catch {}
      }
      out.sort((a, b) => a.id - b.id);
      return out;
    } catch {
      return [];
    }
  }

  mediaSizeBytes() {
    if (this._memMedia) {
      let total = 0;
      for (const item of this._memMedia.values()) total += item.data.length;
      return total;
    }
    let total = 0;
    for (const item of this._listMediaFiles()) total += item.size;
    return total;
  }

  saveMedia(id, { data, mimeType } = {}) {
    if (!this.enabled || this.maxMediaBytes <= 0) return false;
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return false;
    if (!Buffer.isBuffer(data) || !data.length || data.length > this.maxMediaBytes) return false;
    const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
    const ext = MIME_TO_EXT[mime];
    if (!ext) return false;
    if (this._memMedia) {
      this._memMedia.set(numId, { data: Buffer.from(data), mimeType: mime, ext });
      this._enforceMediaBudget();
      return true;
    }
    if (!this.mediaDir) return false;
    try {
      fs.mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 });
      const target = path.join(this.mediaDir, `${numId}.${ext}`);
      fs.writeFileSync(target, data, { mode: 0o600 });
      try { fs.chmodSync(target, 0o600); } catch {}
      this._enforceMediaBudget();
      return true;
    } catch {
      return false;
    }
  }

  getMediaMime(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return "";
    if (this._memMedia) return this._memMedia.get(numId)?.mimeType || "";
    if (!this.mediaDir) return "";
    for (const ext of MEDIA_EXTS) {
      if (fs.existsSync(path.join(this.mediaDir, `${numId}.${ext}`))) return EXT_TO_MIME[ext] || "";
    }
    return "";
  }

  hasMedia(id) {
    return Boolean(this.getMediaMime(id));
  }

  getMedia(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return null;
    if (this._memMedia) {
      const item = this._memMedia.get(numId);
      return item ? { data: item.data, mimeType: item.mimeType, ext: item.ext, size: item.data.length } : null;
    }
    if (!this.mediaDir) return null;
    for (const ext of MEDIA_EXTS) {
      const target = path.join(this.mediaDir, `${numId}.${ext}`);
      try {
        if (!fs.existsSync(target)) continue;
        const data = fs.readFileSync(target);
        return { data, mimeType: EXT_TO_MIME[ext], ext, size: data.length };
      } catch {}
    }
    return null;
  }

  _removeMedia(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return;
    if (this._memMedia) { this._memMedia.delete(numId); return; }
    if (!this.mediaDir) return;
    for (const ext of MEDIA_EXTS) {
      try { fs.unlinkSync(path.join(this.mediaDir, `${numId}.${ext}`)); } catch {}
    }
  }

  _clearMedia() {
    if (this._memMedia) { this._memMedia.clear(); return; }
    for (const item of this._listMediaFiles()) {
      try { fs.unlinkSync(item.filePath); } catch {}
    }
  }

  _enforceMediaBudget() {
    if (this.maxMediaBytes <= 0) return;
    if (this._memMedia) {
      const keys = [...this._memMedia.keys()].sort((a, b) => a - b);
      let total = keys.reduce((sum, k) => sum + this._memMedia.get(k).data.length, 0);
      for (const k of keys) {
        if (total <= this.maxMediaBytes) break;
        total -= this._memMedia.get(k).data.length;
        this._memMedia.delete(k);
      }
      return;
    }
    const files = this._listMediaFiles();
    let total = files.reduce((sum, f) => sum + f.size, 0);
    for (const f of files) {
      if (total <= this.maxMediaBytes) break;
      try { fs.unlinkSync(f.filePath); total -= f.size; } catch {}
    }
  }

  _pruneOrphanMedia() {
    if (!this.db) return;
    if (this._memMedia) {
      for (const id of [...this._memMedia.keys()]) {
        if (!this._stmts.getMeta.get(id)) this._memMedia.delete(id);
      }
      this._enforceMediaBudget();
      return;
    }
    for (const f of this._listMediaFiles()) {
      if (!this._stmts.getMeta.get(f.id)) {
        try { fs.unlinkSync(f.filePath); } catch {}
      }
    }
    this._enforceMediaBudget();
  }

  facets() {
    if (!this.db) return { enabled: this.enabled, models: [], accounts: [], issues: [], finishes: [], paths: [], total_count: 0, retention_days: this.retentionDays, size_bytes: 0, media_bytes: 0 };
    const distinct = (col) => this.db.prepare(`SELECT DISTINCT ${col} AS v FROM audit_meta WHERE ${col} != '' ORDER BY ${col}`).all().map((r) => r.v);
    const totalCount = this._stmts.countAll.get()?.c ?? 0;
    return {
      enabled: this.enabled,
      models: distinct("model"),
      accounts: distinct("account"),
      issues: distinct("issue"),
      finishes: distinct("finish_reason"),
      paths: distinct("path"),
      total_count: Number(totalCount),
      retention_days: this.retentionDays,
      size_bytes: this.sizeBytes(),
      media_bytes: this.mediaSizeBytes(),
    };
  }

  list(query = {}) {
    if (!this.db) return { items: [], total: 0, has_more: false, has_older: false, has_newer: false };
    const rawLimit = Number(query.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 50;
    const where = [];
    const args = [];

    const status = String(query.status || "").trim().toLowerCase();
    if (status) {
      if (status === "ok") where.push("status >= 200 AND status < 300 AND ((finish_reason != 'incomplete' AND issue = '') OR issue = 'NATIVE_TURN_TIMEOUT')");
      else if (status === "2xx") where.push("status >= 200 AND status < 300");
      else if (status === "incomplete" || status === "warn" || status === "warning") where.push("status >= 200 AND status < 300 AND issue != 'NATIVE_TURN_TIMEOUT' AND (finish_reason = 'incomplete' OR issue != '' OR failed = 1)");
      else if (status === "4xx") where.push("status >= 400 AND status < 500");
      else if (status === "5xx") where.push("status >= 500");
      else if (status === "failed" || status === "err" || status === "error") where.push("(status >= 400 OR (failed = 1 AND (status < 200 OR status >= 300)))");
      else if (/^\d{3}$/.test(status)) { where.push("status = ?"); args.push(Number(status)); }
    }
    const issue = String(query.issue || "").trim();
    if (issue) {
      if (issue === "any") where.push("issue != '' AND NOT (status >= 200 AND status < 300 AND issue = 'NATIVE_TURN_TIMEOUT')");
      else if (issue === "none") where.push("(issue = '' OR (status >= 200 AND status < 300 AND issue = 'NATIVE_TURN_TIMEOUT'))");
      else { where.push("issue = ?"); args.push(issue); }
    }
    const model = String(query.model || "").trim();
    if (model) { where.push("(model = ? OR served_model = ?)"); args.push(model, model); }
    const account = String(query.account || "").trim();
    if (account) { where.push("account = ?"); args.push(account); }
    const finish = String(query.finish || "").trim();
    if (finish) { where.push("finish_reason = ?"); args.push(finish); }
    const tools = String(query.tools || "").trim().toLowerCase();
    if (tools === "1" || tools === "true") where.push("tool_call_count > 0");
    else if (tools === "0" || tools === "false") where.push("tool_call_count = 0");
    const reqPath = String(query.path || "").trim();
    if (reqPath) { where.push("path LIKE ? ESCAPE '\\'"); args.push(escapeLike(reqPath) + "%"); }
    const q = String(query.q || "").trim();
    if (q) {
      const like = `%${escapeLike(q)}%`;
      where.push("(request_preview LIKE ? ESCAPE '\\' OR reply_preview LIKE ? ESCAPE '\\' OR error_preview LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\' OR served_model LIKE ? ESCAPE '\\' OR issue LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\' OR req_id LIKE ? ESCAPE '\\' OR client_ip LIKE ? ESCAPE '\\' OR account LIKE ? ESCAPE '\\')");
      args.push(like, like, like, like, like, like, like, like, like, like);
    }

    const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM audit_meta ${whereClause}`).get(...args)?.c ?? 0);

    const hasSide = (op, boundaryId) => {
      const sideWhere = [...where, `id ${op} ?`];
      const row = this.db.prepare(`SELECT 1 AS ok FROM audit_meta WHERE ${sideWhere.join(" AND ")} LIMIT 1`).get(...args, boundaryId);
      return Boolean(row);
    };

    const beforeId = Number(query.before_id);
    const afterId = Number(query.after_id);
    if (Number.isInteger(beforeId) && beforeId > 0) {
      const pageWhere = [...where, "id < ?"];
      const rows = this.db.prepare(`SELECT * FROM audit_meta WHERE ${pageWhere.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...args, beforeId, limit + 1);
      const hasOlder = rows.length > limit;
      const sliced = hasOlder ? rows.slice(0, limit) : rows;
      const hasNewer = sliced.length ? hasSide(">", sliced[0].id) : hasSide(">=", beforeId);
      return { items: sliced, total, has_more: hasOlder, has_older: hasOlder, has_newer: hasNewer };
    }
    if (Number.isInteger(afterId) && afterId > 0) {
      const pageWhere = [...where, "id > ?"];
      const rows = this.db.prepare(`SELECT * FROM audit_meta WHERE ${pageWhere.join(" AND ")} ORDER BY id ASC LIMIT ?`).all(...args, afterId, limit + 1);
      const hasNewer = rows.length > limit;
      const sliced = hasNewer ? rows.slice(0, limit) : rows;
      sliced.reverse();
      if (!hasNewer && sliced.length < limit && total > sliced.length) {
        const topRows = this.db.prepare(`SELECT * FROM audit_meta ${whereClause} ORDER BY id DESC LIMIT ?`).all(...args, limit + 1);
        const hasOlder = topRows.length > limit;
        return { items: hasOlder ? topRows.slice(0, limit) : topRows, total, has_more: hasOlder, has_older: hasOlder, has_newer: false };
      }
      const hasOlder = sliced.length ? hasSide("<", sliced[sliced.length - 1].id) : hasSide("<=", afterId);
      return { items: sliced, total, has_more: hasOlder, has_older: hasOlder, has_newer: hasNewer };
    }
    const rows = this.db.prepare(`SELECT * FROM audit_meta ${whereClause} ORDER BY id DESC LIMIT ?`).all(...args, limit + 1);
    const hasOlder = rows.length > limit;
    const sliced = hasOlder ? rows.slice(0, limit) : rows;
    return { items: sliced, total, has_more: hasOlder, has_older: hasOlder, has_newer: false };
  }

  get(id) {
    if (!this.db) return null;
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return null;
    const meta = this._stmts.getMeta.get(numId);
    if (!meta) return null;
    const body = this._stmts.getBody.get(numId) || {};
    const mediaMime = this.getMediaMime(numId);
    return { ...meta, ...body, has_media: Boolean(mediaMime), media_mime: mediaMime };
  }

  remove(id) {
    if (!this.db) return false;
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return false;
    this.db.exec("BEGIN");
    try {
      this._stmts.deleteBody.run(numId);
      const res = this._stmts.deleteMeta.run(numId);
      this.db.exec("COMMIT");
      this._removeMedia(numId);
      return Number(res.changes) > 0;
    } catch {
      try { this.db.exec("ROLLBACK"); } catch {}
      return false;
    }
  }

  clear() {
    if (!this.db) return 0;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM audit_body").run();
      const res = this.db.prepare("DELETE FROM audit_meta").run();
      this.db.exec("COMMIT");
      this._clearMedia();
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
        this._chmodDbFiles();
      } catch {}
      return Number(res.changes);
    } catch {
      try { this.db.exec("ROLLBACK"); } catch {}
      return 0;
    }
  }

  prune() {
    if (!this.db) return;
    try {
      const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
      this.db.exec("BEGIN");
      this.db.prepare("DELETE FROM audit_body WHERE id IN (SELECT id FROM audit_meta WHERE ts < ?)").run(cutoff);
      const byAge = this.db.prepare("DELETE FROM audit_meta WHERE ts < ?").run(cutoff);
      let deleted = Number(byAge.changes || 0);
      const count = Number(this._stmts.countAll.get()?.c ?? 0);
      if (count > this.maxRows) {
        const excess = count - this.maxRows;
        this.db.prepare("DELETE FROM audit_body WHERE id IN (SELECT id FROM audit_meta ORDER BY id ASC LIMIT ?)").run(excess);
        const byCount = this.db.prepare("DELETE FROM audit_meta WHERE id IN (SELECT id FROM audit_meta ORDER BY id ASC LIMIT ?)").run(excess);
        deleted += Number(byCount.changes || 0);
      }
      this.db.exec("COMMIT");
      this._pruneOrphanMedia();
      if (deleted > 0) {
        try { this.db.exec("PRAGMA wal_checkpoint(PASSIVE);"); } catch {}
      }
      this._chmodDbFiles();
    } catch {
      try { this.db.exec("ROLLBACK"); } catch {}
    }
  }

  close() {
    if (this.pruneTimer) { clearInterval(this.pruneTimer); this.pruneTimer = null; }
    this._stmts = null;
    if (this.db) { try { this.db.close(); } catch {} this.db = null; }
  }
}
