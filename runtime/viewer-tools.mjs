#!/usr/bin/env node
// Secure sandboxed workspace file manager & bounded /viewer/exec helpers for CloudDive Viewer Tool Drawer.
// Zero external dependencies; enforces realpath containment against `..` traversal and symlink escape.

import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const DEFAULT_UPLOAD_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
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
