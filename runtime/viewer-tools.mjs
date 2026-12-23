#!/usr/bin/env node
// Secure sandboxed workspace file manager & bounded /viewer/exec helpers for CloudDive Viewer Tool Drawer.
// Zero external dependencies; enforces realpath containment against `..` traversal and symlink escape.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { buildPrivilegeDropCommand } from "./desktop-env.mjs";

export const DEFAULT_UPLOAD_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_CLIPBOARD_MAX_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_CLIPBOARD_TIMEOUT_MS = 3_000;
export const PREVIEW_TEXT_MAX_BYTES = 256 * 1024; // 256 KiB
export const PREVIEW_IMAGE_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_VIEWER_EXEC_TIMEOUT_MS = 30_000;
export const MAX_VIEWER_EXEC_TIMEOUT_MS = 120_000;
export const VIEWER_EXEC_MAX_OUTPUT_BYTES = 256 * 1024;
export const MAX_VIEWER_COMMAND_LENGTH = 16 * 1024;
export const MAX_LIST_ENTRIES = 500;
const MULTIPART_OVERHEAD_BYTES = 128 * 1024;

export class ViewerToolError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "ViewerToolError";
    this.statusCode = statusCode;
  }
}

export function isWithinRoot(rootReal, candidateReal) {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isProtectedWorkspaceRelPath(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!norm) return true;
  return norm === ".clouddive" || norm.startsWith(".clouddive/");
}

export function sanitizeSingleEntryName(rawName, label = "name") {
  if (typeof rawName !== "string") {
    throw new ViewerToolError(400, `Missing ${label}.`);
  }
  if (rawName.includes("\0") || /[\x00-\x1f\x7f]/.test(rawName)) {
    throw new ViewerToolError(400, `Invalid ${label}.`);
  }
  const trimmed = rawName.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    throw new ViewerToolError(400, `Invalid ${label}.`);
  }
  if (trimmed.length > 200) {
    throw new ViewerToolError(400, `${label} exceeds maximum length (200 chars).`);
  }
  return trimmed;
}

export function truncateUtf8Buffer(input, maxBytes) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || "");
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (buf.length <= limit) {
    return { text: buf.toString("utf8"), bytes: buf.length, truncated: false };
  }
  let end = limit;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    let start = end - 1;
    while (start > 0 && (buf[start] & 0xc0) === 0x80) start -= 1;
    const lead = buf[start];
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (start + expectedLen > end) {
      end = start;
    }
  }
  const sliced = buf.subarray(0, end);
  return { text: sliced.toString("utf8"), bytes: sliced.length, truncated: true };
}

function getCanonicalRoot(workspaceDir) {
  const displayRoot = resolve(workspaceDir || "/workspace");
  if (!existsSync(displayRoot)) {
    throw new ViewerToolError(404, "Workspace root directory does not exist.");
  }
  const rootReal = realpathSync(displayRoot);
  return { displayRoot, rootReal };
}

export function sanitizeUploadFilename(rawName) {
  if (typeof rawName !== "string") {
    throw new ViewerToolError(400, "Missing upload filename.");
  }
  if (rawName.includes("\0")) {
    throw new ViewerToolError(400, "Invalid filename.");
  }
  // Extract final path segment across POSIX/Windows separators so directory traversal cannot slip in.
  const normalized = rawName.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((s) => s.length > 0);
  const last = segments.length > 0 ? segments[segments.length - 1] : "";
  const cleaned = last.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("/") || cleaned.includes("\\")) {
    throw new ViewerToolError(400, "Invalid upload filename.");
  }
  if (cleaned.length <= 200) return cleaned;
  const dotIdx = cleaned.lastIndexOf(".");
  if (dotIdx > 0 && cleaned.length - dotIdx <= 20) {
    const ext = cleaned.slice(dotIdx);
    return `${cleaned.slice(0, 200 - ext.length)}${ext}`;
  }
  return cleaned.slice(0, 200);
}

/**
 * Resolve a user-supplied path strictly within workspaceDir, preventing `..` traversal
 * and symlink escape via realpath verification.
 */
export async function resolveSafeWorkspacePath(
  workspaceDir,
  rawPath,
  { allowMissingLeaf = false, defaultSubdir = "" } = {},
) {
  const { displayRoot, rootReal } = getCanonicalRoot(workspaceDir);
  const input = rawPath === undefined || rawPath === null ? "" : String(rawPath).trim();
  if (input.includes("\0")) {
    throw new ViewerToolError(400, "Invalid path.");
  }

  let candidate;
  if (!input) {
    candidate = defaultSubdir ? resolve(rootReal, defaultSubdir) : rootReal;
  } else if (input.startsWith("/")) {
    const abs = resolve(input);
    if (isWithinRoot(rootReal, abs)) {
      candidate = abs;
    } else if (isWithinRoot(displayRoot, abs)) {
      const relFromDisplay = relative(displayRoot, abs);
      candidate = relFromDisplay ? resolve(rootReal, relFromDisplay) : rootReal;
    } else {
      throw new ViewerToolError(403, "Path escapes workspace root.");
    }
  } else {
    candidate = resolve(rootReal, input);
  }

  if (!isWithinRoot(rootReal, candidate)) {
    throw new ViewerToolError(403, "Path escapes workspace root.");
  }

  if (!allowMissingLeaf) {
    try {
      await lstat(candidate);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw new ViewerToolError(404, "Path not found.");
      }
      throw new ViewerToolError(400, "Unable to access path.");
    }
    let targetReal;
    try {
      targetReal = await realpath(candidate);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw new ViewerToolError(404, "Target not found.");
      }
      throw new ViewerToolError(400, "Unable to resolve path.");
    }
    if (!isWithinRoot(rootReal, targetReal)) {
      throw new ViewerToolError(403, "Path escapes workspace root via symlink.");
    }
    const relPath = relative(rootReal, targetReal);
    return {
      displayRoot,
      rootReal,
      targetReal,
      relPath,
      displayPath: relPath ? join(displayRoot, relPath) : displayRoot,
    };
  }

  // allowMissingLeaf = true: walk up to nearest existing ancestor and verify realpath containment.
  let probe = candidate;
  while (true) {
    try {
      await lstat(probe);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw new ViewerToolError(400, "Unable to inspect path.");
      }
      if (probe === rootReal) break;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  let ancestorReal;
  try {
    ancestorReal = await realpath(probe);
  } catch {
    throw new ViewerToolError(403, "Unable to resolve parent directory safely.");
  }
  if (!isWithinRoot(rootReal, ancestorReal)) {
    throw new ViewerToolError(403, "Path escapes workspace root via symlink.");
  }

  const tailRel = relative(probe, candidate);
  const targetReal = tailRel ? resolve(ancestorReal, tailRel) : ancestorReal;
  if (!isWithinRoot(rootReal, targetReal)) {
    throw new ViewerToolError(403, "Path escapes workspace root.");
  }
  const relPath = relative(rootReal, targetReal);
  return {
    displayRoot,
    rootReal,
    targetReal,
    relPath,
    displayPath: relPath ? join(displayRoot, relPath) : displayRoot,
  };
}

export async function listWorkspaceDirectory(workspaceDir, rawDir = "") {
  const { displayRoot, rootReal, targetReal, relPath, displayPath } = await resolveSafeWorkspacePath(
    workspaceDir,
    rawDir,
    { allowMissingLeaf: false },
  );
  const dirInfo = await stat(targetReal);
  if (!dirInfo.isDirectory()) {
    throw new ViewerToolError(400, "Target path is not a directory.");
  }

  const dirents = await readdir(targetReal, { withFileTypes: true });
  const entries = [];
  for (const dirent of dirents) {
    const fullPath = join(targetReal, dirent.name);
    let ls;
    try {
      ls = await lstat(fullPath);
    } catch {
      continue;
    }
    let isSymlink = false;
    let info = ls;
    if (ls.isSymbolicLink()) {
      isSymlink = true;
      let resolved;
      try {
        resolved = await realpath(fullPath);
      } catch {
        continue; // Skip broken symlinks
      }
      if (!isWithinRoot(rootReal, resolved)) {
        continue; // Never expose symlinks pointing outside workspace root
      }
      try {
        info = await stat(resolved);
      } catch {
        continue;
      }
    }
    if (!info.isDirectory() && !info.isFile()) continue;
    const entryRel = relPath ? join(relPath, dirent.name) : dirent.name;
    entries.push({
      name: dirent.name,
      path: join(displayRoot, entryRel),
      relPath: entryRel,
      type: info.isDirectory() ? "dir" : "file",
      size: info.isFile() ? info.size : 0,
      mtime: info.mtime.toISOString(),
      isSymlink,
      protected: isProtectedWorkspaceRelPath(entryRel),
    });
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const truncated = entries.length > MAX_LIST_ENTRIES;
  const sliced = truncated ? entries.slice(0, MAX_LIST_ENTRIES) : entries;
  let parent = null;
  if (relPath) {
    const pRel = dirname(relPath);
    parent = pRel === "." ? displayRoot : join(displayRoot, pRel);
  }

  return {
    ok: true,
    root: displayRoot,
    dir: displayPath,
    relDir: relPath,
    parent,
    truncated,
    entries: sliced,
  };
}

export async function prepareDownloadFile(workspaceDir, rawPath) {
  if (!rawPath || !String(rawPath).trim()) {
    throw new ViewerToolError(400, "Pass a file path via ?path=...");
  }
  const { targetReal, relPath, displayPath } = await resolveSafeWorkspacePath(workspaceDir, rawPath, {
    allowMissingLeaf: false,
  });
  const info = await stat(targetReal);
  if (!info.isFile()) {
    throw new ViewerToolError(400, "Target path is not a regular file.");
  }
  const fileName = basename(targetReal);
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_") || "download";
  const utf8Encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return {
    targetReal,
    relPath,
    displayPath,
    name: fileName,
    size: info.size,
    contentDisposition: `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
  };
}

function decodeHeaderFilename(rawHeader) {
  if (typeof rawHeader !== "string" || !rawHeader.trim()) return "";
  try {
    return decodeURIComponent(rawHeader.trim());
  } catch {
    return rawHeader.trim();
  }
}

function extractMultipartBoundary(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(String(contentType || ""));
  return m ? (m[1] || m[2] || "").trim() : "";
}

export function parseMultipartFileUpload(bodyBuf, boundary) {
  if (!boundary) throw new ViewerToolError(400, "Missing multipart boundary.");
  const sep = Buffer.from(`--${boundary}`);
  const crlf2 = Buffer.from("\r\n\r\n");
  let pos = bodyBuf.indexOf(sep);
  if (pos < 0) throw new ViewerToolError(400, "Malformed multipart body.");

  let filePart = null;
  let dirField = "";

  while (pos >= 0) {
    pos += sep.length;
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break; // -- closing boundary
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;
    const nextPos = bodyBuf.indexOf(sep, pos);
    if (nextPos < 0) break;

    let partEnd = nextPos;
    if (partEnd >= 2 && bodyBuf[partEnd - 2] === 0x0d && bodyBuf[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    }
    const headerEnd = bodyBuf.indexOf(crlf2, pos);
    if (headerEnd >= 0 && headerEnd < partEnd) {
      const headerStr = bodyBuf.subarray(pos, headerEnd).toString("utf8");
      const contentBuf = bodyBuf.subarray(headerEnd + 4, partEnd);
      const dispLine = headerStr
        .split("\r\n")
        .find((l) => /^content-disposition:/i.test(l));
      if (dispLine) {
        const nameMatch = /\bname="([^"]+)"/i.exec(dispLine);
        const fnStarMatch = /\bfilename\*=UTF-8''([^;\r\n]+)/i.exec(dispLine);
        const fnMatch = /\bfilename="([^"]*)"/i.exec(dispLine);
        const fieldName = nameMatch ? nameMatch[1] : "";
        let rawFilename = "";
        if (fnStarMatch) {
          try {
            rawFilename = decodeURIComponent(fnStarMatch[1].trim());
          } catch {
            rawFilename = fnStarMatch[1].trim();
          }
        } else if (fnMatch) {
          rawFilename = fnMatch[1];
        }
        if (rawFilename) {
          filePart = { filename: rawFilename, data: contentBuf };
        } else if (fieldName === "dir") {
          dirField = contentBuf.toString("utf8").trim();
        }
      }
    }
    pos = nextPos;
  }

  if (!filePart) {
    throw new ViewerToolError(400, "Multipart form did not contain a file part.");
  }
  return { ...filePart, dir: dirField };
}

async function assertSafeUploadTarget(targetDirReal, safeName) {
  const finalPath = resolve(targetDirReal, safeName);
  if (dirname(finalPath) !== targetDirReal) {
    throw new ViewerToolError(403, "Invalid upload target path.");
  }
  try {
    const existing = await lstat(finalPath);
    if (existing.isSymbolicLink()) {
      throw new ViewerToolError(403, "Refusing to overwrite symlink.");
    }
    if (existing.isDirectory()) {
      throw new ViewerToolError(400, "Target path is a directory.");
    }
  } catch (err) {
    if (err instanceof ViewerToolError) throw err;
    if (err?.code !== "ENOENT") {
      throw new ViewerToolError(400, "Cannot inspect destination path.");
    }
  }
  return finalPath;
}

export async function handleViewerUpload(
  req,
  url,
  workspaceDir,
  { maxBytes = DEFAULT_UPLOAD_MAX_BYTES } = {},
) {
  const limit = Math.max(1024, Number(maxBytes) || DEFAULT_UPLOAD_MAX_BYTES);
  const contentType = String(req.headers["content-type"] || "");
  const isMultipart = /^multipart\/form-data/i.test(contentType);
  const contentLengthHeader = Number(req.headers["content-length"]);
  const maxRequestBytes = isMultipart ? limit + MULTIPART_OVERHEAD_BYTES : limit;
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxRequestBytes) {
    req.resume();
    throw new ViewerToolError(413, `Upload exceeds maximum allowed size (${limit} bytes).`);
  }

  if (isMultipart) {
    const boundary = extractMultipartBoundary(contentType);
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxRequestBytes) {
        throw new ViewerToolError(413, `Upload exceeds maximum allowed size (${limit} bytes).`);
      }
      chunks.push(chunk);
    }
    const bodyBuf = Buffer.concat(chunks, total);
    const parsed = parseMultipartFileUpload(bodyBuf, boundary);
    if (parsed.data.length > limit) {
      throw new ViewerToolError(413, `Upload exceeds maximum allowed size (${limit} bytes).`);
    }
    const safeName = sanitizeUploadFilename(parsed.filename);
    const rawDir = url.searchParams.get("dir") || parsed.dir || "";
    const resolvedDir = await resolveSafeWorkspacePath(workspaceDir, rawDir, {
      allowMissingLeaf: true,
      defaultSubdir: "downloads",
    });
    await mkdir(resolvedDir.targetReal, { recursive: true });
    const verifiedDirReal = await realpath(resolvedDir.targetReal);
    if (!isWithinRoot(resolvedDir.rootReal, verifiedDirReal)) {
      throw new ViewerToolError(403, "Upload directory escapes workspace root.");
    }
    const finalPath = await assertSafeUploadTarget(verifiedDirReal, safeName);
    const tmpPath = join(verifiedDirReal, `.clouddive-up-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
    try {
      await writeFile(tmpPath, parsed.data);
      await assertSafeUploadTarget(verifiedDirReal, safeName);
      await rename(tmpPath, finalPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    const relPath = relative(resolvedDir.rootReal, finalPath);
    return {
      ok: true,
      name: safeName,
      path: join(resolvedDir.displayRoot, relPath),
      relPath,
      dir: resolvedDir.displayPath,
      size: parsed.data.length,
    };
  }

  // Raw binary stream upload (?name=... or X-File-Name header)
  const rawName = url.searchParams.get("name") || decodeHeaderFilename(req.headers["x-file-name"]);
  const safeName = sanitizeUploadFilename(rawName);
  const rawDir = url.searchParams.get("dir") || "";
  const resolvedDir = await resolveSafeWorkspacePath(workspaceDir, rawDir, {
    allowMissingLeaf: true,
    defaultSubdir: "downloads",
  });
  await mkdir(resolvedDir.targetReal, { recursive: true });
  const verifiedDirReal = await realpath(resolvedDir.targetReal);
  if (!isWithinRoot(resolvedDir.rootReal, verifiedDirReal)) {
    throw new ViewerToolError(403, "Upload directory escapes workspace root.");
  }
  const finalPath = await assertSafeUploadTarget(verifiedDirReal, safeName);
  const tmpPath = join(verifiedDirReal, `.clouddive-up-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  const ws = createWriteStream(tmpPath, { flags: "wx" });
  let written = 0;

  try {
    for await (const chunk of req) {
      written += chunk.length;
      if (written > limit) {
        ws.destroy();
        throw new ViewerToolError(413, `Upload exceeds maximum allowed size (${limit} bytes).`);
      }
      if (!ws.write(chunk)) {
        await new Promise((res, rej) => {
          ws.once("drain", res);
          ws.once("error", rej);
        });
      }
    }
    await new Promise((res, rej) => {
      ws.once("finish", res);
      ws.once("error", rej);
      ws.end();
    });
    await assertSafeUploadTarget(verifiedDirReal, safeName);
    await rename(tmpPath, finalPath);
  } catch (err) {
    ws.destroy();
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  const relPath = relative(resolvedDir.rootReal, finalPath);
  return {
    ok: true,
    name: safeName,
    path: join(resolvedDir.displayRoot, relPath),
    relPath,
    dir: resolvedDir.displayPath,
    size: written,
  };
}

export async function normalizeViewerExecRequest(body, workspaceDir) {
  const command = typeof body?.command === "string" ? body.command.trim() : "";
  if (!command) {
    throw new ViewerToolError(400, "Pass a non-empty command.");
  }
  if (command.length > MAX_VIEWER_COMMAND_LENGTH) {
    throw new ViewerToolError(400, `Command exceeds maximum length (${MAX_VIEWER_COMMAND_LENGTH} chars).`);
  }
  const rawTimeout = Number(body?.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(MAX_VIEWER_EXEC_TIMEOUT_MS, Math.max(1000, Math.floor(rawTimeout)))
    : DEFAULT_VIEWER_EXEC_TIMEOUT_MS;

  let targetCwd = resolve(workspaceDir || "/workspace");
  if (typeof body?.cwd === "string" && body.cwd.trim()) {
    const resolved = await resolveSafeWorkspacePath(workspaceDir, body.cwd, { allowMissingLeaf: false });
    const info = await stat(resolved.targetReal);
    if (!info.isDirectory()) {
      throw new ViewerToolError(400, "Working directory is not a directory.");
    }
    targetCwd = resolved.targetReal;
  }

  return { command, cwd: targetCwd, timeoutMs };
}

/**
 * Resolve a workspace entry strictly inside workspaceDir WITHOUT following a final symlink leaf,
 * while verifying via realpath that the parent directory stays inside rootReal.
 */
async function resolveSafeWorkspaceEntryNoFollow(workspaceDir, rawPath) {
  const { displayRoot, rootReal } = getCanonicalRoot(workspaceDir);
  const input = rawPath === undefined || rawPath === null ? "" : String(rawPath).trim();
  if (!input || input.includes("\0")) {
    throw new ViewerToolError(400, "Invalid path.");
  }

  let candidate;
  if (input.startsWith("/")) {
    const abs = resolve(input);
    if (isWithinRoot(rootReal, abs)) {
      candidate = abs;
    } else if (isWithinRoot(displayRoot, abs)) {
      const relFromDisplay = relative(displayRoot, abs);
      candidate = relFromDisplay ? resolve(rootReal, relFromDisplay) : rootReal;
    } else {
      throw new ViewerToolError(403, "Path escapes workspace root.");
    }
  } else {
    candidate = resolve(rootReal, input);
  }

  if (!isWithinRoot(rootReal, candidate)) {
    throw new ViewerToolError(403, "Path escapes workspace root.");
  }

  if (candidate === rootReal) {
    return {
      isRoot: true,
      displayRoot,
      rootReal,
      parentReal: rootReal,
      exactPath: rootReal,
      leafName: "",
      relPath: "",
      displayPath: displayRoot,
    };
  }

  const parentCandidate = dirname(candidate);
  const leafName = basename(candidate);
  try {
    await lstat(parentCandidate);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      throw new ViewerToolError(404, "Parent directory not found.");
    }
    throw new ViewerToolError(400, "Unable to access parent directory.");
  }

  let parentReal;
  try {
    parentReal = await realpath(parentCandidate);
  } catch {
    throw new ViewerToolError(403, "Unable to resolve parent directory safely.");
  }
  if (!isWithinRoot(rootReal, parentReal)) {
    throw new ViewerToolError(403, "Path escapes workspace root via symlink.");
  }
  const parentInfo = await stat(parentReal);
  if (!parentInfo.isDirectory()) {
    throw new ViewerToolError(400, "Parent path is not a directory.");
  }

  const exactPath = resolve(parentReal, leafName);
  if (dirname(exactPath) !== parentReal || !isWithinRoot(rootReal, exactPath)) {
    throw new ViewerToolError(403, "Path escapes workspace root.");
  }
  const relPath = relative(rootReal, exactPath);
  return {
    isRoot: false,
    displayRoot,
    rootReal,
    parentReal,
    exactPath,
    leafName,
    relPath,
    displayPath: relPath ? join(displayRoot, relPath) : displayRoot,
  };
}

export async function createWorkspaceDirectory(workspaceDir, body = {}) {
  let rawDir = typeof body?.dir === "string" ? body.dir.trim() : "";
  let rawName = typeof body?.name === "string" ? body.name : "";

  if (!rawName && typeof body?.path === "string" && body.path.trim()) {
    const rawPath = body.path.trim();
    if (rawPath.includes("\0")) {
      throw new ViewerToolError(400, "Invalid path.");
    }
    const normSegs = rawPath.replace(/\\/g, "/").split("/");
    if (normSegs.includes("..")) {
      throw new ViewerToolError(403, "Path escapes workspace root.");
    }
    const entry = await resolveSafeWorkspaceEntryNoFollow(workspaceDir, rawPath);
    if (entry.isRoot) {
      throw new ViewerToolError(403, "Cannot create workspace root.");
    }
    rawDir = relative(entry.rootReal, entry.parentReal);
    rawName = entry.leafName;
  }

  const safeName = sanitizeSingleEntryName(rawName, "directory name");
  const parent = await resolveSafeWorkspacePath(workspaceDir, rawDir, { allowMissingLeaf: false });
  const parentInfo = await stat(parent.targetReal);
  if (!parentInfo.isDirectory()) {
    throw new ViewerToolError(400, "Parent path is not a directory.");
  }

  const targetPath = resolve(parent.targetReal, safeName);
  if (dirname(targetPath) !== parent.targetReal || !isWithinRoot(parent.rootReal, targetPath)) {
    throw new ViewerToolError(403, "Path escapes workspace root.");
  }
  const newRel = relative(parent.rootReal, targetPath);
  if (isProtectedWorkspaceRelPath(newRel)) {
    throw new ViewerToolError(403, "Refusing to create directory in protected workspace path.");
  }

  try {
    await lstat(targetPath);
    throw new ViewerToolError(409, "A file or directory with that name already exists.");
  } catch (err) {
    if (err instanceof ViewerToolError) throw err;
    if (err?.code !== "ENOENT") {
      throw new ViewerToolError(400, "Unable to inspect target path.");
    }
  }

  await mkdir(targetPath, { recursive: false });
  return {
    ok: true,
    name: safeName,
    path: join(parent.displayRoot, newRel),
    relPath: newRel,
    dir: parent.displayPath,
  };
}

export async function renameWorkspaceEntry(workspaceDir, body = {}) {
  const rawSrc = typeof body?.from === "string" && body.from.trim()
    ? body.from.trim()
    : typeof body?.path === "string"
      ? body.path.trim()
      : "";
  if (!rawSrc) {
    throw new ViewerToolError(400, "Pass source path via 'path' or 'from'.");
  }

  const src = await resolveSafeWorkspaceEntryNoFollow(workspaceDir, rawSrc);
  if (src.isRoot || isProtectedWorkspaceRelPath(src.relPath)) {
    throw new ViewerToolError(403, "Refusing to rename or move protected workspace path.");
  }

  let srcStat;
  try {
    srcStat = await lstat(src.exactPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      throw new ViewerToolError(404, "Source path not found.");
    }
    throw new ViewerToolError(400, "Unable to access source path.");
  }

  if (srcStat.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = await realpath(src.exactPath);
    } catch {
      throw new ViewerToolError(403, "Refusing to rename broken or escaping symlink.");
    }
    if (!isWithinRoot(src.rootReal, realTarget)) {
      throw new ViewerToolError(403, "Refusing to rename symlink pointing outside workspace.");
    }
  }

  const rawTo = typeof body?.to === "string" ? body.to.trim() : "";
  const rawNewName = typeof body?.newName === "string" ? body.newName : "";
  let destPath;
  let destRel;
  let destDisplay;
  let safeDestName;

  if (rawTo) {
    const dst = await resolveSafeWorkspaceEntryNoFollow(workspaceDir, rawTo);
    if (dst.isRoot || isProtectedWorkspaceRelPath(dst.relPath)) {
      throw new ViewerToolError(403, "Refusing to move into protected workspace path.");
    }
    safeDestName = sanitizeSingleEntryName(dst.leafName, "target name");
    destPath = dst.exactPath;
    destRel = dst.relPath;
    destDisplay = dst.displayPath;
  } else if (rawNewName) {
    safeDestName = sanitizeSingleEntryName(rawNewName, "new name");
    destPath = resolve(src.parentReal, safeDestName);
    if (dirname(destPath) !== src.parentReal || !isWithinRoot(src.rootReal, destPath)) {
      throw new ViewerToolError(403, "Destination escapes workspace root.");
    }
    destRel = relative(src.rootReal, destPath);
    if (isProtectedWorkspaceRelPath(destRel)) {
      throw new ViewerToolError(403, "Refusing to rename into protected workspace path.");
    }
    destDisplay = join(src.displayRoot, destRel);
  } else {
    throw new ViewerToolError(400, "Pass 'newName' or 'to' for rename.");
  }

  if (destPath === src.exactPath) {
    throw new ViewerToolError(400, "Source and destination paths are identical.");
  }
  if (srcStat.isDirectory() && isWithinRoot(src.exactPath, destPath)) {
    throw new ViewerToolError(400, "Cannot move a directory into itself.");
  }

  try {
    await lstat(destPath);
    throw new ViewerToolError(409, "Destination path already exists.");
  } catch (err) {
    if (err instanceof ViewerToolError) throw err;
    if (err?.code !== "ENOENT") {
      throw new ViewerToolError(400, "Unable to inspect destination path.");
    }
  }

  await rename(src.exactPath, destPath);
  return {
    ok: true,
    name: safeDestName,
    from: src.displayPath,
    to: destDisplay,
    relFrom: src.relPath,
    relTo: destRel,
  };
}

export async function deleteWorkspaceEntry(workspaceDir, rawPath) {
  if (!rawPath || !String(rawPath).trim()) {
    throw new ViewerToolError(400, "Pass a path via ?path=...");
  }
  const entry = await resolveSafeWorkspaceEntryNoFollow(workspaceDir, rawPath);
  if (entry.isRoot || isProtectedWorkspaceRelPath(entry.relPath)) {
    throw new ViewerToolError(403, "Refusing to delete workspace root or protected .clouddive directory.");
  }

  let ls;
  try {
    ls = await lstat(entry.exactPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      throw new ViewerToolError(404, "Target path not found.");
    }
    throw new ViewerToolError(400, "Unable to access target path.");
  }

  if (ls.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = await realpath(entry.exactPath);
    } catch {
      throw new ViewerToolError(403, "Refusing to delete broken or escaping symlink.");
    }
    if (!isWithinRoot(entry.rootReal, realTarget)) {
      throw new ViewerToolError(403, "Refusing to delete symlink pointing outside workspace.");
    }
    await unlink(entry.exactPath);
    return { ok: true, deleted: entry.displayPath, relPath: entry.relPath, type: "symlink" };
  }

  if (ls.isDirectory()) {
    await rm(entry.exactPath, { recursive: true, force: false });
    return { ok: true, deleted: entry.displayPath, relPath: entry.relPath, type: "dir" };
  }

  await unlink(entry.exactPath);
  return { ok: true, deleted: entry.displayPath, relPath: entry.relPath, type: "file" };
}

const RASTER_IMAGE_EXT_MIME = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
});

function detectSafeRasterMime(header) {
  if (!Buffer.isBuffer(header) || header.length < 4) return null;
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return "image/png";
  }
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "image/jpeg";
  }
  if (header.length >= 6) {
    const sig = header.subarray(0, 6).toString("ascii");
    if (sig === "GIF87a" || sig === "GIF89a") return "image/gif";
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function looksBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen === 0) return false;
  let ctrlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buf[i];
    if (b === 0x00) return true;
    if ((b < 0x09 || (b > 0x0d && b < 0x20)) && b !== 0x1b) {
      ctrlCount += 1;
    }
  }
  return ctrlCount / sampleLen > 0.1;
}

export async function preparePreviewFile(
  workspaceDir,
  rawPath,
  { maxTextBytes = PREVIEW_TEXT_MAX_BYTES, maxImageBytes = PREVIEW_IMAGE_MAX_BYTES } = {},
) {
  if (!rawPath || !String(rawPath).trim()) {
    throw new ViewerToolError(400, "Pass a file path via ?path=...");
  }
  const resolved = await resolveSafeWorkspacePath(workspaceDir, rawPath, { allowMissingLeaf: false });
  const info = await stat(resolved.targetReal);
  if (!info.isFile()) {
    throw new ViewerToolError(400, "Target path is not a regular file.");
  }

  const fileName = basename(resolved.targetReal);
  const ext = extname(fileName).toLowerCase();
  const textLimit = Math.max(1024, Math.floor(Number(maxTextBytes) || PREVIEW_TEXT_MAX_BYTES));
  const imageLimit = Math.max(1024, Math.floor(Number(maxImageBytes) || PREVIEW_IMAGE_MAX_BYTES));

  // Only allow safe raster images (png/jpeg/webp/gif) as binary streams, verified by magic bytes.
  // Also tolerates misnamed raster files (e.g. JPEG saved with .png suffix) while NEVER streaming SVG/HTML.
  const rasterMime = RASTER_IMAGE_EXT_MIME[ext];
  if (rasterMime && info.size > 0) {
    const headerBuf = Buffer.alloc(Math.min(16, info.size));
    const fh = await open(resolved.targetReal, "r");
    try {
      await fh.read(headerBuf, 0, headerBuf.length, 0);
    } finally {
      await fh.close();
    }
    const detectedMime = detectSafeRasterMime(headerBuf);
    if (detectedMime) {
      if (info.size > imageLimit) {
        throw new ViewerToolError(413, `Image exceeds preview size limit (${imageLimit} bytes); download instead.`);
      }
      return {
        kind: "image",
        mime: detectedMime,
        targetReal: resolved.targetReal,
        size: info.size,
        name: fileName,
        path: resolved.displayPath,
        relPath: resolved.relPath,
      };
    }
  }

  const toRead = Math.min(info.size, textLimit + 1);
  const buf = Buffer.alloc(toRead);
  if (toRead > 0) {
    const fh = await open(resolved.targetReal, "r");
    try {
      const { bytesRead } = await fh.read(buf, 0, toRead, 0);
      if (bytesRead < toRead) {
        buf.fill(0, bytesRead);
      }
      const actualBuf = buf.subarray(0, bytesRead);
      if (looksBinaryBuffer(actualBuf)) {
        throw new ViewerToolError(415, "Binary file preview is not supported; download to view.");
      }
      const out = truncateUtf8Buffer(actualBuf, textLimit);
      const mime =
        ext === ".json"
          ? "application/json; charset=utf-8"
          : ext === ".md"
            ? "text/markdown; charset=utf-8"
            : "text/plain; charset=utf-8";
      return {
        kind: "text",
        payload: {
          ok: true,
          kind: "text",
          name: fileName,
          path: resolved.displayPath,
          relPath: resolved.relPath,
          mime,
          content: out.text,
          bytes: out.bytes,
          totalBytes: info.size,
          truncated: out.truncated || info.size > textLimit,
        },
      };
    } finally {
      await fh.close();
    }
  }

  return {
    kind: "text",
    payload: {
      ok: true,
      kind: "text",
      name: fileName,
      path: resolved.displayPath,
      relPath: resolved.relPath,
      mime: "text/plain; charset=utf-8",
      content: "",
      bytes: 0,
      totalBytes: 0,
      truncated: false,
    },
  };
}

const EMPTY_CLIPBOARD_STDERR_RE =
  /target\s+\S+\s+not\s+available|can't\s+convert|no\s+selection|clipboard\s+is\s+empty|selection\s+is\s+empty|no\s+clipboard\s+owner|nothing\s+in/i;

function spawnClipboardRead(bin, args, { env, maxBytes, timeoutMs, privilegeDrop = null }) {
  return new Promise((resolveRun) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun(result);
    };

    const wrapped = buildPrivilegeDropCommand(bin, args, privilegeDrop);
    const child = spawn(wrapped.command, wrapped.args, {
      env: { ...env, ...wrapped.envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outChunks = [];
    let outLen = 0;
    let exceeded = false;
    let stderrText = "";

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish({ timedOut: true, enoent: false, code: null, stdoutBuf: Buffer.alloc(0), stderrText, exceeded });
    }, timeoutMs);

    const capBytes = maxBytes + 4;
    child.stdout.on("data", (chunk) => {
      if (exceeded) return;
      if (outLen + chunk.length > maxBytes) {
        const remain = Math.max(0, capBytes - outLen);
        if (remain > 0) {
          const piece = chunk.subarray(0, remain);
          outChunks.push(piece);
          outLen += piece.length;
        }
        exceeded = true;
        try { child.kill("SIGKILL"); } catch {}
        return;
      }
      outChunks.push(chunk);
      outLen += chunk.length;
    });

    child.stderr.on("data", (chunk) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      finish({
        enoent: err?.code === "ENOENT",
        error: err,
        timedOut: false,
        code: null,
        stdoutBuf: Buffer.alloc(0),
        stderrText: err?.message || String(err),
        exceeded: false,
      });
    });

    child.on("close", (code) => {
      finish({
        enoent: false,
        timedOut: false,
        code,
        stdoutBuf: Buffer.concat(outChunks, outLen),
        stderrText,
        exceeded,
      });
    });
  });
}

function spawnClipboardWrite(bin, args, dataBuf, { env, timeoutMs, privilegeDrop = null }) {
  return new Promise((resolveRun) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stderr?.destroy(); } catch {}
      resolveRun(result);
    };

    const wrapped = buildPrivilegeDropCommand(bin, args, privilegeDrop);
    const child = spawn(wrapped.command, wrapped.args, {
      env: { ...env, ...wrapped.envOverrides },
      stdio: ["pipe", "ignore", "pipe"],
    });

    let stderrText = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish({ timedOut: true, enoent: false, code: null, stderrText });
    }, timeoutMs);

    child.stderr.on("data", (chunk) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.toString("utf8");
      }
    });

    child.stdin.on("error", () => {});

    child.on("error", (err) => {
      finish({
        enoent: err?.code === "ENOENT",
        error: err,
        timedOut: false,
        code: null,
        stderrText: err?.message || String(err),
      });
    });

    // Listen to 'exit' rather than 'close' because xclip -i forks an X11 selection owner
    // daemon and exits 0 immediately; waiting for stdio close could hang if fds linger.
    child.on("exit", (code) => {
      finish({ enoent: false, timedOut: false, code, stderrText });
    });

    child.stdin.end(dataBuf);
  });
}

export async function readX11Clipboard({
  env = process.env,
  display = ":99",
  maxBytes = DEFAULT_CLIPBOARD_MAX_BYTES,
  timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
  xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
  xselBin = process.env.CLOUDDIVE_XSEL_BIN || "xsel",
  privilegeDrop = null,
} = {}) {
  const limit = Math.max(1024, Math.floor(Number(maxBytes) || DEFAULT_CLIPBOARD_MAX_BYTES));
  const timeout = Math.max(250, Math.floor(Number(timeoutMs) || DEFAULT_CLIPBOARD_TIMEOUT_MS));
  const runEnv = { ...env, DISPLAY: display };

  let res = await spawnClipboardRead(xclipBin, ["-o", "-selection", "clipboard"], {
    env: runEnv,
    maxBytes: limit,
    timeoutMs: timeout,
    privilegeDrop,
  });
  if (res.enoent || (privilegeDrop?.active && res.code === 127)) {
    res = await spawnClipboardRead(xselBin, ["--clipboard", "--output"], {
      env: runEnv,
      maxBytes: limit,
      timeoutMs: timeout,
      privilegeDrop,
    });
  }
  if (res.enoent || (privilegeDrop?.active && res.code === 127)) {
    throw new ViewerToolError(503, "Clipboard backend (xclip/xsel) is not available.");
  }
  if (res.timedOut) {
    throw new ViewerToolError(504, "Clipboard read timed out.");
  }
  if (res.exceeded) {
    const out = truncateUtf8Buffer(res.stdoutBuf, limit);
    return { ok: true, text: out.text, bytes: out.bytes, truncated: true };
  }
  if (res.code === 0) {
    const out = truncateUtf8Buffer(res.stdoutBuf, limit);
    return { ok: true, text: out.text, bytes: out.bytes, truncated: out.truncated };
  }
  const errTrim = String(res.stderrText || "").trim();
  if (res.stdoutBuf.length === 0 && (!errTrim || EMPTY_CLIPBOARD_STDERR_RE.test(errTrim))) {
    return { ok: true, text: "", bytes: 0, truncated: false };
  }
  throw new ViewerToolError(503, errTrim || `Clipboard read failed (exit ${res.code}).`);
}

export async function writeX11Clipboard(
  text,
  {
    env = process.env,
    display = ":99",
    maxBytes = DEFAULT_CLIPBOARD_MAX_BYTES,
    timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
    xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
    xselBin = process.env.CLOUDDIVE_XSEL_BIN || "xsel",
    privilegeDrop = null,
  } = {},
) {
  if (typeof text !== "string") {
    throw new ViewerToolError(400, "Pass clipboard content as a string field 'text'.");
  }
  const limit = Math.max(1024, Math.floor(Number(maxBytes) || DEFAULT_CLIPBOARD_MAX_BYTES));
  const timeout = Math.max(250, Math.floor(Number(timeoutMs) || DEFAULT_CLIPBOARD_TIMEOUT_MS));
  const buf = Buffer.from(text, "utf8");
  if (buf.length > limit) {
    throw new ViewerToolError(413, `Clipboard text exceeds maximum allowed size (${limit} bytes).`);
  }
  const runEnv = { ...env, DISPLAY: display };

  let res = await spawnClipboardWrite(xclipBin, ["-i", "-selection", "clipboard"], buf, {
    env: runEnv,
    timeoutMs: timeout,
    privilegeDrop,
  });
  if (res.enoent || (privilegeDrop?.active && res.code === 127)) {
    res = await spawnClipboardWrite(xselBin, ["--clipboard", "--input"], buf, {
      env: runEnv,
      timeoutMs: timeout,
      privilegeDrop,
    });
  }
  if (res.enoent || (privilegeDrop?.active && res.code === 127)) {
    throw new ViewerToolError(503, "Clipboard backend (xclip/xsel) is not available.");
  }
  if (res.timedOut) {
    throw new ViewerToolError(504, "Clipboard write timed out.");
  }
  if (res.code !== 0) {
    throw new ViewerToolError(503, String(res.stderrText || "").trim() || `Clipboard write failed (exit ${res.code}).`);
  }
  return { ok: true, bytes: buf.length };
}

export function hashClipboardText(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 24);
}

export function hashBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  return createHash("sha256").update(b).digest("hex").slice(0, 24);
}

export function normalizeClipboardLineEndings(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

const KNOWN_X11_TARGETS = new Set([
  "TARGETS",
  "TIMESTAMP",
  "SAVE_TARGETS",
  "MULTIPLE",
  "UTF8_STRING",
  "STRING",
  "TEXT",
  "text/plain",
  "text/plain;charset=utf-8",
  "text/html",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const X11_TARGET_LINE_RE = /^[A-Za-z0-9_/.+;=-]{1,120}$/;
const WATCHED_IMAGE_MIMES = Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function parseX11TargetsList(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  if (!lines.every((l) => X11_TARGET_LINE_RE.test(l))) return null;
  if (!lines.some((l) => KNOWN_X11_TARGETS.has(l))) return null;
  return new Set(lines);
}

export async function readX11ClipboardTargets({
  env = process.env,
  display = ":99",
  timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
  xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
  privilegeDrop = null,
} = {}) {
  const timeout = Math.max(250, Math.min(2000, Math.floor(Number(timeoutMs) || DEFAULT_CLIPBOARD_TIMEOUT_MS)));
  const runEnv = { ...env, DISPLAY: display };
  const res = await spawnClipboardRead(xclipBin, ["-o", "-selection", "clipboard", "-t", "TARGETS"], {
    env: runEnv,
    maxBytes: 16 * 1024,
    timeoutMs: timeout,
    privilegeDrop,
  });
  if (res.enoent || res.timedOut || res.code !== 0) {
    return { ok: false, targets: null };
  }
  const targets = parseX11TargetsList(res.stdoutBuf.toString("utf8"));
  return { ok: Boolean(targets), targets };
}

export async function readX11ClipboardTimestamp({
  env = process.env,
  display = ":99",
  timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
  xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
  privilegeDrop = null,
} = {}) {
  const timeout = Math.max(250, Math.min(2000, Math.floor(Number(timeoutMs) || DEFAULT_CLIPBOARD_TIMEOUT_MS)));
  const runEnv = { ...env, DISPLAY: display };
  const res = await spawnClipboardRead(xclipBin, ["-o", "-selection", "clipboard", "-t", "TIMESTAMP"], {
    env: runEnv,
    maxBytes: 128,
    timeoutMs: timeout,
    privilegeDrop,
  });
  if (res.enoent || res.timedOut || res.code !== 0) return null;
  const trimmed = res.stdoutBuf.toString("utf8").trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

export async function readX11ClipboardImage({
  env = process.env,
  display = ":99",
  maxBytes = DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES,
  timeoutMs = 5_000,
  xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
  privilegeDrop = null,
  preferredMime = null,
} = {}) {
  const limit = Math.max(1024, Math.floor(Number(maxBytes) || DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES));
  const timeout = Math.max(500, Math.floor(Number(timeoutMs) || 5_000));
  const runEnv = { ...env, DISPLAY: display };
  const candidates = preferredMime && WATCHED_IMAGE_MIMES.includes(preferredMime)
    ? [preferredMime, ...WATCHED_IMAGE_MIMES.filter((m) => m !== preferredMime)]
    : [...WATCHED_IMAGE_MIMES];

  for (const targetMime of candidates) {
    const res = await spawnClipboardRead(xclipBin, ["-o", "-selection", "clipboard", "-t", targetMime], {
      env: runEnv,
      maxBytes: limit,
      timeoutMs: timeout,
      privilegeDrop,
    });
    if (res.enoent || (privilegeDrop?.active && res.code === 127)) {
      throw new ViewerToolError(503, "Image clipboard backend (xclip) is not available.");
    }
    if (res.timedOut) {
      throw new ViewerToolError(504, "Clipboard image read timed out.");
    }
    if (res.exceeded) {
      throw new ViewerToolError(413, `Clipboard image exceeds maximum allowed size (${limit} bytes).`);
    }
    if (res.code === 0 && res.stdoutBuf.length > 0) {
      const detectedMime = detectSafeRasterMime(res.stdoutBuf);
      if (detectedMime) {
        return {
          ok: true,
          empty: false,
          buffer: res.stdoutBuf,
          mime: detectedMime,
          bytes: res.stdoutBuf.length,
          hash: hashBuffer(res.stdoutBuf),
        };
      }
    }
  }
  return { ok: true, empty: true, buffer: null, mime: null, bytes: 0, hash: "" };
}

export async function writeX11ClipboardImage(
  imageBuf,
  {
    env = process.env,
    display = ":99",
    maxBytes = DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES,
    timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
    xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
    privilegeDrop = null,
  } = {},
) {
  const buf = Buffer.isBuffer(imageBuf) ? imageBuf : Buffer.from(imageBuf || []);
  if (buf.length === 0) {
    throw new ViewerToolError(400, "Empty image payload.");
  }
  const limit = Math.max(1024, Math.floor(Number(maxBytes) || DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES));
  if (buf.length > limit) {
    throw new ViewerToolError(413, `Clipboard image exceeds maximum allowed size (${limit} bytes).`);
  }
  const mime = detectSafeRasterMime(buf);
  if (!mime) {
    throw new ViewerToolError(415, "Only PNG, JPEG, GIF, and WebP raster images are supported.");
  }
  const timeout = Math.max(500, Math.floor(Number(timeoutMs) || DEFAULT_CLIPBOARD_TIMEOUT_MS));
  const runEnv = { ...env, DISPLAY: display };
  const res = await spawnClipboardWrite(xclipBin, ["-i", "-selection", "clipboard", "-t", mime], buf, {
    env: runEnv,
    timeoutMs: timeout,
    privilegeDrop,
  });
  if (res.enoent || (privilegeDrop?.active && res.code === 127)) {
    throw new ViewerToolError(503, "Image clipboard backend (xclip) is not available.");
  }
  if (res.timedOut) {
    throw new ViewerToolError(504, "Clipboard image write timed out.");
  }
  if (res.code !== 0) {
    throw new ViewerToolError(503, String(res.stderrText || "").trim() || `Clipboard image write failed (exit ${res.code}).`);
  }
  return { ok: true, bytes: buf.length, mime };
}

export function createClipboardWatcher({
  readClipboard,
  readTargets = null,
  readTimestamp = null,
  readImage = null,
  onChange,
  intervalMs = 550,
} = {}) {
  const safeInterval = Number(intervalMs) === 0 ? 0 : Math.max(150, Math.floor(Number(intervalMs) || 550));
  let active = false;
  let seeded = false;
  let inFlight = false;
  let timer = null;
  let lastHash = "";
  let suppressedHash = "";
  let suppressedImageHash = "";
  let lastImageTimestamp = "";

  async function pollOnce({ emit = true } = {}) {
    if (inFlight || typeof readClipboard !== "function") return;
    inFlight = true;
    try {
      // Fast-path image detection via X11 TARGETS + TIMESTAMP (avoids re-reading multi-MB PNGs when unchanged)
      if (typeof readTargets === "function" && typeof readImage === "function") {
        const tRes = await readTargets().catch(() => null);
        const targets = tRes?.ok ? tRes.targets : null;
        if (targets) {
          const hasText =
            targets.has("UTF8_STRING") ||
            targets.has("STRING") ||
            targets.has("text/plain") ||
            targets.has("text/plain;charset=utf-8") ||
            targets.has("TEXT");
          const imageMime = WATCHED_IMAGE_MIMES.find((m) => targets.has(m)) || null;
          if (imageMime && !hasText) {
            const ts = typeof readTimestamp === "function" ? await readTimestamp().catch(() => null) : null;
            if (seeded && ts && ts === lastImageTimestamp) {
              return;
            }
            const img = await readImage(imageMime).catch(() => null);
            if (!img || img.empty || !img.buffer) {
              if (!seeded) seeded = true;
              return;
            }
            const imgHash = img.hash || hashBuffer(img.buffer);
            const keyed = `img:${imgHash}`;
            lastImageTimestamp = ts || "";
            if (!seeded) {
              seeded = true;
              lastHash = keyed;
              return;
            }
            if (keyed === lastHash) return;
            lastHash = keyed;
            if (suppressedImageHash && imgHash === suppressedImageHash) {
              suppressedImageHash = "";
              return;
            }
            if (emit) {
              onChange?.({
                kind: "image",
                mime: img.mime,
                bytes: img.bytes,
                hash: imgHash,
                buffer: img.buffer,
                updatedAt: Date.now(),
              });
            }
            return;
          }
        }
      }

      lastImageTimestamp = "";
      const data = await readClipboard();
      if (!data || data.ok === false) return;
      const text = String(data.text || "");
      const hash = hashClipboardText(text);
      if (!seeded) {
        seeded = true;
        lastHash = hash;
        return;
      }
      if (hash === lastHash) return;
      lastHash = hash;
      if (!text) return;
      if (suppressedHash && hash === suppressedHash) {
        suppressedHash = "";
        return;
      }
      if (emit) {
        onChange?.({
          kind: "text",
          text,
          bytes: Number(data.bytes) || Buffer.byteLength(text, "utf8"),
          truncated: Boolean(data.truncated),
          hash,
          updatedAt: Date.now(),
        });
      }
    } catch {
      // Clipboard may be temporarily unavailable during X11 startup/transition; retry on next tick.
    } finally {
      inFlight = false;
    }
  }

  function startTimer() {
    if (timer || safeInterval <= 0) return;
    timer = setInterval(() => {
      if (!active) return;
      void pollOnce({ emit: true });
    }, safeInterval);
    timer.unref?.();
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    setActive(want) {
      const next = Boolean(want);
      if (next === active) return;
      active = next;
      if (active) {
        seeded = false;
        lastImageTimestamp = "";
        void pollOnce({ emit: false });
        startTimer();
      } else {
        stopTimer();
      }
    },
    noteWritten(text) {
      const hash = hashClipboardText(text);
      seeded = true;
      lastHash = hash;
      suppressedHash = hash;
      lastImageTimestamp = "";
    },
    noteBinaryWrite(buf = null) {
      seeded = true;
      lastImageTimestamp = "";
      if (buf && Buffer.byteLength(buf) > 0) {
        const imgHash = hashBuffer(buf);
        lastHash = `img:${imgHash}`;
        suppressedImageHash = imgHash;
      } else {
        lastHash = "__binary__";
        suppressedImageHash = "";
      }
    },
    pollNow() {
      if (!active) return Promise.resolve();
      return pollOnce({ emit: true });
    },
    isActive: () => active,
    close() {
      active = false;
      stopTimer();
    },
  };
}
