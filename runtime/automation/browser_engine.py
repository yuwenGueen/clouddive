#!/usr/bin/env python3
"""Clean-room async Playwright/CDP browser automation engine for CloudDive.

Key design choices:
- Zero DOM attribute mutation: element references live purely in a page-scoped
  in-memory Map/WeakMap (`window.__cdRefMap`) preserved across snapshots of the same document.
- Structured dict returns designed for UDS JSON-RPC 2.0 transport (no stdout framing).
- Automatic CDP reconnect, multi-tab management, and human-control preemption checks.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
from itertools import count
import json
import math
import os
from pathlib import Path
import re
import secrets
import struct
import sys
import time
from typing import Any, Awaitable, Callable
import urllib.error
from urllib.parse import quote, urlparse
import urllib.request

try:
    from . import HandoffInterrupted
except ImportError:  # pragma: no cover
    from automation import HandoffInterrupted  # type: ignore

ControlCheckFn = Callable[[int | None], Awaitable[None]]

_JS_URL_SCRUBBER_HELPERS = r"""
  const SENS_URL_PARAM_RE = /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|oauth[_-]?token|token|code|auth[_-]?code|secret|client[_-]?secret|api[_-]?key|apikey|key|sig|signature|ticket|password|passwd|pwd|passcode|auth|authorization|session|session[_-]?id|sid|cookie|jwt|bearer|credential|credentials|nonce|otp|pin|private[_-]?key|x-amz-signature|x-amz-security-token|x-amz-credential)$/i;
  const SENS_URL_VAL_RE = /^(?:sk-|gh[pousr]_|github_pat_|AKIA|Bearer\s+)/i;
  const URL_SPLIT_SEP_CHARS = ",;')]}|([{";
  const INTERNAL_PROTO_RE = /(?:https?|wss?|ftp):\/\//i;
  const PROTO_OR_ESCAPED_RE_TEST = /(?:https?|wss?|ftp)(?::|\\u003a)(?:\/|\\\/|\\u002f){2}/i;
  const ENCODED_PROTO_RE = /(?:https?|wss?|ftp)(?::|%(?:25)*3a)(?:\/|%(?:25)*2f){2}/i;
  const ENCODED_STRUCT_RE = /%(?:25)*(?:3a|2f|3f|23|26|3d|40)/i;
  const HIDDEN_PATH_QH_RE = /%(?:25)*(?:3f|23)/i;
  const OVER_ENCODED_QH_RE = /%(?:25)+(?:3f|23|3d|26)/i;
  const UNSAFE_NESTED_URL_CHAR_RE = /[\s"<>\x00-\x1f\x7f]/;
  const mayContainUrl = (s) => {
    if (!s) return false;
    if (s.includes("://") || PROTO_OR_ESCAPED_RE_TEST.test(s)) return true;
    const t = s.trim();
    if (((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) && /(?:https?|wss?|ftp)(?::|\\u003a)/i.test(t)) {
      return true;
    }
    return false;
  };
  const normalizeJsonEscapesInChunk = (rawChunk) => {
    if (!rawChunk.includes("\\/") && !rawChunk.includes("\\u00")) return { ok: true, value: rawChunk, escaped: false };
    let out = rawChunk.replace(/(\\+)\//g, (m, bs) => (bs.length % 2 === 1 ? `${bs.slice(1)}/` : m));
    let unsafe = false;
    out = out.replace(/(\\+)u00([0-9a-fA-F]{2})/g, (m, bs, hex) => {
      if (bs.length % 2 === 0) return m;
      const code = parseInt(hex, 16);
      if (code <= 0x20 || code === 0x3c || code === 0x3e || code === 0x7f) {
        unsafe = true;
        return "";
      }
      return `${bs.slice(1)}${String.fromCharCode(code)}`;
    });
    if (unsafe) return { ok: false, value: "[url_redacted]", escaped: true };
    return { ok: true, value: out, escaped: true };
  };
  const utf8ByteLen = (s) => {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(s).length;
    let n = 0;
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i += 1; }
      else n += 3;
    }
    return n;
  };
  const firstProtoOffset = (s) => {
    const m1 = INTERNAL_PROTO_RE.exec(s);
    const m2 = ENCODED_PROTO_RE.exec(s);
    if (m1 && m2) return Math.min(m1.index, m2.index);
    return m1 ? m1.index : m2 ? m2.index : -1;
  };
  const safeDecodePercent = (s) => {
    if (!s || !s.includes("%")) return s;
    try { return decodeURIComponent(s); } catch {
      return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
        try { return decodeURIComponent(seq); } catch { return seq; }
      });
    }
  };
  const decodeConverge = (s, maxLayers = 2) => {
    let cur = s;
    for (let i = 0; i < maxLayers; i += 1) {
      if (!cur || !cur.includes("%")) break;
      const next = safeDecodePercent(cur);
      if (next === cur) break;
      cur = next;
    }
    return cur;
  };
  const encodeLayers = (s, layers) => {
    let cur = s;
    for (let i = 0; i < layers; i += 1) cur = encodeURIComponent(cur);
    return cur;
  };
  const decodeForNestedUrl = (s, maxLayers = 2) => {
    let cur = s;
    let layers = 0;
    for (let i = 0; i < maxLayers; i += 1) {
      if (!cur || !cur.includes("%")) break;
      const next = safeDecodePercent(cur);
      if (next === cur) break;
      cur = next;
      layers += 1;
      if (INTERNAL_PROTO_RE.test(cur)) {
        return { decoded: cur, layers, hasProto: true, overEncoded: false };
      }
    }
    return { decoded: cur, layers, hasProto: false, overEncoded: ENCODED_PROTO_RE.test(cur) };
  };
  const scrubNestedEncodedComponent = (raw, depth) => {
    const d = decodeForNestedUrl(raw, 2);
    if (d.hasProto) {
      if (depth >= 4 || UNSAFE_NESTED_URL_CHAR_RE.test(d.decoded)) {
        return { handled: true, changed: true, value: "[url_redacted]" };
      }
      const cleanDec = scrubUrls(d.decoded, depth + 1);
      if (cleanDec !== d.decoded) {
        return { handled: true, changed: true, value: encodeLayers(cleanDec, d.layers) };
      }
      return { handled: true, changed: false, value: raw };
    }
    if (d.overEncoded) {
      return { handled: true, changed: true, value: "[url_redacted]" };
    }
    return { handled: false, changed: false, value: raw };
  };
  const splitQueryPairs = (q) => {
    const rawParts = q.split("&");
    const merged = [];
    for (let i = 0; i < rawParts.length; i += 1) {
      let cur = rawParts[i];
      const eq = cur.indexOf("=");
      if (eq > 0) {
        const k = safeDecodePercent(cur.slice(0, eq)).trim();
        const v = cur.slice(eq + 1);
        if (SENS_URL_PARAM_RE.test(k)) {
          const openTok = v.startsWith('\\"')
            ? '\\"'
            : v.startsWith("\\%22")
              ? "\\%22"
              : v.startsWith('"')
                ? '"'
                : v.startsWith("%22")
                  ? "%22"
                  : "";
          if (openTok && (v.length === openTok.length || !v.endsWith(openTok))) {
            let j = i + 1;
            while (j < rawParts.length && !rawParts[j].endsWith(openTok)) j += 1;
            if (j < rawParts.length) {
              cur = rawParts.slice(i, j + 1).join("&");
              i = j;
            }
          }
        }
      }
      merged.push(cur);
    }
    return merged;
  };
  const scrubNestedUrlField = (rawField, depth) => {
    if (!rawField) return { changed: false, value: rawField };
    if (rawField.includes("%")) {
      if (!rawField.includes("://") || ENCODED_STRUCT_RE.test(rawField)) {
        const res = scrubNestedEncodedComponent(rawField, depth);
        if (res.handled) {
          if (res.changed) return { changed: true, value: res.value };
          if (!rawField.includes("://")) return { changed: false, value: rawField };
        }
      }
      if (rawField.includes("://")) {
        if (depth >= 4) return { changed: true, value: "[url_redacted]" };
        const cleanRaw = scrubUrls(rawField, depth + 1);
        if (cleanRaw !== rawField) return { changed: true, value: cleanRaw };
      }
    } else if (rawField.includes("://")) {
      if (depth >= 4) return { changed: true, value: "[url_redacted]" };
      const cleanRaw = scrubUrls(rawField, depth + 1);
      if (cleanRaw !== rawField) return { changed: true, value: cleanRaw };
    }
    return { changed: false, value: rawField };
  };
  const scrubQuery = (q, depth = 0) => splitQueryPairs(q).map((part) => {
    if (!part) return part;
    const eq = part.indexOf("=");
    if (eq === -1) {
      const valCheck = decodeConverge(part, 2);
      if (SENS_URL_VAL_RE.test(valCheck.trim())) return "REDACTED";
      return scrubNestedUrlField(part, depth).value;
    }
    if (eq === 0) {
      const rawV = part.slice(1);
      const valCheck = decodeConverge(rawV, 2);
      if (SENS_URL_VAL_RE.test(valCheck.trim())) return "=REDACTED";
      const rv = scrubNestedUrlField(rawV, depth);
      return rv.changed ? `=${rv.value}` : part;
    }
    const rawK = part.slice(0, eq);
    const rawV = part.slice(eq + 1);
    const k = safeDecodePercent(rawK);
    const vValCheck = decodeConverge(rawV, 2);
    if (SENS_URL_PARAM_RE.test(k.trim()) || SENS_URL_VAL_RE.test(vValCheck.trim())) {
      const rk = (rawK.includes("://") || rawK.includes("%")) ? scrubNestedUrlField(rawK, depth) : { changed: false, value: rawK };
      return `${rk.value}=REDACTED`;
    }
    const encRawKNeedsFull = (() => {
      if (!rawK.includes("%") || !ENCODED_PROTO_RE.test(rawK) || !HIDDEN_PATH_QH_RE.test(rawK)) return false;
      const dec = decodeConverge(rawK, 2);
      const sep = Math.max(dec.lastIndexOf("?"), dec.lastIndexOf("#"), dec.lastIndexOf("&"));
      return sep >= 0 && !dec.slice(sep + 1).includes("=");
    })();
    if ((rawK.includes("://") && (rawK.includes("?") || rawK.includes("#"))) || encRawKNeedsFull) {
      const fullRes = scrubNestedUrlField(part, depth);
      if (fullRes.changed) return fullRes.value;
    }
    const rk = (rawK.includes("://") || rawK.includes("%")) ? scrubNestedUrlField(rawK, depth) : { changed: false, value: rawK };
    const rv = scrubNestedUrlField(rawV, depth);
    if (rk.changed || rv.changed) return `${rk.value}=${rv.value}`;
    return part;
  }).join("&");
  const isSensitiveUrlPrefix = (prefix) => {
    const amp = prefix.lastIndexOf("&");
    const lastPart = amp >= 0 ? prefix.slice(amp + 1) : prefix;
    const eq = lastPart.indexOf("=");
    if (eq <= 0) return false;
    const k = safeDecodePercent(lastPart.slice(0, eq));
    const v = lastPart.slice(eq + 1);
    return v.includes("://") && SENS_URL_PARAM_RE.test(k.trim());
  };
  const scrubHashBody = (body, depth = 0) => {
    if (!body) return body;
    const hqPos = body.indexOf("?");
    if (hqPos >= 0) {
      const pf = body.slice(0, hqPos);
      if (isSensitiveUrlPrefix(pf)) {
        return scrubQuery(body, depth);
      }
      let cleanPf = pf;
      if (pf.includes("=")) {
        cleanPf = scrubQuery(pf, depth);
      } else if (pf.includes("%")) {
        let handled = false;
        if (!pf.includes("://") || ENCODED_STRUCT_RE.test(pf)) {
          const res = scrubNestedEncodedComponent(pf, depth);
          if (res.handled) {
            handled = true;
            if (res.changed) cleanPf = res.value;
          }
        }
        if ((!handled || cleanPf === pf) && pf.includes("://")) {
          cleanPf = depth >= 4 ? "[url_redacted]" : scrubUrls(pf, depth + 1);
        }
      } else if (pf.includes("://")) {
        cleanPf = depth >= 4 ? "[url_redacted]" : scrubUrls(pf, depth + 1);
      }
      return `${cleanPf}?${scrubQuery(body.slice(hqPos + 1), depth)}`;
    }
    if (body.includes("=")) return scrubQuery(body, depth);
    if (body.includes("%")) {
      if (!body.includes("://") || ENCODED_STRUCT_RE.test(body)) {
        const res = scrubNestedEncodedComponent(body, depth);
        if (res.handled) {
          if (res.changed) return res.value;
          if (!body.includes("://")) return body;
        }
      }
    }
    if (body.includes("://")) return depth >= 4 ? "[url_redacted]" : scrubUrls(body, depth + 1);
    return body;
  };
  const scrubHiddenPathSuffix = (suffix, depth) => {
    if (depth >= 4 || OVER_ENCODED_QH_RE.test(suffix)) return "[url_redacted]";
    const decSuffix = safeDecodePercent(suffix);
    if (UNSAFE_NESTED_URL_CHAR_RE.test(decSuffix)) return "[url_redacted]";
    if (decSuffix.startsWith("?")) {
      const hPos = decSuffix.indexOf("#");
      let cleanDec;
      if (hPos >= 0) {
        cleanDec = `?${scrubQuery(decSuffix.slice(1, hPos), depth + 1)}#${scrubHashBody(decSuffix.slice(hPos + 1), depth + 1)}`;
      } else {
        cleanDec = `?${scrubQuery(decSuffix.slice(1), depth + 1)}`;
      }
      if (cleanDec !== decSuffix) return encodeLayers(cleanDec, 1);
    } else if (decSuffix.startsWith("#")) {
      const cleanDec = `#${scrubHashBody(decSuffix.slice(1), depth + 1)}`;
      if (cleanDec !== decSuffix) return encodeLayers(cleanDec, 1);
    }
    return suffix;
  };
  const scrubCrossSegmentEncodedPath = (p, handledSegs, depth) => {
    if (!p.includes("%")) return p;
    const checkPath = handledSegs.size > 0
      ? p.split("/").map((s, idx) => (handledSegs.has(idx) ? "[seg_ok]" : s)).join("/")
      : p;
    if (!checkPath.includes("%")) return p;
    const dCheck = decodeForNestedUrl(checkPath, 2);
    if (dCheck.hasProto) {
      if (depth >= 4 || UNSAFE_NESTED_URL_CHAR_RE.test(dCheck.decoded)) return "/[url_redacted]";
      const dOrig = decodeForNestedUrl(p, 2);
      if (!dOrig.hasProto || UNSAFE_NESTED_URL_CHAR_RE.test(dOrig.decoded)) return "/[url_redacted]";
      const cleanWhole = scrubUrls(dOrig.decoded, depth + 1);
      if (cleanWhole !== dOrig.decoded) return cleanWhole.replace(/\?/g, "%3F").replace(/#/g, "%23");
    } else if (dCheck.overEncoded) {
      return "/[url_redacted]";
    }
    return p;
  };
  const scrubEmbeddedPathUrls = (pathPart, depth = 0) => {
    if (!pathPart || (!pathPart.includes("://") && !pathPart.includes("%"))) return pathPart;
    let outPath = pathPart;
    const handledSegs = new Set();
    let earlyHiddenSplit = -1;
    if (outPath.includes("%")) {
      const segs = outPath.split("/");
      let segChanged = false;
      let charOff = 0;
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i];
        if (seg && seg.includes("%")) {
          const hm = HIDDEN_PATH_QH_RE.exec(seg);
          const pOff = firstProtoOffset(seg);
          if (hm && (pOff < 0 || hm.index < pOff)) {
            earlyHiddenSplit = charOff + hm.index;
            break;
          }
          const res = scrubNestedEncodedComponent(seg, depth);
          if (res.handled) {
            handledSegs.add(i);
            if (res.changed) {
              segs[i] = res.value;
              segChanged = true;
            }
          }
        }
        charOff += segs[i].length + 1;
      }
      if (segChanged) outPath = segs.join("/");
    }
    const litM = INTERNAL_PROTO_RE.exec(outPath);
    const litProtoOff = litM ? litM.index : -1;
    if (earlyHiddenSplit >= 0 && (litProtoOff < 0 || earlyHiddenSplit < litProtoOff)) {
      const prefix = scrubCrossSegmentEncodedPath(outPath.slice(0, earlyHiddenSplit), handledSegs, depth);
      const cleanSuffix = scrubHiddenPathSuffix(outPath.slice(earlyHiddenSplit), depth);
      return `${prefix}${cleanSuffix}`;
    }
    if (outPath.includes("://")) {
      if (depth >= 4) {
        outPath = outPath.replace(/(?:https?|wss?|ftp):\/\/.*$/i, "[url_redacted]");
      } else {
        if (outPath.includes("%") && ENCODED_STRUCT_RE.test(outPath)) {
          const d = decodeForNestedUrl(outPath, 2);
          if (d.hasProto) {
            if (UNSAFE_NESTED_URL_CHAR_RE.test(d.decoded)) {
              outPath = outPath.replace(/(?:https?|wss?|ftp):\/\/.*$/i, "[url_redacted]");
            } else {
              const cleanWhole = scrubUrls(d.decoded, depth + 1);
              if (cleanWhole !== d.decoded) {
                outPath = cleanWhole.replace(/\?/g, "%3F").replace(/#/g, "%23");
              } else {
                outPath = scrubUrls(outPath, depth + 1);
              }
            }
          } else {
            outPath = scrubUrls(outPath, depth + 1);
          }
        } else {
          outPath = scrubUrls(outPath, depth + 1);
        }
        if (/(?:https?|wss?|ftp):\/\/[^\s"<>/?#]*@/i.test(outPath)) {
          outPath = outPath.replace(/(?:https?|wss?|ftp):\/\/.*$/i, "[url_redacted]");
        }
      }
    } else if (outPath.includes("%")) {
      outPath = scrubCrossSegmentEncodedPath(outPath, handledSegs, depth);
    }
    if (outPath.includes("%")) {
      const segs = outPath.split("/");
      let charOff = 0;
      let splitIdx = -1;
      for (let i = 0; i < segs.length; i += 1) {
        if (!handledSegs.has(i) && segs[i].includes("%")) {
          const hm = HIDDEN_PATH_QH_RE.exec(segs[i]);
          if (hm) {
            splitIdx = charOff + hm.index;
            break;
          }
        }
        charOff += segs[i].length + 1;
      }
      if (splitIdx >= 0) {
        outPath = `${outPath.slice(0, splitIdx)}${scrubHiddenPathSuffix(outPath.slice(splitIdx), depth)}`;
      }
    }
    return outPath;
  };
  const scrubSingleUrl = (u, depth = 0) => {
    const raw = String(u || "");
    const trimmed = raw.trim();
    if (!trimmed || !/^(?:https?|wss?|ftp):\/\//i.test(trimmed)) return raw;
    const m = /^((?:https?|wss?|ftp):\/\/)([^/?#]+)(.*)$/i.exec(trimmed);
    if (!m) return "[url_redacted]";
    let auth = m[2];
    const at = auth.lastIndexOf("@");
    if (at >= 0) auth = auth.slice(at + 1);
    if (!auth || auth.startsWith(":")) return "[url_redacted]";
    let rest = m[3] || "";
    const hPos = rest.indexOf("#");
    let beforeHash = hPos >= 0 ? rest.slice(0, hPos) : rest;
    let hashPart = hPos >= 0 ? rest.slice(hPos + 1) : "";
    const qPos = beforeHash.indexOf("?");
    let pathPart = qPos >= 0 ? beforeHash.slice(0, qPos) : beforeHash;
    let queryPart = qPos >= 0 ? scrubQuery(beforeHash.slice(qPos + 1), depth) : "";
    pathPart = scrubEmbeddedPathUrls(pathPart, depth);
    if (hashPart) hashPart = scrubHashBody(hashPart, depth);
    return `${m[1]}${auth}${pathPart}${qPos >= 0 ? "?" + queryPart : ""}${hPos >= 0 ? "#" + hashPart : ""}`;
  };
  const peelWrapperTrail = (seg, leadCh) => {
    if (!seg) return { url: seg, trail: "" };
    let re = null;
    if (leadCh === "'") re = /'[,.;:!?\])}]*$/;
    else if (leadCh === "(") re = /\)[,.;:!?\]]*$/;
    else if (leadCh === "[") re = /\][,.;:!?)]*$/;
    else if (leadCh === "{") re = /\}[,.;:!?)\]]*$/;
    if (!re) return { url: seg, trail: "" };
    const tm = re.exec(seg);
    return tm ? { url: seg.slice(0, tm.index), trail: tm[0] } : { url: seg, trail: "" };
  };
  const isBlockedSplitInParamValue = (chunk, segStart, splitPos, leadCh) => {
    const prefix = chunk.slice(segStart, splitPos);
    const qIdx = prefix.indexOf("?");
    const hIdx = prefix.indexOf("#");
    if (qIdx < 0 && hIdx < 0) return false;
    let pStart = Math.max(prefix.lastIndexOf("?"), prefix.lastIndexOf("#"), prefix.lastIndexOf("&"));
    const activeParam = prefix.slice(pStart + 1);
    const eqIdx = activeParam.indexOf("=");
    if (eqIdx <= 0) return false;
    const valPrefix = activeParam.slice(eqIdx + 1);
    const prevCh = chunk[splitPos - 1];
    // Allow explicit outer-wrapper list separators when outer wrapper (`'...'`/`(...)`/`[...]`/`{...}`) closed.
    if (leadCh === "'" && /'[,;|]*'$/.test(valPrefix)) return false;
    const outerClose = leadCh === "(" ? ")" : leadCh === "[" ? "]" : leadCh === "{" ? "}" : "";
    let depthB = 0;
    for (let i = 0; i < valPrefix.length; i += 1) {
      const c = valPrefix[i];
      if (c === "(" || c === "[" || c === "{") depthB += 1;
      else if (c === ")" || c === "]" || c === "}") {
        if (depthB > 0) depthB -= 1;
        else if (outerClose && c === outerClose) return false;
      }
    }
    if (prevCh === "(" || prevCh === "[" || prevCh === "{" || prevCh === "'" || prevCh === '"') return true;
    if (leadCh !== "'" && valPrefix.startsWith("'")) {
      let sq = 0;
      for (let i = 0; i < valPrefix.length; i += 1) {
        if (valPrefix[i] === "'") sq += 1;
      }
      if (sq % 2 === 1) return true;
    }
    if (leadCh !== '"' && valPrefix.startsWith('"')) {
      let dq = 0;
      for (let i = 0; i < valPrefix.length; i += 1) {
        if (valPrefix[i] === '"') dq += 1;
      }
      if (dq % 2 === 1) return true;
    }
    if (valPrefix.startsWith('\\"')) {
      let edq = 0;
      for (let i = 0; i < valPrefix.length - 1; i += 1) {
        if (valPrefix[i] === "\\" && valPrefix[i + 1] === '"') {
          edq += 1;
          i += 1;
        }
      }
      if (edq % 2 === 1) return true;
    }
    return depthB > 0;
  };
  const endsWithSensitiveParamEq = (prefix) => {
    let p = prefix;
    if (p.includes("\\u00")) {
      const norm = normalizeJsonEscapesInChunk(p);
      if (!norm.ok) return false;
      p = norm.value;
    }
    if (!p.endsWith("=")) return false;
    if (!p.includes("?") && !p.includes("#")) return false;
    const pStart = Math.max(p.lastIndexOf("?"), p.lastIndexOf("#"), p.lastIndexOf("&"));
    const rawK = p.slice(pStart + 1, -1);
    return Boolean(rawK) && SENS_URL_PARAM_RE.test(safeDecodePercent(rawK).trim());
  };
  const isEscapedAt = (raw, pos) => {
    let bs = 0;
    for (let i = pos - 1; i >= 0 && raw[i] === "\\"; i -= 1) bs += 1;
    return bs % 2 === 1;
  };
  const scanUnclosedSensitiveQuoteEnd = (raw, startPos, outerClose) => {
    const n = raw.length;
    let k = startPos;
    while (k < n) {
      const c = raw[k];
      if (/[\s<>&\#,}\]]/.test(c)) break;
      if (outerClose && c === outerClose) break;
      if (c === '"' && !isEscapedAt(raw, k)) break;
      k += 1;
    }
    return k;
  };
  const scanUrlChunkEnd = (raw, start, leadCh) => {
    const n = raw.length;
    let pos = start;
    while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
    const outerClose = leadCh === "(" ? ")" : leadCh === "[" ? "]" : leadCh === "{" ? "}" : leadCh === "'" ? "'" : "";
    while (pos < n && raw[pos] === '"') {
      if (isEscapedAt(raw, pos)) {
        if (leadCh === '"') {
          pos += 1;
          while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
          continue;
        }
        if (!endsWithSensitiveParamEq(raw.slice(start, pos - 1))) break;
        const closePos = raw.indexOf('"', pos + 1);
        if (closePos >= 0 && !isEscapedAt(raw, closePos)) {
          const innerUnesc = raw.slice(pos + 1, closePos);
          if (!/[\s<>]/.test(innerUnesc)) {
            pos = closePos;
          } else {
            const unclosedEnd = scanUnclosedSensitiveQuoteEnd(raw, pos + 1, outerClose);
            if (unclosedEnd > pos + 1) pos = unclosedEnd;
          }
          break;
        }
        let pairedOk = false;
        if (closePos >= 0) {
          const inner = raw.slice(pos + 1, closePos - 1);
          const afterCh = closePos + 1 < n ? raw[closePos + 1] : "";
          const validAfter =
            afterCh === "" ||
            afterCh === "&" ||
            afterCh === "#" ||
            afterCh === '"' ||
            /\s/.test(afterCh) ||
            (outerClose !== "" && afterCh === outerClose);
          if (!/[\s<>]/.test(inner) && validAfter) {
            pairedOk = true;
            pos = closePos + 1;
            while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
          }
        }
        if (pairedOk) continue;
        const unclosedEnd = scanUnclosedSensitiveQuoteEnd(raw, pos + 1, outerClose);
        if (unclosedEnd > pos + 1) {
          pos = unclosedEnd;
          if (pos < n && (raw[pos] === "&" || raw[pos] === "#")) {
            while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
            continue;
          }
        }
        break;
      }
      if (leadCh === '"') break;
      if (!endsWithSensitiveParamEq(raw.slice(start, pos))) break;
      const closePos = raw.indexOf('"', pos + 1);
      let pairedOk = false;
      if (closePos >= 0) {
        const inner = raw.slice(pos + 1, closePos);
        const afterCh = closePos + 1 < n ? raw[closePos + 1] : "";
        const validAfter =
          afterCh === "" ||
          afterCh === "&" ||
          afterCh === "#" ||
          /\s/.test(afterCh) ||
          (outerClose !== "" && afterCh === outerClose);
        if (!/[\s<>]/.test(inner) && validAfter) {
          pairedOk = true;
          pos = closePos + 1;
          while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
        }
      }
      if (pairedOk) continue;
      const unclosedEnd = scanUnclosedSensitiveQuoteEnd(raw, pos + 1, outerClose);
      if (unclosedEnd > pos + 1) {
        pos = unclosedEnd;
        if (pos < n && (raw[pos] === "&" || raw[pos] === "#")) {
          while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
          continue;
        }
      }
      break;
    }
    return pos;
  };
  const trySanitizeJsonText = (raw, depth, jsonDepth) => {
    if (jsonDepth >= 2 || utf8ByteLen(raw) > 262144) return null;
    const trimmed = raw.trim();
    const isObj = trimmed.startsWith("{") && trimmed.endsWith("}");
    const isArr = trimmed.startsWith("[") && trimmed.endsWith("]");
    if (!isObj && !isArr) return null;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    let changed = false;
    let visited = 1;
    const stack = [[parsed, 0]];
    while (stack.length > 0) {
      const [node, d] = stack.pop();
      if (d > 32) return null;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          visited += 1;
          if (visited > 10000) return null;
          const item = node[i];
          if (typeof item === "string") {
            if (mayContainUrl(item)) {
              const clean = scrubUrls(item, depth, jsonDepth + 1);
              if (clean !== item) {
                node[i] = clean;
                changed = true;
              }
            }
          } else if (typeof item === "number" && !Number.isFinite(item)) {
            node[i] = null;
            changed = true;
          } else if (item && typeof item === "object") {
            if (d + 1 > 32) return null;
            stack.push([item, d + 1]);
          }
        }
      } else {
        const keys = Object.keys(node);
        let keyRenamed = false;
        const rebuiltEntries = [];
        for (let i = 0; i < keys.length; i += 1) {
          visited += 1;
          if (visited > 10000) return null;
          const k = keys[i];
          let nk = k;
          if (mayContainUrl(k)) {
            const ck = scrubUrls(k, depth, jsonDepth + 1);
            if (ck !== k) {
              nk = ck;
              keyRenamed = true;
              changed = true;
            }
          }
          let val = node[k];
          if (typeof val === "string") {
            if (mayContainUrl(val)) {
              const cv = scrubUrls(val, depth, jsonDepth + 1);
              if (cv !== val) {
                val = cv;
                changed = true;
              }
            }
          } else if (typeof val === "number" && !Number.isFinite(val)) {
            val = null;
            changed = true;
          } else if (val && typeof val === "object") {
            if (d + 1 > 32) return null;
            stack.push([val, d + 1]);
          }
          rebuiltEntries.push([nk, val]);
        }
        if (keyRenamed) {
          for (let i = 0; i < keys.length; i += 1) delete node[keys[i]];
          for (let i = 0; i < rebuiltEntries.length; i += 1) {
            const [nk, val] = rebuiltEntries[i];
            Object.defineProperty(node, nk, { value: val, enumerable: true, writable: true, configurable: true });
          }
        } else {
          for (let i = 0; i < rebuiltEntries.length; i += 1) {
            const [nk, val] = rebuiltEntries[i];
            if (node[nk] !== val) {
              Object.defineProperty(node, nk, { value: val, enumerable: true, writable: true, configurable: true });
            }
          }
        }
      }
    }
    if (!changed) return raw;
    try {
      const serialized = JSON.stringify(parsed);
      const leadWs = raw.slice(0, raw.indexOf(trimmed[0]));
      const trailStart = raw.lastIndexOf(trimmed[trimmed.length - 1]) + 1;
      const trailWs = raw.slice(trailStart);
      return `${leadWs}${serialized}${trailWs}`;
    } catch {
      return null;
    }
  };
  const scrubChunk = (chunk, leadBeforeChunk, depth) => {
    const splits = [];
    const protoRe = /(?:https?|wss?|ftp):\/\//gi;
    let pm;
    let curSegStart = 0;
    let curLeadCh = leadBeforeChunk;
    while ((pm = protoRe.exec(chunk)) !== null) {
      if (
        pm.index > 0 &&
        URL_SPLIT_SEP_CHARS.includes(chunk[pm.index - 1]) &&
        !isBlockedSplitInParamValue(chunk, curSegStart, pm.index, curLeadCh)
      ) {
        splits.push(pm.index);
        curSegStart = pm.index;
        curLeadCh = chunk[pm.index - 1];
      }
    }
    if (splits.length === 0) {
      const p = peelWrapperTrail(chunk, leadBeforeChunk);
      return scrubSingleUrl(p.url, depth) + p.trail;
    }
    let out = "";
    let segStart = 0;
    let leadCh = leadBeforeChunk;
    for (let i = 0; i <= splits.length; i += 1) {
      const rawEnd = i < splits.length ? splits[i] : chunk.length;
      let segEnd = rawEnd;
      let sep = "";
      if (i < splits.length) {
        let cut = rawEnd;
        const minEnd = segStart + 8;
        while (cut > minEnd && /[,.;:!?\])}'([{|}]$/.test(chunk[cut - 1])) cut -= 1;
        segEnd = cut;
        sep = chunk.slice(cut, rawEnd);
      }
      const seg = chunk.slice(segStart, segEnd);
      const p = peelWrapperTrail(seg, leadCh);
      out += scrubSingleUrl(p.url, depth) + p.trail + sep;
      segStart = rawEnd;
      leadCh = rawEnd > 0 ? chunk[rawEnd - 1] : "";
    }
    return out;
  };
  const scrubUrls = (s, depth = 0, jsonDepth = 0) => {
    const raw = String(s || "");
    if (!mayContainUrl(raw)) return raw;
    const jsonOut = trySanitizeJsonText(raw, depth, jsonDepth);
    if (jsonOut !== null) return jsonOut;
    const protoRe = new RegExp(PROTO_OR_ESCAPED_RE_TEST.source, "gi");
    let out = "";
    let cursor = 0;
    let m;
    while ((m = protoRe.exec(raw)) !== null) {
      const start = m.index;
      if (start < cursor) continue;
      const leadCh = start > 0 ? raw[start - 1] : "";
      const end = scanUrlChunkEnd(raw, start, leadCh);
      const rawChunk = raw.slice(start, end);
      const norm = normalizeJsonEscapesInChunk(rawChunk);
      let scrubbed = norm.ok ? scrubChunk(norm.value, leadCh, depth) : "[url_redacted]";
      if (norm.escaped && leadCh === '"' && /(?:^|[^\\])(?:\\\\)*"/.test(scrubbed)) {
        scrubbed = "[url_redacted]";
      }
      out += raw.slice(cursor, start) + scrubbed;
      cursor = end;
      protoRe.lastIndex = end;
    }
    return cursor === 0 ? raw : out + raw.slice(cursor);
  };
  const scrubOneUrl = (u) => scrubUrls(String(u || ""), 0);
"""

ELEMENT_LABEL_JS = _JS_URL_SCRUBBER_HELPERS + r"""
  const trimText = (s, n = 96) => {
    const cleaned = scrubUrls(String(s || "").replace(/\s+/g, " ").trim());
    return cleaned.length > n ? cleaned.slice(0, n - 1) + "…" : cleaned;
  };

  const labelFor = (el, includeText = true) => {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return trimText(aria);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || "")
        .filter(Boolean);
      if (parts.length) return trimText(parts.join(" "));
    }
    if (el.id) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && lbl.innerText) return trimText(lbl.innerText);
      } catch {}
    }
    const placeholder = el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return trimText(placeholder);
    const title = el.getAttribute("title");
    if (title && title.trim()) return trimText(title);
    const alt = el.getAttribute("alt");
    if (alt && alt.trim()) return trimText(alt);
    return includeText ? trimText(el.innerText || el.textContent || "") : "";
  };
"""

TARGET_DESCRIPTION_JS = r"""
(el) => {
  if (!el) return "";
""" + ELEMENT_LABEL_JS + r"""
  const name = labelFor(el, !el.isContentEditable && !["BODY", "HTML", "TEXTAREA", "INPUT"].includes(el.tagName));
  return ("<" + el.tagName.toLowerCase() + "> " + trimText(name || el.name || el.id)).trim();
}
"""

# Injected strictly into page memory (never writes data-* attributes onto DOM nodes).
SNAPSHOT_COLLECTOR_JS = r"""
(arg) => {
  const opts = (arg && typeof arg === "object") ? arg : { maxItems: arg };
  const limit = Math.max(10, Math.min(400, Number(opts.maxItems) || 220));
  const viewportOnly = Boolean(opts.viewportOnly);
  let registry = window.__cdRefMap;
  if (!registry?.documentId || registry.document !== document) {
    registry = window.__cdRefMap = {
      document, documentId: crypto.getRandomValues(new Uint32Array(4)).join("-"),
      epoch: 0, nextId: 1, byId: new Map(), byNode: new WeakMap(), visible: new WeakSet(),
    };
  }
  registry.epoch++;
  const removedRefs = [];
  for (const [id, el] of registry.byId) {
    if (!el.isConnected || el.ownerDocument !== document) {
      registry.byId.delete(id);
      removedRefs.push(id);
    }
  }
  const visible = new WeakSet();

  const INTERACTIVE_TAGS = new Set([
    "A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "SUMMARY", "OPTION"
  ]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox",
    "option", "checkbox", "radio", "switch", "tab", "menuitem",
    "menuitemcheckbox", "menuitemradio", "slider"
  ]);

""" + ELEMENT_LABEL_JS + r"""
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 2 && rect.height >= 2;
  };

  const isInteractive = (el) => {
    const tag = el.tagName;
    if (INTERACTIVE_TAGS.has(tag)) {
      if (tag === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "hidden") return false;
      return true;
    }
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    const ti = el.getAttribute("tabindex");
    if (ti !== null && ti !== "" && Number(ti) >= 0) return true;
    if (typeof el.onclick === "function" || el.hasAttribute("onclick")) return true;
    const style = window.getComputedStyle(el);
    if (style && style.cursor === "pointer" && el.childElementCount <= 3) {
      const txt = (el.innerText || "").trim();
      if (txt.length > 0 && txt.length <= 72) return true;
    }
    return false;
  };

  const results = [];
  const viewportText = [];
  const activeModals = [];
  const recordedModalNodes = new WeakSet();
  const MODAL_AUTH_RE = /(?:登录|登陆|扫码|二维码|手机号|注册|账号登录|微信登录|快捷登录|人机验证|安全验证|滑块验证|验证码|身份验证|sign\s*in|log\s*in|login|qr\s*code|scan\s*to|captcha|verify\s*you|two[- ]?factor|2fa|authenticate)/i;
  const MODAL_PAYMENT_RE = /(?:开通\s*vip|vip\s*专享|会员专享|开通会员|付费|立即购买|立即开通|升级会员|订阅|付费解锁|去支付|充值|subscribe|upgrade|paywall|membership|premium|checkout|purchase)/i;
  const MODAL_CONSENT_RE = /(?:cookie|隐私政策|隐私协议|用户协议|服务协议|同意并继续|全部接受|accept\s*all|privacy\s*policy|terms\s*of\s*service|consent)/i;
  const MODAL_CLOSE_LABEL_RE = /(?:close|dismiss|cancel|关闭|取消|跳过|暂不|以后再说|不登录|关闭弹窗)/i;
  const MODAL_CLOSE_TEXT_RE = /^(?:×|✕|✖|╳|x|关闭|取消|跳过|暂不|稍后|以后再说|close|cancel|dismiss|skip|no thanks)$/i;

  const isExplicitActiveModal = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === "DIALOG" && node.hasAttribute("open")) return true;
    if (String(node.getAttribute("aria-modal") || "").trim().toLowerCase() === "true") return true;
    const role = (node.getAttribute("role") || "").trim().toLowerCase();
    if (role === "dialog" || role === "alertdialog") return true;
    try {
      if (typeof node.matches === "function" && node.matches(":modal")) return true;
    } catch {}
    return false;
  };

  const hasRecordedModalAncestor = (node) => {
    let cur = node.parentElement;
    while (cur && cur.nodeType === 1) {
      if (recordedModalNodes.has(cur)) return true;
      cur = cur.parentElement;
    }
    const rn = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (rn && rn !== document && rn.host && rn.host.nodeType === 1) {
      return recordedModalNodes.has(rn.host) || hasRecordedModalAncestor(rn.host);
    }
    return false;
  };

  const inspectActiveModal = (node) => {
    let kind = "generic";
    let label = "";
    let closeable = false;
    try {
      if (typeof node.getAttribute === "function") {
        const al = String(node.getAttribute("aria-label") || "").trim();
        if (al) label = al;
        if (!label) {
          const lb = String(node.getAttribute("aria-labelledby") || "").trim();
          if (lb) {
            const parts = lb.split(/\s+/).map((id) => {
              const target = document.getElementById ? document.getElementById(id) : null;
              return target ? String(target.textContent || "").trim() : "";
            }).filter(Boolean);
            if (parts.length) label = parts.join(" ");
          }
        }
      }
      if (!label && typeof node.querySelector === "function") {
        const heading = node.querySelector('h1, h2, h3, [role="heading"]');
        if (heading) label = String(heading.innerText || heading.textContent || "").trim();
      }
      const hasAuthInput = typeof node.querySelector === "function" && Boolean(
        node.querySelector('input[type="password"], input[autocomplete*="one-time-code" i], input[autocomplete*="current-password" i]')
      );
      const sample = [label, String(node.innerText || node.textContent || "").slice(0, 600)].filter(Boolean).join(" ");
      if (hasAuthInput || MODAL_AUTH_RE.test(sample)) kind = "auth";
      else if (MODAL_PAYMENT_RE.test(sample)) kind = "payment";
      else if (MODAL_CONSENT_RE.test(sample)) kind = "consent";

      if (typeof node.querySelectorAll === "function") {
        const controls = node.querySelectorAll('button, [role="button"], a, [aria-label], [title]');
        for (let i = 0; i < controls.length && i < 60; i++) {
          const c = controls[i];
          if (!c || c === node || !isVisible(c)) continue;
          const cl = String(c.getAttribute("aria-label") || c.getAttribute("title") || "").trim();
          const ct = String(c.innerText || c.textContent || "").replace(/\s+/g, " ").trim();
          if ((cl && MODAL_CLOSE_LABEL_RE.test(cl)) || (ct && ct.length <= 12 && MODAL_CLOSE_TEXT_RE.test(ct))) {
            closeable = true;
            break;
          }
        }
      }
    } catch {}
    const cleanLabel = label ? scrubUrls(label.replace(/\s+/g, " ").trim()).slice(0, 60) : "";
    const role = (node.getAttribute("role") || "").trim().toLowerCase() || (node.tagName === "DIALOG" ? "dialog" : "");
    return {
      tag: node.tagName.toLowerCase(),
      role: role || undefined,
      kind,
      label: cleanLabel || undefined,
      closeable,
    };
  };

  const visitRoot = (root, includeRoot = false) => {
    if (!root || results.length >= limit) return;
    const stack = [];
    const children = includeRoot ? [root] : root.children || [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);

    while (stack.length > 0 && results.length < limit) {
      const node = stack.pop();
      if (!node || node.nodeType !== 1) continue;
      const tag = node.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") continue;

      const visibleNode = isVisible(node);
      if (visibleNode && !opts.root && activeModals.length < 3 && isExplicitActiveModal(node) && !hasRecordedModalAncestor(node)) {
        const mr = node.getBoundingClientRect();
        if (mr.bottom >= 0 && mr.top <= window.innerHeight && mr.right >= 0 && mr.left <= window.innerWidth) {
          recordedModalNodes.add(node);
          activeModals.push(inspectActiveModal(node));
        }
      }
      if (viewportOnly && visibleNode && viewportText.length < 500) {
        const r = node.getBoundingClientRect();
        if (r.bottom >= 0 && r.top <= innerHeight && r.right >= 0 && r.left <= innerWidth) {
          for (const child of node.childNodes) {
            if (child.nodeType === 3 && child.nodeValue.trim()) viewportText.push(child.nodeValue.trim());
          }
        }
      }
      if (visibleNode && isInteractive(node)) {
        const r = node.getBoundingClientRect();
        const inVp = r.bottom >= 0 && r.top <= window.innerHeight && r.right >= 0 && r.left <= window.innerWidth;
        if (!viewportOnly || inVp) {
          let refId = registry.byNode.get(node);
          if (refId === undefined) {
            refId = registry.nextId++;
            registry.byNode.set(node, refId);
          }
          registry.byId.set(refId, node);
          visible.add(node);
          const inputType = tag === "INPUT" ? (node.getAttribute("type") || "text").toLowerCase() : "";
          let value = "";
          if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
            value = inputType === "password"
              ? (node.value ? "••••" : "")
              : trimText(node.value || "", 80);
          }
          results.push({
            ref: refId,
            isNew: (registry.epoch > 1 && !registry.visible.has(node)) || undefined,
            focused: (node === node.getRootNode().activeElement) || undefined,
            tag: tag.toLowerCase(),
            type: inputType || undefined,
            role: (node.getAttribute("role") || "").toLowerCase() || undefined,
            name: labelFor(node),
            value: value || undefined,
            checked: (inputType === "checkbox" || inputType === "radio") ? Boolean(node.checked) : undefined,
            disabled: Boolean(node.disabled || node.getAttribute("aria-disabled") === "true") || undefined,
            href: tag === "A" && node.href ? scrubOneUrl(String(node.href).trim()).slice(0, 2048) : undefined,
            rect: {
              x: Math.round(r.left),
              y: Math.round(r.top),
              w: Math.round(r.width),
              h: Math.round(r.height),
            },
            inViewport: inVp,
          });
        }
      }

      if (node.shadowRoot) visitRoot(node.shadowRoot);
      const kids = node.children || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  };

  const root = opts.root || document.body || document.documentElement;
  if (!opts.root || isVisible(root)) visitRoot(root, true);
  if (!opts.root) registry.visible = visible;

  const rawBody = viewportOnly ? viewportText.join("\n") : (opts.root && !isVisible(root) ? "" : root?.innerText || "");
  const bodyExcerpt = scrubUrls(rawBody.replace(/\n{3,}/g, "\n\n").trim()).slice(0, 3000);
  const snapshotOut = {
    epoch: registry.epoch,
    documentId: registry.documentId,
    removedRefs,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    elements: results,
    excerpt: bodyExcerpt,
  };
  if (activeModals.length > 0) snapshotOut.activeModals = activeModals;
  return snapshotOut;
}
"""


DESKTOP_WIDTH = 1920
DESKTOP_HEIGHT = 1080
# Reference baseline for proportional overlay highlight-box thresholds (1000/1280 width, 600/800 height).
_OVERLAY_BOX_REF_WIDTH = 1280
_OVERLAY_BOX_REF_HEIGHT = 800
DEFAULT_CDP_CONNECT_TIMEOUT_MS = 8_000
CDP_TARGET_PROBE_TIMEOUT_S = 1.2
OVERLAY_PROBE_TIMEOUT_S = 0.6
POINTER_DIAG_BUDGET_S = 0.6
MIN_TRUSTED_TIMEOUT_MS = 100
MAX_TRUSTED_TIMEOUT_MS = 300_000
CONTEXT_COLLECT_TIMEOUT_S = 1.5
CONTEXT_MAX_EXCERPT_CHARS = 1200
CONTEXT_MAX_ELEMENTS = 45
MAX_CHILD_FRAMES = 16
CHILD_FRAME_EVAL_TIMEOUT_S = 0.8
CONTEXT_ELIGIBLE_ACTIONS = frozenset({
    "open",
    "new_tab",
    "click",
    "fill",
    "type",
    "press",
    "switch_tab",
    "back",
    "forward",
    "reload",
    "dialog",
})
CONTEXT_EXPLICIT_EXTRA_ACTIONS = frozenset({
    "wait",
    "scroll",
    "hover",
    "select",
    "close_tab",
    "url",
    "title",
})
FETCH_MAX_BODY_CHARS = 24_000
FETCH_ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
WAIT_ALLOWED_STATES = frozenset({"visible", "hidden"})
SNAPSHOT_ALLOWED_SCOPES = frozenset({"full_page", "viewport", "subtree"})

REF_VISIBILITY_CHECK_JS = r"""
([id, documentId]) => {
  const registry = window.__cdRefMap;
  const el = registry?.documentId === documentId && registry.byId.get(id);
  if (!el?.isConnected || el.ownerDocument !== document) return false;
  const cs = window.getComputedStyle(el);
  if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width >= 1 && r.height >= 1;
}
"""

BROWSER_FETCH_JS = (
    r"""
async (opts) => {
"""
    + _JS_URL_SCRUBBER_HELPERS
    + r"""
  const controller = new AbortController();
  const timeoutMs = Math.max(500, Math.min(30000, Number(opts.timeoutMs) || 10000));
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = {
      method: opts.method || "GET",
      credentials: "include",
      signal: controller.signal,
    };
    if (opts.headers && typeof opts.headers === "object" && Object.keys(opts.headers).length > 0) {
      init.headers = opts.headers;
    }
    if (opts.body !== undefined && opts.body !== null && init.method !== "GET" && init.method !== "HEAD") {
      init.body = opts.body;
    }
    const resp = await window.fetch(opts.url, init);
    const contentType = String((resp.headers && resp.headers.get && resp.headers.get("content-type")) || "");
    const mime = contentType.split(";")[0].trim().toLowerCase();
    const isText =
      !mime ||
      mime.startsWith("text/") ||
      mime.includes("json") ||
      mime.includes("xml") ||
      mime.includes("javascript") ||
      mime.includes("ecmascript") ||
      mime === "application/x-www-form-urlencoded" ||
      mime === "application/graphql";
    if (!isText) {
      const buf = await resp.arrayBuffer();
      return {
        ok: Boolean(resp.ok),
        status: Number(resp.status) || 0,
        statusText: String(resp.statusText || ""),
        url: scrubOneUrl(String(resp.url || opts.url)),
        contentType,
        binary: true,
        bytes: buf ? buf.byteLength : 0,
        body: "",
        truncated: false,
        urlsSanitized: true,
      };
    }
    const rawText = await resp.text();
    const bytes = typeof TextEncoder === "function" ? new TextEncoder().encode(rawText).length : rawText.length;
    const limit = Math.max(100, Number(opts.maxChars) || 24000);
    const truncated = rawText.length > limit;
    // Sanitize URLs BEFORE slicing to `limit` using a lookahead window; drop any ultra-long
    // unclosed URL token at the lookahead boundary to "[url_truncated]" (never leaks half-userinfo as host!).
    let windowText = rawText;
    if (truncated) {
      const lookLimit = Math.min(rawText.length, limit + 4096);
      let end = lookLimit;
      while (end < rawText.length && end < lookLimit + 2048 && !/[\s"<>]/.test(rawText[end])) end++;
      if (end < rawText.length && !/[\s"<>]/.test(rawText[end])) {
        let tokStart = end;
        while (tokStart > 0 && !/[\s"<>]/.test(rawText[tokStart - 1])) tokStart--;
        const tok = rawText.slice(tokStart, end);
        const uIdx = tok.search(/(?:https?|wss?|ftp):\/\//i);
        if (uIdx >= 0) {
          windowText = rawText.slice(0, tokStart + uIdx) + "[url_truncated]";
        } else {
          windowText = rawText.slice(0, end);
        }
      } else {
        windowText = rawText.slice(0, end);
      }
    }
    const cleanWindow = scrubUrls(windowText);
    let body = cleanWindow.length > limit ? cleanWindow.slice(0, limit) : cleanWindow;
    if (cleanWindow.length > limit) {
      // If slicing at `limit` cut inside an already-sanitized URL token, replace the cut fragment with `[url_truncated]`.
      let tStart = limit;
      while (tStart > 0 && !/[\s"<>]/.test(cleanWindow[tStart - 1])) tStart--;
      let tEnd = limit;
      while (tEnd < cleanWindow.length && !/[\s"<>]/.test(cleanWindow[tEnd])) tEnd++;
      const span = cleanWindow.slice(tStart, tEnd);
      const uIdx = span.search(/(?:https?|wss?|ftp):\/\//i);
      if (tEnd > limit && uIdx >= 0) {
        const prefix = cleanWindow.slice(0, tStart + uIdx);
        const marker = "[url_truncated]";
        body = prefix.length + marker.length <= limit
          ? prefix + marker
          : prefix.slice(0, Math.max(0, limit - marker.length)) + marker;
      }
    }
    return {
      ok: Boolean(resp.ok),
      status: Number(resp.status) || 0,
      statusText: String(resp.statusText || ""),
      url: scrubOneUrl(String(resp.url || opts.url)),
      contentType,
      binary: false,
      bytes,
      body,
      truncated,
      urlsSanitized: true,
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Fetch timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
"""
)
RESIZE_CDP_STEP_TIMEOUT_S = 0.45
RESIZE_CDP_TOTAL_TIMEOUT_S = 0.9
RESIZE_X11_STEP_TIMEOUT_S = 0.5
RESIZE_MAX_X11_WINDOWS = 12

FRAME_LOCAL_RECT_JS = r"""
(el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const cs = window.getComputedStyle(el);
  if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) {
    return null;
  }
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const bl = parseFloat(cs.borderLeftWidth) || 0;
  const bt = parseFloat(cs.borderTopWidth) || 0;
  const pl = parseFloat(cs.paddingLeft) || 0;
  const pt = parseFloat(cs.paddingTop) || 0;
  return {
    x: r.left + bl + pl,
    y: r.top + bt + pt,
    width: r.width,
    height: r.height,
  };
}
"""

ELEMENT_LOCAL_RECT_JS = r"""
(el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
"""

WINDOW_METRICS_JS = r"""
() => ({
  screenX: window.screenX,
  screenY: window.screenY,
  outerWidth: window.outerWidth,
  outerHeight: window.outerHeight,
  innerWidth: window.innerWidth,
  innerHeight: window.innerHeight,
  devicePixelRatio: window.devicePixelRatio || 1,
})
"""

ELEMENT_OVERLAY_PROBE_JS = r"""
(el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const r = el.getBoundingClientRect();
  const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  let offX = 0;
  let offY = 0;
  let topWin = win;
  try {
    while (topWin && topWin.parent && topWin.parent !== topWin) {
      const frame = topWin.frameElement;
      if (!frame) return null;
      const fr = frame.getBoundingClientRect();
      offX += fr.left;
      offY += fr.top;
      topWin = topWin.parent;
    }
    return {
      rect: { x: r.left + offX, y: r.top + offY, width: r.width, height: r.height },
      window: {
        screenX: topWin.screenX,
        screenY: topWin.screenY,
        outerWidth: topWin.outerWidth,
        outerHeight: topWin.outerHeight,
        innerWidth: topWin.innerWidth,
        innerHeight: topWin.innerHeight,
        devicePixelRatio: topWin.devicePixelRatio || 1,
      },
    };
  } catch {
    return null;
  }
}
"""

_POINTER_CLASSIFIER_HELPERS_JS = r"""
  const MODAL_ROLES = new Set(["dialog", "alertdialog"]);
  const NON_MODAL_ROLES = new Set([
    "navigation", "toolbar", "banner", "complementary", "contentinfo",
    "tablist", "menubar", "grid", "table", "row", "main", "region"
  ]);
  const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY", "OPTION"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox",
    "option", "checkbox", "radio", "switch", "tab", "menuitem",
    "menuitemcheckbox", "menuitemradio", "slider"
  ]);
  const LANDMARK_TAGS = new Set(["HEADER", "NAV", "ASIDE", "FOOTER", "MAIN", "TABLE", "THEAD", "TBODY", "TR", "TD", "TH"]);
  const SAFE_ROLES = new Set([
    "dialog", "alertdialog", "menu", "listbox", "combobox", "tooltip",
    "navigation", "toolbar", "banner", "complementary", "contentinfo",
    "tablist", "menubar", "grid", "table", "row", "main", "region",
    "button", "link", "tab", "menuitem", "presentation", "none"
  ]);

  const safeTag = (node) => {
    const t = String(node?.tagName || "").toLowerCase();
    return /^[a-z][a-z0-9-]{0,23}$/.test(t) ? t : "";
  };
  const safeRole = (node) => {
    const r = String(node?.getAttribute?.("role") || "").trim().toLowerCase();
    return SAFE_ROLES.has(r) ? r : "";
  };
  const parentOrHost = (node) => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (root && root !== node && root.host && root.host.nodeType === 1) return root.host;
    return null;
  };
  const containsDeep = (ancestor, descendant) => {
    if (!ancestor || !descendant) return false;
    for (let cur = descendant; cur; cur = parentOrHost(cur)) {
      if (cur === ancestor) return true;
    }
    return false;
  };
  const isInteractiveNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (INTERACTIVE_TAGS.has(node.tagName)) return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    const ti = node.getAttribute?.("tabindex");
    return ti !== null && ti !== "" && Number(ti) >= 0;
  };
  const parseZ = (cs) => {
    if (!cs) return 0;
    const n = Number(cs.zIndex);
    return Number.isFinite(n) ? n : 0;
  };
  const isExplicitModalNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === "DIALOG" && node.hasAttribute("open")) return true;
    if (String(node.getAttribute?.("aria-modal") || "").trim().toLowerCase() === "true") return true;
    try {
      if (typeof node.matches === "function" && node.matches(":modal")) return true;
    } catch {}
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (MODAL_ROLES.has(role)) return true;
    return false;
  };
  const MODAL_AUTH_RE = /(?:登录|登陆|扫码|二维码|手机号|注册|账号登录|微信登录|快捷登录|人机验证|安全验证|滑块验证|验证码|身份验证|sign\s*in|log\s*in|login|qr\s*code|scan\s*to|captcha|verify\s*you|two[- ]?factor|2fa|authenticate)/i;
  const MODAL_PAYMENT_RE = /(?:开通\s*vip|vip\s*专享|会员专享|开通会员|付费|立即购买|立即开通|升级会员|订阅|付费解锁|去支付|充值|subscribe|upgrade|paywall|membership|premium|checkout|purchase)/i;
  const MODAL_CONSENT_RE = /(?:cookie|隐私政策|隐私协议|用户协议|服务协议|同意并继续|全部接受|accept\s*all|privacy\s*policy|terms\s*of\s*service|consent)/i;
  const MODAL_CLOSE_LABEL_RE = /(?:close|dismiss|cancel|关闭|取消|跳过|暂不|以后再说|不登录|关闭弹窗)/i;
  const MODAL_CLOSE_TEXT_RE = /^(?:×|✕|✖|╳|x|关闭|取消|跳过|暂不|稍后|以后再说|close|cancel|dismiss|skip|no thanks)$/i;

  const findVisibleActiveModalInRoot = (root, win) => {
    if (!root || typeof root.querySelectorAll !== "function") return null;
    try {
      const nodes = root.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');
      for (const n of nodes) {
        if (!n || n.nodeType !== 1) continue;
        const cs = win.getComputedStyle(n);
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
        const rect = n.getBoundingClientRect();
        if (rect.width >= 2 && rect.height >= 2) return n;
      }
    } catch {}
    return null;
  };
  const hasVisibleActiveModalInRoot = (root, win) => Boolean(findVisibleActiveModalInRoot(root, win));
  const inspectModalSemantics = (modalNode, doc, win) => {
    let targetModal = modalNode;
    if (targetModal && !isExplicitModalNode(targetModal)) {
      const nr = typeof targetModal.getRootNode === "function" ? targetModal.getRootNode() : null;
      const found = findVisibleActiveModalInRoot(nr, win) || (nr !== doc ? findVisibleActiveModalInRoot(doc, win) : null);
      if (found) targetModal = found;
    }
    let modalKind = "generic";
    let modalCloseable = null;
    if (!targetModal || targetModal.nodeType !== 1) {
      return { modalKind, modalCloseable };
    }
    try {
      const hasAuthInput = typeof targetModal.querySelector === "function" && Boolean(
        targetModal.querySelector('input[type="password"], input[autocomplete*="one-time-code" i], input[autocomplete*="current-password" i]')
      );
      const ariaLabel = typeof targetModal.getAttribute === "function" ? String(targetModal.getAttribute("aria-label") || "") : "";
      let headingText = "";
      if (typeof targetModal.querySelector === "function") {
        const heading = targetModal.querySelector('h1, h2, h3, [role="heading"]');
        if (heading) headingText = String(heading.innerText || heading.textContent || "");
      }
      const bodyText = String(targetModal.innerText || targetModal.textContent || "").slice(0, 600);
      const sample = [ariaLabel, headingText, bodyText].filter(Boolean).join(" ");
      if (hasAuthInput || MODAL_AUTH_RE.test(sample)) modalKind = "auth";
      else if (MODAL_PAYMENT_RE.test(sample)) modalKind = "payment";
      else if (MODAL_CONSENT_RE.test(sample)) modalKind = "consent";

      if (typeof targetModal.querySelectorAll === "function") {
        modalCloseable = false;
        const controls = targetModal.querySelectorAll('button, [role="button"], a, [aria-label], [title]');
        for (let i = 0; i < controls.length && i < 60; i++) {
          const c = controls[i];
          if (!c || c === targetModal) continue;
          const cs = win.getComputedStyle ? win.getComputedStyle(c) : null;
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0)) continue;
          const cr = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : null;
          if (cr && (cr.width < 2 || cr.height < 2)) continue;
          const cl = typeof c.getAttribute === "function" ? String(c.getAttribute("aria-label") || c.getAttribute("title") || "").trim() : "";
          const ct = String(c.innerText || c.textContent || "").replace(/\s+/g, " ").trim();
          if ((cl && MODAL_CLOSE_LABEL_RE.test(cl)) || (ct && ct.length <= 12 && MODAL_CLOSE_TEXT_RE.test(ct))) {
            modalCloseable = true;
            break;
          }
        }
      }
    } catch {}
    return { modalKind, modalCloseable };
  };
  const isModalScrimNode = (node, doc, win, targetEl) => {
    if (!node || node.nodeType !== 1) return false;
    if (targetEl && containsDeep(node, targetEl)) return false;
    const cs = win.getComputedStyle(node);
    if (!cs || cs.position !== "fixed" || parseZ(cs) < 10) return false;
    const rect = node.getBoundingClientRect();
    const vpW = Math.max(1, win.innerWidth || 1);
    const vpH = Math.max(1, win.innerHeight || 1);
    if (rect.width < vpW * 0.9 || rect.height < vpH * 0.9) return false;
    // A modal scrim/backdrop is a non-interactive full-viewport layer paired with an active modal,
    // never a standalone fixed workspace container.
    try {
      if (node.querySelector("a,button,input,select,textarea,[role='button'],[role='link'],[role='textbox']")) return false;
    } catch {}
    if (String(node.textContent || "").trim().length > 48) return false;
    const nodeRoot = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (hasVisibleActiveModalInRoot(nodeRoot, win)) return true;
    if (nodeRoot !== doc && hasVisibleActiveModalInRoot(doc, win)) return true;
    return false;
  };
  const isModalNode = (node, doc, win, targetEl, allowScrim = true) => {
    if (isExplicitModalNode(node)) return true;
    if (allowScrim && isModalScrimNode(node, doc, win, targetEl)) return true;
    return false;
  };
  const isNonModalContainerNode = (node, win) => {
    if (!node || node.nodeType !== 1) return false;
    if (LANDMARK_TAGS.has(node.tagName)) return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (NON_MODAL_ROLES.has(role)) return true;
    const cs = win.getComputedStyle(node);
    if (cs) {
      const ov = [cs.overflow, cs.overflowX, cs.overflowY];
      if (ov.some((v) => v === "hidden" || v === "clip" || v === "auto" || v === "scroll")) return true;
      if (cs.position === "sticky") return true;
    }
    return false;
  };
  const deepHit = (rootDoc, x, y) => {
    let hit = rootDoc.elementFromPoint ? rootDoc.elementFromPoint(x, y) : null;
    let depth = 0;
    while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function" && depth < 8) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
      depth += 1;
    }
    return hit;
  };
  const classifyBlocker = (blocker, doc, win, targetAncestors, targetEl = null) => {
    let foundNonModalContainer = false;
    let modalNode = null;
    for (let cur = blocker; cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement; cur = parentOrHost(cur)) {
      if (targetAncestors && targetAncestors.has(cur)) break;
      if (isModalNode(cur, doc, win, targetEl, true)) {
        modalNode = cur;
        break;
      }
      if (isNonModalContainerNode(cur, win)) {
        foundNonModalContainer = true;
      }
    }
    if (modalNode) {
      const modalSem = inspectModalSemantics(modalNode, doc, win);
      return {
        category: "pointer_intercepted_modal",
        blockerTag: safeTag(modalNode) || safeTag(blocker),
        blockerRole: safeRole(modalNode) || safeRole(blocker),
        modalKind: modalSem.modalKind,
        modalCloseable: modalSem.modalCloseable,
      };
    }
    if (foundNonModalContainer || isInteractiveNode(blocker)) {
      return {
        category: "pointer_intercepted_non_modal",
        blockerTag: safeTag(blocker),
        blockerRole: safeRole(blocker),
      };
    }
    return {
      category: "pointer_intercepted_unknown",
      blockerTag: safeTag(blocker),
      blockerRole: safeRole(blocker),
    };
  };
"""

POINTER_INTERCEPT_DIAG_JS = (
    r"""
(el) => {
"""
    + _POINTER_CLASSIFIER_HELPERS_JS
    + r"""
  if (!el || !el.isConnected) {
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "", hitSelf: false, localPoint: null };
  }
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  const r = el.getBoundingClientRect();
  if (!r || r.width <= 0 || r.height <= 0) {
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "", hitSelf: false, localPoint: null };
  }
  const vx1 = Math.max(0, r.left);
  const vy1 = Math.max(0, r.top);
  const vx2 = Math.min(win.innerWidth || 0, r.right);
  const vy2 = Math.min(win.innerHeight || 0, r.bottom);
  if (vx2 <= vx1 || vy2 <= vy1) {
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "", hitSelf: false, localPoint: null };
  }
  const cx = (vx1 + vx2) / 2;
  const cy = (vy1 + vy2) / 2;

  const blocker = deepHit(doc, cx, cy);
  if (!blocker || blocker === doc.documentElement || blocker === doc.body) {
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "", hitSelf: false, localPoint: { x: cx, y: cy } };
  }
  if (blocker === el) {
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "", hitSelf: true, localPoint: { x: cx, y: cy } };
  }
  if (containsDeep(el, blocker)) {
    if (isExplicitModalNode(blocker)) {
      const modalSem = inspectModalSemantics(blocker, doc, win);
      return {
        category: "pointer_intercepted_modal",
        blockerTag: safeTag(blocker),
        blockerRole: safeRole(blocker),
        modalKind: modalSem.modalKind,
        modalCloseable: modalSem.modalCloseable,
        hitSelf: false,
        localPoint: { x: cx, y: cy },
      };
    }
    if (isInteractiveNode(blocker)) {
      return {
        category: "pointer_intercepted_non_modal",
        blockerTag: safeTag(blocker),
        blockerRole: safeRole(blocker),
        hitSelf: false,
        localPoint: { x: cx, y: cy },
      };
    }
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "", hitSelf: true, localPoint: { x: cx, y: cy } };
  }

  const targetAncestors = new Set();
  for (let a = el; a && a.nodeType === 1; a = parentOrHost(a)) {
    targetAncestors.add(a);
  }
  if (targetAncestors.has(blocker)) {
    // An ancestor directly intercepted the click (e.g. target has pointer-events: none).
    // Check explicit modal signals FIRST (including across Shadow DOM) so an aria-modal="true"
    // or <dialog open> ancestor is never prematurely misclassified as non_modal.
    if (isExplicitModalNode(blocker)) {
      const modalSem = inspectModalSemantics(blocker, doc, win);
      return {
        category: "pointer_intercepted_modal",
        blockerTag: safeTag(blocker),
        blockerRole: safeRole(blocker),
        modalKind: modalSem.modalKind,
        modalCloseable: modalSem.modalCloseable,
        hitSelf: false,
        localPoint: { x: cx, y: cy },
      };
    }
    const blockerIsNonModal = isNonModalContainerNode(blocker, win);
    let modalAnc = null;
    let nonModalAnc = blockerIsNonModal ? blocker : null;
    for (let cur = parentOrHost(blocker); cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement; cur = parentOrHost(cur)) {
      if (isExplicitModalNode(cur)) {
        modalAnc = cur;
        break;
      }
      if (!nonModalAnc && isNonModalContainerNode(cur, win)) {
        nonModalAnc = cur;
      }
    }
    if (modalAnc) {
      const modalSem = inspectModalSemantics(modalAnc, doc, win);
      return {
        category: "pointer_intercepted_modal",
        blockerTag: safeTag(modalAnc) || safeTag(blocker),
        blockerRole: safeRole(modalAnc) || safeRole(blocker),
        modalKind: modalSem.modalKind,
        modalCloseable: modalSem.modalCloseable,
        hitSelf: false,
        localPoint: { x: cx, y: cy },
      };
    }
    if (nonModalAnc || isInteractiveNode(blocker)) {
      return {
        category: "pointer_intercepted_non_modal",
        blockerTag: safeTag(blocker),
        blockerRole: safeRole(blocker),
        hitSelf: false,
        localPoint: { x: cx, y: cy },
      };
    }
    return {
      category: "pointer_intercepted_unknown",
      blockerTag: safeTag(blocker),
      blockerRole: safeRole(blocker),
      hitSelf: false,
      localPoint: { x: cx, y: cy },
    };
  }
  const classified = classifyBlocker(blocker, doc, win, targetAncestors, el);
  return { ...classified, hitSelf: false, localPoint: { x: cx, y: cy } };
}
"""
)

POINTER_POINT_DIAG_JS = (
    r"""
(pt) => {
"""
    + _POINTER_CLASSIFIER_HELPERS_JS
    + r"""
  if (!pt || typeof pt.x !== "number" || typeof pt.y !== "number") {
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "" };
  }
  const doc = document;
  const win = window;
  const blocker = deepHit(doc, pt.x, pt.y);
  if (!blocker || blocker === doc.documentElement || blocker === doc.body || blocker.tagName === "IFRAME") {
    return { category: "pointer_intercepted_unknown", blockerTag: "", blockerRole: "" };
  }
  return classifyBlocker(blocker, doc, win, null, null);
}
"""
)

# Read-only probe for benign non-modal placeholder overlays covering editable inputs
# (associated <label> or same-container placeholder <label>/<span>/<div> when zero modals are open).
BENIGN_INPUT_OVERLAY_PROBE_JS = r"""
(el) => {
  const NO = { isEditable: false, benignOverlay: false };
  if (!el || !el.isConnected || el.nodeType !== 1) return NO;
  const NON_TEXT_INPUT_TYPES = new Set([
    "hidden", "checkbox", "radio", "button", "submit", "reset", "image", "file", "range", "color"
  ]);
  const tag = String(el.tagName || "").toUpperCase();
  if (el.disabled || String(el.getAttribute?.("aria-disabled") || "").toLowerCase() === "true") return NO;
  const isEditable =
    tag === "TEXTAREA" ||
    (tag === "INPUT" && !NON_TEXT_INPUT_TYPES.has(String(el.getAttribute?.("type") || "text").trim().toLowerCase())) ||
    Boolean(el.isContentEditable);
  if (!isEditable) return NO;
  if ((tag === "INPUT" || tag === "TEXTAREA") && (el.readOnly === true || el.hasAttribute?.("readonly"))) {
    return { isEditable: true, readonly: true, benignOverlay: false };
  }

  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
  if (!r || r.width <= 0 || r.height <= 0) return { isEditable: true, benignOverlay: false };
  const vpW = Math.max(1, win.innerWidth || 0);
  const vpH = Math.max(1, win.innerHeight || 0);
  const vx1 = Math.max(0, r.left);
  const vy1 = Math.max(0, r.top);
  const vx2 = Math.min(vpW, r.right);
  const vy2 = Math.min(vpH, r.bottom);
  if (vx2 <= vx1 || vy2 <= vy1) return { isEditable: true, benignOverlay: false };
  const cx = (vx1 + vx2) / 2;
  const cy = (vy1 + vy2) / 2;

  const parentOrHost = (node) => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const rn = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (rn && rn !== node && rn.host && rn.host.nodeType === 1) return rn.host;
    return null;
  };
  const containsDeep = (anc, desc) => {
    if (!anc || !desc) return false;
    for (let cur = desc; cur; cur = parentOrHost(cur)) {
      if (cur === anc) return true;
    }
    return false;
  };
  const deepHit = (rootDoc, x, y) => {
    let hit = rootDoc.elementFromPoint ? rootDoc.elementFromPoint(x, y) : null;
    let depth = 0;
    while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function" && depth < 8) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
      depth += 1;
    }
    return hit;
  };
  const isExplicitModal = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === "DIALOG" && node.hasAttribute?.("open")) return true;
    if (String(node.getAttribute?.("aria-modal") || "").trim().toLowerCase() === "true") return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (role === "dialog" || role === "alertdialog") return true;
    try {
      if (typeof node.matches === "function" && node.matches(":modal")) return true;
    } catch {}
    return false;
  };
  const hasVisibleModalIn = (root) => {
    if (!root || typeof root.querySelectorAll !== "function") return false;
    try {
      const nodes = root.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');
      for (const n of nodes) {
        if (!n || n.nodeType !== 1) continue;
        const cs = win.getComputedStyle ? win.getComputedStyle(n) : null;
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
        const nr = n.getBoundingClientRect ? n.getBoundingClientRect() : null;
        if (nr && nr.width >= 2 && nr.height >= 2) return true;
      }
    } catch {}
    return false;
  };

  const blocker = deepHit(doc, cx, cy);
  if (!blocker || blocker === el || blocker === doc.body || blocker === doc.documentElement || containsDeep(el, blocker)) {
    return { isEditable: true, hitSelf: Boolean(blocker === el || containsDeep(el, blocker)), benignOverlay: false, localPoint: { x: cx, y: cy } };
  }

  // Strictly reject when ANY visible modal is open in the document or shadow root.
  const elRoot = typeof el.getRootNode === "function" ? el.getRootNode() : doc;
  if (hasVisibleModalIn(doc) || (elRoot && elRoot !== doc && hasVisibleModalIn(elRoot))) {
    return { isEditable: true, hitSelf: false, benignOverlay: false, hasActiveModal: true, localPoint: { x: cx, y: cy } };
  }

  const ALLOWED_OVERLAY_TAGS = new Set(["LABEL", "SPAN", "DIV"]);
  const ALLOWED_INLINE_TAGS = new Set(["LABEL", "SPAN", "DIV", "I", "EM", "STRONG", "SMALL", "P", "B"]);
  const FORBIDDEN_CONTAINER_TAGS = new Set(["BODY", "HTML", "MAIN", "HEADER", "NAV", "ASIDE", "FOOTER"]);
  const FORBIDDEN_INTERACTIVE_TAGS = new Set([
    "A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "OPTION", "IFRAME", "VIDEO", "CANVAS", "DIALOG"
  ]);
  const SAFE_NON_INTERACTIVE_ROLES = new Set(["", "presentation", "none"]);

  const isNodeDisqualified = (node) => {
    if (!node || node.nodeType !== 1) return true;
    if (isExplicitModal(node)) return true;
    if (FORBIDDEN_INTERACTIVE_TAGS.has(node.tagName)) return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (!SAFE_NON_INTERACTIVE_ROLES.has(role)) return true;
    const ti = node.getAttribute?.("tabindex");
    if (ti !== null && ti !== "" && Number(ti) >= 0) return true;
    const cs = win.getComputedStyle ? win.getComputedStyle(node) : null;
    if (cs && cs.position === "fixed") return true;
    return false;
  };

  const hasOtherInteractiveDescendants = (node) => {
    if (!node || typeof node.querySelectorAll !== "function") return false;
    try {
      const items = node.querySelectorAll(
        'a, button, input, select, textarea, iframe, dialog[open], [aria-modal="true"], ' +
        '[role="dialog"], [role="alertdialog"], [role="button"], [role="link"], [role="menu"], ' +
        '[role="listbox"], [role="menuitem"], [role="option"], [tabindex]:not([tabindex="-1"])'
      );
      for (const item of items) {
        if (item === el || containsDeep(el, item)) continue;
        return true;
      }
    } catch {}
    return false;
  };

  if (!ALLOWED_INLINE_TAGS.has(blocker.tagName) || isNodeDisqualified(blocker)) {
    return { isEditable: true, hitSelf: false, benignOverlay: false, localPoint: { x: cx, y: cy } };
  }

  const elAncestors = new Set();
  for (let a = el; a && a.nodeType === 1; a = parentOrHost(a)) elAncestors.add(a);

  // Verify no ancestor between blocker and shared container is modal, fixed, or interactive.
  let labelNode = null;
  let stepsUp = 0;
  for (let cur = blocker; cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement; cur = parentOrHost(cur)) {
    if (cur === el) break;
    if (!elAncestors.has(cur) && isNodeDisqualified(cur)) {
      return { isEditable: true, hitSelf: false, benignOverlay: false, localPoint: { x: cx, y: cy } };
    }
    if (!labelNode && stepsUp <= 4 && cur.tagName === "LABEL") {
      if (!isNodeDisqualified(cur)) labelNode = cur;
    }
    if (elAncestors.has(cur)) break;
    stepsUp += 1;
  }

  // Case A: Associated <label> (via label.control, for=id, el.labels, or wrapping <label><input></label>).
  if (labelNode && !hasOtherInteractiveDescendants(labelNode)) {
    const elId = String(el.id || "");
    const labelForId = String(labelNode.getAttribute?.("for") || "");
    const associated =
      labelNode.control === el ||
      (Boolean(elId) && labelForId === elId) ||
      containsDeep(labelNode, el) ||
      Boolean(el.labels && Array.prototype.indexOf.call(el.labels, labelNode) >= 0);
    if (associated) {
      const lr = labelNode.getBoundingClientRect ? labelNode.getBoundingClientRect() : null;
      if (!lr || (lr.width < vpW * 0.9 && lr.height < vpH * 0.5)) {
        return {
          isEditable: true,
          hitSelf: false,
          benignOverlay: true,
          overlayTag: "label",
          associatedLabel: true,
          localPoint: { x: cx, y: cy },
        };
      }
    }
  }

  // Case B: Non-modal placeholder <label>/<span>/<div> inside the same direct input container.
  let cand = labelNode || (ALLOWED_OVERLAY_TAGS.has(blocker.tagName) ? blocker : null);
  if (!cand && blocker.parentElement && ALLOWED_OVERLAY_TAGS.has(blocker.parentElement.tagName) && !isNodeDisqualified(blocker.parentElement)) {
    cand = blocker.parentElement;
  }
  if (!cand || !ALLOWED_OVERLAY_TAGS.has(cand.tagName) || isNodeDisqualified(cand) || hasOtherInteractiveDescendants(cand)) {
    return { isEditable: true, hitSelf: false, benignOverlay: false, localPoint: { x: cx, y: cy } };
  }
  if (String(cand.textContent || "").trim().length > 120) {
    return { isEditable: true, hitSelf: false, benignOverlay: false, localPoint: { x: cx, y: cy } };
  }
  const cr = cand.getBoundingClientRect ? cand.getBoundingClientRect() : null;
  if (!cr || cr.width <= 0 || cr.height <= 0) {
    return { isEditable: true, hitSelf: false, benignOverlay: false, localPoint: { x: cx, y: cy } };
  }
  if (
    cr.width > Math.max(r.width * 1.6, r.width + 80) ||
    cr.height > Math.max(r.height * 2.2, r.height + 40) ||
    cr.width >= vpW * 0.85 ||
    cr.height >= vpH * 0.5
  ) {
    return { isEditable: true, hitSelf: false, benignOverlay: false, localPoint: { x: cx, y: cy } };
  }

  const p1 = parentOrHost(el);
  const p2 = p1 ? parentOrHost(p1) : null;
  let sharedContainer = null;
  for (const parentCand of [p1, p2]) {
    if (!parentCand || parentCand.nodeType !== 1) continue;
    if (FORBIDDEN_CONTAINER_TAGS.has(parentCand.tagName)) continue;
    if (containsDeep(parentCand, cand)) {
      const sr = parentCand.getBoundingClientRect ? parentCand.getBoundingClientRect() : null;
      if (sr && sr.height <= Math.max(r.height * 4.0, 180) && sr.width <= Math.max(r.width * 2.5, 800)) {
        sharedContainer = parentCand;
        break;
      }
    }
  }
  if (!sharedContainer) {
    return { isEditable: true, hitSelf: false, benignOverlay: false, localPoint: { x: cx, y: cy } };
  }
  return {
    isEditable: true,
    hitSelf: false,
    benignOverlay: true,
    overlayTag: cand.tagName.toLowerCase(),
    associatedLabel: false,
    localPoint: { x: cx, y: cy },
  };
}
"""

TOP_FRAME_IFRAME_UNCOVERED_JS = r"""
(pt) => {
  if (!pt || typeof pt.x !== "number" || typeof pt.y !== "number") return false;
  const doc = document;
  const win = window;
  try {
    const modals = doc.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');
    for (const n of modals) {
      const cs = win.getComputedStyle(n);
      if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
      const r = n.getBoundingClientRect();
      if (r.width >= 2 && r.height >= 2) return false;
    }
  } catch {}
  let hit = doc.elementFromPoint ? doc.elementFromPoint(pt.x, pt.y) : null;
  let depth = 0;
  while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function" && depth < 8) {
    const inner = hit.shadowRoot.elementFromPoint(pt.x, pt.y);
    if (!inner || inner === hit) break;
    hit = inner;
    depth += 1;
  }
  return Boolean(hit && hit.tagName === "IFRAME");
}
"""

EDITABLE_FOCUS_STATE_JS = r"""
(el) => {
  if (!el || !el.isConnected) return { focused: false, stillCovered: true };
  const root = typeof el.getRootNode === "function" ? el.getRootNode() : null;
  const doc = el.ownerDocument || document;
  const focused = Boolean((root && root.activeElement === el) || (doc && doc.activeElement === el));
  if (!focused) return { focused: false, stillCovered: true };
  const win = doc.defaultView || window;
  const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
  if (!r || r.width <= 0 || r.height <= 0) return { focused: true, stillCovered: false };
  const vx1 = Math.max(0, r.left);
  const vy1 = Math.max(0, r.top);
  const vx2 = Math.min(win.innerWidth || 0, r.right);
  const vy2 = Math.min(win.innerHeight || 0, r.bottom);
  if (vx2 <= vx1 || vy2 <= vy1) return { focused: true, stillCovered: false };
  let hit = doc.elementFromPoint ? doc.elementFromPoint((vx1 + vx2) / 2, (vy1 + vy2) / 2) : null;
  let depth = 0;
  while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function" && depth < 8) {
    const inner = hit.shadowRoot.elementFromPoint((vx1 + vx2) / 2, (vy1 + vy2) / 2);
    if (!inner || inner === hit) break;
    hit = inner;
    depth += 1;
  }
  const stillCovered = Boolean(hit && hit !== el && !(typeof el.contains === "function" && el.contains(hit)));
  return { focused: true, stillCovered };
}
"""

# Read-only fast probe detecting non-modal hover-reveal targets (e.g. row/list/card action buttons
# hidden with opacity: 0 or covered by a sibling inside a row/card until the row/card is hovered).
# Strictly rejects whenever any visible active modal is present in the document or shadow root.
HOVER_REVEAL_PROBE_JS = r"""
(el) => {
  const NO = { shouldHover: false };
  if (!el || !el.isConnected || el.nodeType !== 1) return NO;
  if (el.disabled || String(el.getAttribute?.("aria-disabled") || "").trim().toLowerCase() === "true") return NO;

  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
  if (!r || r.width <= 0 || r.height <= 0) return NO;
  const vpW = Math.max(1, win.innerWidth || 0);
  const vpH = Math.max(1, win.innerHeight || 0);
  const vx1 = Math.max(0, r.left);
  const vy1 = Math.max(0, r.top);
  const vx2 = Math.min(vpW, r.right);
  const vy2 = Math.min(vpH, r.bottom);
  if (vx2 <= vx1 || vy2 <= vy1) return NO;
  const cx = (vx1 + vx2) / 2;
  const cy = (vy1 + vy2) / 2;

  const parentOrHost = (node) => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const rn = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (rn && rn !== node && rn.host && rn.host.nodeType === 1) return rn.host;
    return null;
  };
  const containsDeep = (anc, desc) => {
    if (!anc || !desc) return false;
    for (let cur = desc; cur; cur = parentOrHost(cur)) {
      if (cur === anc) return true;
    }
    return false;
  };
  const deepHit = (rootDoc, x, y) => {
    let hit = rootDoc.elementFromPoint ? rootDoc.elementFromPoint(x, y) : null;
    let depth = 0;
    while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function" && depth < 8) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
      depth += 1;
    }
    return hit;
  };
  const isExplicitModal = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === "DIALOG" && node.hasAttribute?.("open")) return true;
    if (String(node.getAttribute?.("aria-modal") || "").trim().toLowerCase() === "true") return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (role === "dialog" || role === "alertdialog") return true;
    try {
      if (typeof node.matches === "function" && node.matches(":modal")) return true;
    } catch {}
    return false;
  };
  const hasVisibleModalIn = (root) => {
    if (!root || typeof root.querySelectorAll !== "function") return false;
    try {
      const nodes = root.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');
      for (const n of nodes) {
        if (!n || n.nodeType !== 1) continue;
        const cs = win.getComputedStyle ? win.getComputedStyle(n) : null;
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
        const nr = n.getBoundingClientRect ? n.getBoundingClientRect() : null;
        if (nr && nr.width >= 2 && nr.height >= 2) return true;
      }
    } catch {}
    return false;
  };

  const hasVisibleModalAcrossRoots = (node) => {
    if (hasVisibleModalIn(doc)) return true;
    const seen = new Set([doc]);
    for (let cur = node; cur; cur = parentOrHost(cur)) {
      const root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      if (root && !seen.has(root)) {
        seen.add(root);
        if (hasVisibleModalIn(root)) return true;
      }
    }
    return false;
  };

  if (hasVisibleModalAcrossRoots(el)) {
    return { shouldHover: false, hasActiveModal: true };
  }
  for (let a = el; a && a.nodeType === 1; a = parentOrHost(a)) {
    if (isExplicitModal(a)) return { shouldHover: false, hasActiveModal: true };
  }

  // Feature A: compute cumulative effective opacity & hidden layer BEFORE blocker===el check
  // so unoccluded opacity:0 hover-reveal targets are also detected cleanly.
  let highestHiddenLayer = null;
  let effectiveOpacity = 1;
  let steps = 0;
  for (let cur = el; cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement && steps < 6; cur = parentOrHost(cur)) {
    if (cur.tagName === "MAIN") break;
    const cs = win.getComputedStyle ? win.getComputedStyle(cur) : null;
    if (cs) {
      const prevEffective = effectiveOpacity;
      const op = parseFloat(cs.opacity);
      if (Number.isFinite(op)) effectiveOpacity *= Math.max(0, Math.min(1, op));
      const isHiddenLayer =
        (Number.isFinite(op) && op <= 0.05) ||
        (prevEffective > 0.05 && effectiveOpacity <= 0.05) ||
        cs.visibility === "hidden" ||
        cs.pointerEvents === "none";
      if (isHiddenLayer) highestHiddenLayer = cur;
    }
    steps += 1;
  }
  const hasHiddenStyle = Boolean(highestHiddenLayer);

  const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "OPTION"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "checkbox", "radio", "switch", "textbox"
  ]);
  const isInteractive = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (INTERACTIVE_TAGS.has(node.tagName)) return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    return INTERACTIVE_ROLES.has(role);
  };

  const blocker = deepHit(doc, cx, cy);
  if (blocker && hasVisibleModalAcrossRoots(blocker)) {
    return { shouldHover: false, hasActiveModal: true };
  }
  if (blocker === el) {
    if (!hasHiddenStyle) return NO;
  } else if (blocker && containsDeep(el, blocker)) {
    if (isExplicitModal(blocker)) return { shouldHover: false, hasActiveModal: true };
    if (!isInteractive(blocker) && !hasHiddenStyle) return NO;
  }

  if (blocker && blocker !== doc.body && blocker !== doc.documentElement) {
    for (let cur = blocker; cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement; cur = parentOrHost(cur)) {
      if (isExplicitModal(cur)) return { shouldHover: false, hasActiveModal: true };
    }
    const bCs = win.getComputedStyle ? win.getComputedStyle(blocker) : null;
    const bRect = blocker.getBoundingClientRect ? blocker.getBoundingClientRect() : null;
    if (bCs && bCs.position === "fixed" && bRect && bRect.width >= vpW * 0.8 && bRect.height >= vpH * 0.8) {
      return NO;
    }
  }

  if ((!blocker || blocker === doc.body || blocker === doc.documentElement) && !hasHiddenStyle) {
    return NO;
  }

  const FORBIDDEN_HOVER_TAGS = new Set(["HTML", "BODY", "MAIN", "HEADER", "FOOTER"]);
  const SEMANTIC_ROW_TAGS = new Set(["LI", "TR", "ARTICLE"]);
  const SEMANTIC_ROW_ROLES = new Set(["row", "listitem", "option", "treeitem", "menuitem", "tab", "article", "gridcell"]);
  const GENERIC_WRAPPER_RE = /(?:^|[\s_-])(?:row|item|card|cell|tile|entry)(?:$|[\s_-])/i;

  const isVisibleHoverCandidate = (node) => {
    if (!node || node.nodeType !== 1 || !node.isConnected) return false;
    if (FORBIDDEN_HOVER_TAGS.has(node.tagName) || isExplicitModal(node)) return false;
    const cs = win.getComputedStyle ? win.getComputedStyle(node) : null;
    if (!cs || cs.display === "none" || cs.visibility === "hidden" || cs.pointerEvents === "none") return false;
    if (cs.position === "fixed") return false;
    const op = parseFloat(cs.opacity);
    if (Number.isFinite(op) && op <= 0.05) return false;
    const nr = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
    if (!nr || nr.width < 16 || nr.height < 12) return false;
    if (nr.height >= vpH * 0.85) return false;
    const nvx1 = Math.max(0, nr.left);
    const nvy1 = Math.max(0, nr.top);
    const nvx2 = Math.min(vpW, nr.right);
    const nvy2 = Math.min(vpH, nr.bottom);
    return nvx2 > nvx1 + 2 && nvy2 > nvy1 + 2;
  };

  const hasRepeatedSiblings = (node) => {
    const p = node.parentElement || node.parentNode;
    if (!p || p === doc.body || p === doc.documentElement) return false;
    if (p.nodeType !== 1 && p.nodeType !== 11) return false;
    let same = 0;
    for (let ch = p.firstElementChild; ch; ch = ch.nextElementSibling) {
      if (ch.tagName === node.tagName) {
        same += 1;
        if (same >= 2) return true;
      }
    }
    return false;
  };

  const isSemanticOrRowCard = (node) => {
    if (SEMANTIC_ROW_TAGS.has(node.tagName)) return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (SEMANTIC_ROW_ROLES.has(role)) return true;
    if ((node.tagName === "DIV" || node.tagName === "SECTION") && blocker && (blocker === node || containsDeep(node, blocker))) {
      if (hasRepeatedSiblings(node)) return true;
      const cls = typeof node.className === "string" ? node.className : "";
      if (cls && GENERIC_WRAPPER_RE.test(cls)) return true;
    }
    return false;
  };

  const startAnc = highestHiddenLayer ? parentOrHost(highestHiddenLayer) : parentOrHost(el);
  let bestSharedSemantic = null;
  let bestSemantic = null;
  let bestVisibleParent = null;
  let depth = 0;
  for (let cur = startAnc; cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement && depth < 8; cur = parentOrHost(cur)) {
    if (isVisibleHoverCandidate(cur)) {
      if (!bestVisibleParent) bestVisibleParent = cur;
      const sem = isSemanticOrRowCard(cur);
      const sharesBlocker = Boolean(blocker && (blocker === cur || containsDeep(cur, blocker)));
      if (sem && !bestSemantic) bestSemantic = cur;
      if (sem && sharesBlocker && !bestSharedSemantic) {
        bestSharedSemantic = cur;
        break;
      }
    }
    depth += 1;
  }

  let hoverContainer = null;
  if (hasHiddenStyle) {
    hoverContainer = bestSharedSemantic || bestSemantic || bestVisibleParent;
  } else {
    const bCs = blocker && blocker.nodeType === 1 && win.getComputedStyle ? win.getComputedStyle(blocker) : null;
    if (!bCs || bCs.position !== "fixed") {
      hoverContainer = bestSharedSemantic;
    }
  }
  if (!hoverContainer) return NO;

  // Reject if a non-shared fixed overlay outside hoverContainer is blocking the target (e.g. fixed navbar/drawer).
  if (blocker && blocker !== doc.body && blocker !== doc.documentElement && blocker !== hoverContainer && !containsDeep(hoverContainer, blocker)) {
    for (let cur = blocker; cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement; cur = parentOrHost(cur)) {
      if (cur === hoverContainer || containsDeep(cur, hoverContainer)) break;
      const curCs = win.getComputedStyle ? win.getComputedStyle(cur) : null;
      if (curCs && curCs.position === "fixed") return NO;
    }
  }

  const cr = hoverContainer.getBoundingClientRect();
  const cvx1 = Math.max(0, cr.left);
  const cvy1 = Math.max(0, cr.top);
  const cvx2 = Math.min(vpW, cr.right);
  const cvy2 = Math.min(vpH, cr.bottom);
  const cvw = cvx2 - cvx1;
  const cvh = cvy2 - cvy1;
  if (cvw <= 2 || cvh <= 2) return NO;

  const candidates = [
    [cvx1 + cvw * 0.5, cvy1 + cvh * 0.5],
    [cvx1 + Math.min(24, cvw * 0.25), cvy1 + cvh * 0.5],
    [cvx1 + cvw * 0.25, cvy1 + cvh * 0.5],
    [cvx1 + cvw * 0.75, cvy1 + cvh * 0.5],
  ];
  if (cx >= cvx1 && cx <= cvx2 && cy >= cvy1 && cy <= cvy2) {
    candidates.push([cx, cy]);
  }

  let chosenPt = null;
  for (const [px, py] of candidates) {
    const hit = deepHit(doc, px, py);
    if (!hit) continue;
    if (hit !== hoverContainer && !containsDeep(hoverContainer, hit)) continue;
    let modalHit = false;
    for (let h = hit; h && h.nodeType === 1 && h !== doc.body && h !== doc.documentElement; h = parentOrHost(h)) {
      if (isExplicitModal(h)) {
        modalHit = true;
        break;
      }
    }
    if (!modalHit) {
      chosenPt = { x: px, y: py };
      break;
    }
  }
  if (!chosenPt) return NO;

  return {
    shouldHover: true,
    hoverPoint: chosenPt,
    targetPoint: { x: cx, y: cy },
    hasHiddenStyle,
    containerTag: String(hoverContainer.tagName || "").toLowerCase(),
  };
}
"""

# Read-only post-hover verification: confirms zero active modals, effective opacity > 0.05,
# visible non-pointer-events-none target, and hit-test landing on target or its non-interactive child.
HOVER_REVEAL_VERIFY_JS = r"""
(el) => {
  if (!el || !el.isConnected || el.nodeType !== 1) return { ready: false, hasActiveModal: false, effectiveOpacity: 0 };
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;

  const parentOrHost = (node) => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const rn = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (rn && rn !== node && rn.host && rn.host.nodeType === 1) return rn.host;
    return null;
  };
  const containsDeep = (anc, desc) => {
    if (!anc || !desc) return false;
    for (let cur = desc; cur; cur = parentOrHost(cur)) {
      if (cur === anc) return true;
    }
    return false;
  };
  const deepHit = (rootDoc, x, y) => {
    let hit = rootDoc.elementFromPoint ? rootDoc.elementFromPoint(x, y) : null;
    let depth = 0;
    while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function" && depth < 8) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
      depth += 1;
    }
    return hit;
  };
  const isExplicitModal = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === "DIALOG" && node.hasAttribute?.("open")) return true;
    if (String(node.getAttribute?.("aria-modal") || "").trim().toLowerCase() === "true") return true;
    const role = String(node.getAttribute?.("role") || "").trim().toLowerCase();
    if (role === "dialog" || role === "alertdialog") return true;
    try {
      if (typeof node.matches === "function" && node.matches(":modal")) return true;
    } catch {}
    return false;
  };
  const hasVisibleModalIn = (root) => {
    if (!root || typeof root.querySelectorAll !== "function") return false;
    try {
      const nodes = root.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');
      for (const n of nodes) {
        if (!n || n.nodeType !== 1) continue;
        const cs = win.getComputedStyle ? win.getComputedStyle(n) : null;
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
        const nr = n.getBoundingClientRect ? n.getBoundingClientRect() : null;
        if (nr && nr.width >= 2 && nr.height >= 2) return true;
      }
    } catch {}
    return false;
  };

  const hasVisibleModalAcrossRoots = (node) => {
    if (hasVisibleModalIn(doc)) return true;
    const seen = new Set([doc]);
    for (let cur = node; cur; cur = parentOrHost(cur)) {
      const root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      if (root && !seen.has(root)) {
        seen.add(root);
        if (hasVisibleModalIn(root)) return true;
      }
    }
    return false;
  };

  if (hasVisibleModalAcrossRoots(el)) {
    return { ready: false, hasActiveModal: true, effectiveOpacity: 0 };
  }

  let effectiveOpacity = 1;
  for (let cur = el; cur && cur.nodeType === 1; cur = parentOrHost(cur)) {
    if (isExplicitModal(cur)) return { ready: false, hasActiveModal: true, effectiveOpacity: 0 };
    const cs = win.getComputedStyle ? win.getComputedStyle(cur) : null;
    if (!cs) continue;
    if (cs.display === "none" || cs.visibility === "hidden") {
      return { ready: false, hasActiveModal: false, effectiveOpacity: 0 };
    }
    const op = parseFloat(cs.opacity);
    if (Number.isFinite(op)) effectiveOpacity *= Math.max(0, Math.min(1, op));
    if (effectiveOpacity <= 0.05) {
      return { ready: false, hasActiveModal: false, effectiveOpacity };
    }
  }
  const selfCs = win.getComputedStyle ? win.getComputedStyle(el) : null;
  if (selfCs && selfCs.pointerEvents === "none") {
    return { ready: false, hasActiveModal: false, effectiveOpacity };
  }

  const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
  if (!r || r.width <= 0 || r.height <= 0) {
    return { ready: false, hasActiveModal: false, effectiveOpacity };
  }
  const vpW = Math.max(1, win.innerWidth || 0);
  const vpH = Math.max(1, win.innerHeight || 0);
  const vx1 = Math.max(0, r.left);
  const vy1 = Math.max(0, r.top);
  const vx2 = Math.min(vpW, r.right);
  const vy2 = Math.min(vpH, r.bottom);
  if (vx2 <= vx1 || vy2 <= vy1) {
    return { ready: false, hasActiveModal: false, effectiveOpacity };
  }

  const cx = (vx1 + vx2) / 2;
  const cy = (vy1 + vy2) / 2;
  const hit = deepHit(doc, cx, cy);
  if (!hit) return { ready: false, hasActiveModal: false, effectiveOpacity };
  if (hit === el) {
    return { ready: true, hasActiveModal: false, effectiveOpacity, localPoint: { x: cx, y: cy } };
  }
  if (containsDeep(el, hit)) {
    if (isExplicitModal(hit)) return { ready: false, hasActiveModal: true, effectiveOpacity };
    const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "OPTION"]);
    const INTERACTIVE_ROLES = new Set([
      "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "checkbox", "radio", "switch", "textbox"
    ]);
    const role = String(hit.getAttribute?.("role") || "").trim().toLowerCase();
    if (INTERACTIVE_TAGS.has(hit.tagName) || INTERACTIVE_ROLES.has(role)) {
      return { ready: false, hasActiveModal: false, effectiveOpacity };
    }
    return { ready: true, hasActiveModal: false, effectiveOpacity, localPoint: { x: cx, y: cy } };
  }
  return { ready: false, hasActiveModal: false, effectiveOpacity };
}
"""

_SAFE_MODAL_KINDS = frozenset({"auth", "payment", "consent", "generic"})
_SAFE_FOCUS_STRATEGIES = frozenset({"label_fallback", "direct_focus"})

_SAFE_BLOCKER_ROLES = frozenset({
    "dialog", "alertdialog", "menu", "listbox", "combobox", "tooltip",
    "navigation", "toolbar", "banner", "complementary", "contentinfo",
    "tablist", "menubar", "grid", "table", "row", "main", "region",
    "button", "link", "tab", "menuitem", "presentation", "none",
})
_POINTER_INTERCEPT_CATEGORIES = frozenset({
    "pointer_intercepted_modal",
    "pointer_intercepted_non_modal",
    "pointer_intercepted_unknown",
})
_STRUCTURED_ERROR_CATEGORIES = _POINTER_INTERCEPT_CATEGORIES | frozenset({
    "cross_tab_guard",
    "foreground_uncertain",
})
_SENSITIVE_QUERY_KEY_RE = re.compile(
    r"^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|oauth[_-]?token|"
    r"token|code|auth[_-]?code|secret|client[_-]?secret|api[_-]?key|apikey|key|sig|signature|"
    r"ticket|password|passwd|pwd|passcode|auth|authorization|session|session[_-]?id|sid|"
    r"cookie|jwt|bearer|credential|credentials|nonce|otp|pin|private[_-]?key|"
    r"x-amz-signature|x-amz-security-token|x-amz-credential)$",
    re.I,
)
_SENSITIVE_QUERY_VAL_RE = re.compile(r"^(?:sk-|gh[pousr]_|github_pat_|AKIA|Bearer\s+)", re.I)


_URL_SPLIT_SEP_CHARS = frozenset(",;')]}|([{")
_INTERNAL_PROTO_RE = re.compile(r"(?:https?|wss?|ftp)://", re.I)
_PROTO_OR_ESCAPED_RE = re.compile(r"(?:https?|wss?|ftp)(?::|\\u003a)(?:/|\\/|\\u002f){2}", re.I)
_ENCODED_PROTO_RE = re.compile(r"(?:https?|wss?|ftp)(?::|%(?:25)*3a)(?:/|%(?:25)*2f){2}", re.I)
_ENCODED_STRUCT_RE = re.compile(r"%(?:25)*(?:3a|2f|3f|23|26|3d|40)", re.I)
_HIDDEN_PATH_QH_RE = re.compile(r"%(?:25)*(?:3f|23)", re.I)
_OVER_ENCODED_QH_RE = re.compile(r"%(?:25)+(?:3f|23|3d|26)", re.I)
_UNSAFE_NESTED_URL_CHAR_RE = re.compile(r'[\s"<>\x00-\x1f\x7f]')
_JSON_PROTO_HINT_RE = re.compile(r"(?:https?|wss?|ftp)(?::|\\u003a)", re.I)
_ESCAPED_SLASH_RUN_RE = re.compile(r"(\\+)/")
_ESCAPED_U00_RUN_RE = re.compile(r"(\\+)u00([0-9a-fA-F]{2})")
_UNESCAPED_DQUOTE_RE = re.compile(r'(?:^|[^\\])(?:\\\\)*"')


def _may_contain_url(s: str) -> bool:
    if not s:
        return False
    if "://" in s or _PROTO_OR_ESCAPED_RE.search(s):
        return True
    t = s.strip()
    if ((t.startswith("{") and t.endswith("}")) or (t.startswith("[") and t.endswith("]"))) and _JSON_PROTO_HINT_RE.search(t):
        return True
    return False


def _normalize_json_escapes_in_chunk(raw_chunk: str) -> tuple[bool, str, bool]:
    if "\\/" not in raw_chunk and "\\u00" not in raw_chunk:
        return True, raw_chunk, False
    out = _ESCAPED_SLASH_RUN_RE.sub(lambda m: f"{m.group(1)[1:]}/" if (len(m.group(1)) % 2 == 1) else m.group(0), raw_chunk)
    unsafe = False

    def _repl_u00(m: re.Match[str]) -> str:
        nonlocal unsafe
        bs = m.group(1)
        if len(bs) % 2 == 0:
            return m.group(0)
        code = int(m.group(2), 16)
        if code <= 0x20 or code in (0x3C, 0x3E, 0x7F):
            unsafe = True
            return ""
        return f"{bs[1:]}{chr(code)}"

    out = _ESCAPED_U00_RUN_RE.sub(_repl_u00, out)
    if unsafe:
        return False, "[url_redacted]", True
    return True, out, True


def _first_proto_offset(s: str) -> int:
    m1 = _INTERNAL_PROTO_RE.search(s)
    m2 = _ENCODED_PROTO_RE.search(s)
    if m1 is not None and m2 is not None:
        return min(m1.start(), m2.start())
    if m1 is not None:
        return m1.start()
    if m2 is not None:
        return m2.start()
    return -1
_AMBIGUOUS_PATH_USERINFO_RE = re.compile(r"(?:https?|wss?|ftp)://[^\s\"<>/?#]*@", re.I)
_AMBIGUOUS_PATH_PROTO_TAIL_RE = re.compile(r"(?:https?|wss?|ftp)://.*$", re.I)
_WRAPPER_TRAIL_RES = {
    "'": re.compile(r"'[,.;:!?\])}]*$"),
    "(": re.compile(r"\)[,.;:!?\]]*$"),
    "[": re.compile(r"\][,.;:!?)]*$"),
    "{": re.compile(r"\}[,.;:!?)\]]*$"),
}
_SEP_PEEL_CHARS = frozenset(",.;:!?])}'([{|} ")


_ENCODE_URI_COMP_SAFE = "-_.!~*'()"
_OUTER_SQUOTE_LIST_SEP_RE = re.compile(r"'[,;|]*'$")


def _decode_converge(raw: str, max_layers: int = 2) -> str:
    from urllib.parse import unquote
    cur = raw
    for _ in range(max_layers):
        if "%" not in cur:
            break
        nxt = unquote(cur)
        if nxt == cur:
            break
        cur = nxt
    return cur


def _encode_layers(raw: str, layers: int) -> str:
    cur = raw
    for _ in range(layers):
        cur = quote(cur, safe=_ENCODE_URI_COMP_SAFE)
    return cur


def _decode_for_nested_url(raw: str, max_layers: int = 2) -> tuple[str, int, bool, bool]:
    """Decode layer-by-layer and STOP immediately once a plaintext protocol forms,
    preserving `%20` inside nested paths instead of prematurely decoding `%2520` to a space."""
    from urllib.parse import unquote
    cur = raw
    layers = 0
    for _ in range(max_layers):
        if "%" not in cur:
            break
        nxt = unquote(cur)
        if nxt == cur:
            break
        cur = nxt
        layers += 1
        if _INTERNAL_PROTO_RE.search(cur):
            return cur, layers, True, False
    return cur, layers, False, bool(_ENCODED_PROTO_RE.search(cur))


def _scrub_nested_encoded_component(raw: str, *, _depth: int = 0) -> tuple[bool, bool, str]:
    decoded, layers, has_proto, over_encoded = _decode_for_nested_url(raw, 2)
    if has_proto:
        if _depth >= 4 or _UNSAFE_NESTED_URL_CHAR_RE.search(decoded):
            return True, True, "[url_redacted]"
        clean_dec = sanitize_urls_in_text(decoded, _depth=_depth + 1)
        if clean_dec != decoded:
            return True, True, _encode_layers(clean_dec, layers)
        return True, False, raw
    if over_encoded:
        return True, True, "[url_redacted]"
    return False, False, raw


def _split_query_pairs(raw_query: str) -> list[str]:
    from urllib.parse import unquote
    raw_parts = raw_query.split("&")
    merged: list[str] = []
    i = 0
    n = len(raw_parts)
    while i < n:
        cur = raw_parts[i]
        eq = cur.find("=")
        if eq > 0:
            dec_k = unquote(cur[:eq]).strip()
            raw_v = cur[eq + 1:]
            if _SENSITIVE_QUERY_KEY_RE.match(dec_k):
                open_tok = (
                    '\\"'
                    if raw_v.startswith('\\"')
                    else "\\%22"
                    if raw_v.startswith("\\%22")
                    else '"'
                    if raw_v.startswith('"')
                    else "%22"
                    if raw_v.startswith("%22")
                    else ""
                )
                if open_tok and (len(raw_v) == len(open_tok) or not raw_v.endswith(open_tok)):
                    j = i + 1
                    while j < n and not raw_parts[j].endswith(open_tok):
                        j += 1
                    if j < n:
                        cur = "&".join(raw_parts[i : j + 1])
                        i = j
        merged.append(cur)
        i += 1
    return merged


def _scrub_nested_url_field(raw_field: str, *, _depth: int = 0) -> tuple[bool, str]:
    if not raw_field:
        return False, raw_field
    if "%" in raw_field:
        if "://" not in raw_field or _ENCODED_STRUCT_RE.search(raw_field):
            comp_handled, comp_changed, comp_val = _scrub_nested_encoded_component(raw_field, _depth=_depth)
            if comp_handled:
                if comp_changed:
                    return True, comp_val
                if "://" not in raw_field:
                    return False, raw_field
        if "://" in raw_field:
            if _depth >= 4:
                return True, "[url_redacted]"
            clean_v = sanitize_urls_in_text(raw_field, _depth=_depth + 1)
            if clean_v != raw_field:
                return True, clean_v
    elif "://" in raw_field:
        if _depth >= 4:
            return True, "[url_redacted]"
        clean_v = sanitize_urls_in_text(raw_field, _depth=_depth + 1)
        if clean_v != raw_field:
            return True, clean_v
    return False, raw_field


def _sanitize_query_string(raw_query: str, *, _depth: int = 0) -> tuple[bool, str]:
    if not raw_query:
        return False, raw_query
    from urllib.parse import unquote
    changed = False
    out_parts: list[str] = []
    for pair in _split_query_pairs(raw_query):
        if not pair:
            out_parts.append(pair)
            continue
        if "=" not in pair:
            val_check = _decode_converge(pair, 2)
            if _SENSITIVE_QUERY_VAL_RE.match(val_check.strip()):
                changed = True
                out_parts.append("REDACTED")
            else:
                p_changed, p_val = _scrub_nested_url_field(pair, _depth=_depth)
                if p_changed:
                    changed = True
                out_parts.append(p_val)
            continue
        eq = pair.find("=")
        if eq == 0:
            raw_v = pair[1:]
            val_check = _decode_converge(raw_v, 2)
            if _SENSITIVE_QUERY_VAL_RE.match(val_check.strip()):
                changed = True
                out_parts.append("=REDACTED")
            else:
                v_changed, v_val = _scrub_nested_url_field(raw_v, _depth=_depth)
                if v_changed:
                    changed = True
                    out_parts.append(f"={v_val}")
                else:
                    out_parts.append(pair)
            continue
        raw_k, raw_v = pair[:eq], pair[eq + 1:]
        dec_k = unquote(raw_k).strip()
        val_check = _decode_converge(raw_v, 2)
        if _SENSITIVE_QUERY_KEY_RE.match(dec_k) or _SENSITIVE_QUERY_VAL_RE.match(val_check.strip()):
            _, k_val = (
                _scrub_nested_url_field(raw_k, _depth=_depth) if ("://" in raw_k or "%" in raw_k) else (False, raw_k)
            )
            changed = True
            out_parts.append(f"{k_val}=REDACTED")
            continue
        enc_raw_k_needs_full = False
        if "%" in raw_k and _ENCODED_PROTO_RE.search(raw_k) and _HIDDEN_PATH_QH_RE.search(raw_k):
            dec_full_k = _decode_converge(raw_k, 2)
            sep_pos = max(dec_full_k.rfind("?"), dec_full_k.rfind("#"), dec_full_k.rfind("&"))
            enc_raw_k_needs_full = sep_pos >= 0 and "=" not in dec_full_k[sep_pos + 1:]
        if ("://" in raw_k and ("?" in raw_k or "#" in raw_k)) or enc_raw_k_needs_full:
            full_changed, full_val = _scrub_nested_url_field(pair, _depth=_depth)
            if full_changed:
                changed = True
                out_parts.append(full_val)
                continue
        k_changed, k_val = (
            _scrub_nested_url_field(raw_k, _depth=_depth) if ("://" in raw_k or "%" in raw_k) else (False, raw_k)
        )
        v_changed, v_val = _scrub_nested_url_field(raw_v, _depth=_depth)
        if k_changed or v_changed:
            changed = True
            out_parts.append(f"{k_val}={v_val}")
        else:
            out_parts.append(pair)
    return changed, "&".join(out_parts)


def _is_sensitive_url_prefix(prefix: str) -> bool:
    from urllib.parse import unquote
    last_part = prefix.rsplit("&", 1)[-1]
    if "=" not in last_part:
        return False
    raw_k, raw_v = last_part.split("=", 1)
    return "://" in raw_v and bool(_SENSITIVE_QUERY_KEY_RE.match(unquote(raw_k).strip()))


def _sanitize_hash_body(body: str, *, _depth: int = 0) -> tuple[bool, str]:
    if not body:
        return False, body
    if "?" in body:
        frag_prefix, frag_q = body.split("?", 1)
        if _is_sensitive_url_prefix(frag_prefix):
            return _sanitize_query_string(body, _depth=_depth)
        if "=" in frag_prefix:
            pf_changed, pf_val = _sanitize_query_string(frag_prefix, _depth=_depth)
        elif "%" in frag_prefix:
            pf_changed, pf_val = False, frag_prefix
            handled = False
            if "://" not in frag_prefix or _ENCODED_STRUCT_RE.search(frag_prefix):
                comp_handled, comp_changed, comp_val = _scrub_nested_encoded_component(frag_prefix, _depth=_depth)
                if comp_handled:
                    handled = True
                    if comp_changed:
                        pf_changed, pf_val = True, comp_val
            if (not handled or not pf_changed) and "://" in frag_prefix:
                pf_val = "[url_redacted]" if _depth >= 4 else sanitize_urls_in_text(frag_prefix, _depth=_depth + 1)
                pf_changed = pf_val != frag_prefix
        elif "://" in frag_prefix:
            pf_val = "[url_redacted]" if _depth >= 4 else sanitize_urls_in_text(frag_prefix, _depth=_depth + 1)
            pf_changed = pf_val != frag_prefix
        else:
            pf_changed, pf_val = False, frag_prefix
        q_changed, q_val = _sanitize_query_string(frag_q, _depth=_depth)
        return (pf_changed or q_changed), f"{pf_val}?{q_val}"
    if "=" in body:
        return _sanitize_query_string(body, _depth=_depth)
    if "%" in body:
        if "://" not in body or _ENCODED_STRUCT_RE.search(body):
            comp_handled, comp_changed, comp_val = _scrub_nested_encoded_component(body, _depth=_depth)
            if comp_handled:
                if comp_changed:
                    return True, comp_val
                if "://" not in body:
                    return False, body
    if "://" in body:
        clean_b = "[url_redacted]" if _depth >= 4 else sanitize_urls_in_text(body, _depth=_depth + 1)
        return (clean_b != body), clean_b
    return False, body


def _scrub_hidden_path_suffix(suffix: str, *, _depth: int = 0) -> str:
    if _depth >= 4 or _OVER_ENCODED_QH_RE.search(suffix):
        return "[url_redacted]"
    from urllib.parse import unquote
    dec_suffix = unquote(suffix)
    if _UNSAFE_NESTED_URL_CHAR_RE.search(dec_suffix):
        return "[url_redacted]"
    if dec_suffix.startswith("?"):
        h_pos = dec_suffix.find("#")
        if h_pos >= 0:
            _, q_val = _sanitize_query_string(dec_suffix[1:h_pos], _depth=_depth + 1)
            _, h_val = _sanitize_hash_body(dec_suffix[h_pos + 1:], _depth=_depth + 1)
            clean_dec = f"?{q_val}#{h_val}"
        else:
            _, q_val = _sanitize_query_string(dec_suffix[1:], _depth=_depth + 1)
            clean_dec = f"?{q_val}"
        if clean_dec != dec_suffix:
            return _encode_layers(clean_dec, 1)
    elif dec_suffix.startswith("#"):
        _, h_val = _sanitize_hash_body(dec_suffix[1:], _depth=_depth + 1)
        clean_dec = f"#{h_val}"
        if clean_dec != dec_suffix:
            return _encode_layers(clean_dec, 1)
    return suffix


def _scrub_cross_segment_encoded_path(p: str, handled_segs: set[int], *, _depth: int = 0) -> str:
    if "%" not in p:
        return p
    check_path = (
        "/".join("[seg_ok]" if idx in handled_segs else s for idx, s in enumerate(p.split("/")))
        if handled_segs
        else p
    )
    if "%" not in check_path:
        return p
    dec_check, _, has_proto, over_encoded = _decode_for_nested_url(check_path, 2)
    if has_proto:
        if _depth >= 4 or _UNSAFE_NESTED_URL_CHAR_RE.search(dec_check):
            return "/[url_redacted]"
        dec_orig, _, orig_has_proto, _ = _decode_for_nested_url(p, 2)
        if not orig_has_proto or _UNSAFE_NESTED_URL_CHAR_RE.search(dec_orig):
            return "/[url_redacted]"
        clean_whole = sanitize_urls_in_text(dec_orig, _depth=_depth + 1)
        if clean_whole != dec_orig:
            return clean_whole.replace("?", "%3F").replace("#", "%23")
    elif over_encoded:
        return "/[url_redacted]"
    return p


def _sanitize_embedded_path_urls(path: str, *, _depth: int = 0) -> tuple[bool, str]:
    if "://" not in path and "%" not in path:
        return False, path
    out_path = path
    handled_segs: set[int] = set()
    early_hidden_split = -1
    if "%" in out_path:
        segs = out_path.split("/")
        seg_changed = False
        char_off = 0
        for i, seg in enumerate(segs):
            if seg and "%" in seg:
                hm = _HIDDEN_PATH_QH_RE.search(seg)
                p_off = _first_proto_offset(seg)
                if hm is not None and (p_off < 0 or hm.start() < p_off):
                    early_hidden_split = char_off + hm.start()
                    break
                comp_handled, comp_changed, comp_val = _scrub_nested_encoded_component(seg, _depth=_depth)
                if comp_handled:
                    handled_segs.add(i)
                    if comp_changed:
                        segs[i] = comp_val
                        seg_changed = True
            char_off += len(segs[i]) + 1
        if seg_changed:
            out_path = "/".join(segs)
    lit_m = _INTERNAL_PROTO_RE.search(out_path)
    lit_proto_off = lit_m.start() if lit_m is not None else -1
    if early_hidden_split >= 0 and (lit_proto_off < 0 or early_hidden_split < lit_proto_off):
        prefix = _scrub_cross_segment_encoded_path(out_path[:early_hidden_split], handled_segs, _depth=_depth)
        clean_suffix = _scrub_hidden_path_suffix(out_path[early_hidden_split:], _depth=_depth)
        rebuilt_path = f"{prefix}{clean_suffix}"
        return (rebuilt_path != path), rebuilt_path
    if "://" in out_path:
        if _depth >= 4:
            out_path = _AMBIGUOUS_PATH_PROTO_TAIL_RE.sub("[url_redacted]", out_path)
        else:
            if "%" in out_path and _ENCODED_STRUCT_RE.search(out_path):
                dec_whole, _, has_proto, _ = _decode_for_nested_url(out_path, 2)
                if has_proto:
                    if _UNSAFE_NESTED_URL_CHAR_RE.search(dec_whole):
                        out_path = _AMBIGUOUS_PATH_PROTO_TAIL_RE.sub("[url_redacted]", out_path)
                    else:
                        clean_whole = sanitize_urls_in_text(dec_whole, _depth=_depth + 1)
                        if clean_whole != dec_whole:
                            out_path = clean_whole.replace("?", "%3F").replace("#", "%23")
                        else:
                            out_path = sanitize_urls_in_text(out_path, _depth=_depth + 1)
                else:
                    out_path = sanitize_urls_in_text(out_path, _depth=_depth + 1)
            else:
                out_path = sanitize_urls_in_text(out_path, _depth=_depth + 1)
            if _AMBIGUOUS_PATH_USERINFO_RE.search(out_path):
                out_path = _AMBIGUOUS_PATH_PROTO_TAIL_RE.sub("[url_redacted]", out_path)
    elif "%" in out_path:
        out_path = _scrub_cross_segment_encoded_path(out_path, handled_segs, _depth=_depth)
    if "%" in out_path:
        segs = out_path.split("/")
        char_off = 0
        split_idx = -1
        for i, seg in enumerate(segs):
            if i not in handled_segs and "%" in seg:
                hm = _HIDDEN_PATH_QH_RE.search(seg)
                if hm is not None:
                    split_idx = char_off + hm.start()
                    break
            char_off += len(seg) + 1
        if split_idx >= 0:
            out_path = f"{out_path[:split_idx]}{_scrub_hidden_path_suffix(out_path[split_idx:], _depth=_depth)}"
    return (out_path != path), out_path


def _sanitize_malformed_url_fallback(trimmed: str, *, _depth: int = 0) -> str:
    """Conservative exception-free URL scrubber when urlparse/port parsing fails.
    Never returns an unparsed scheme://... string verbatim."""
    m = re.match(r"^((?:https?|wss?|ftp)://)([^/?#]+)(.*)$", trimmed, re.I)
    if not m:
        return "[url_redacted]"
    scheme_prefix, authority, rest = m.group(1), m.group(2), m.group(3) or ""
    if "@" in authority:
        authority = authority.rsplit("@", 1)[1]
    if not authority or authority.startswith(":"):
        return "[url_redacted]"
    h_pos = rest.find("#")
    before_hash = rest[:h_pos] if h_pos >= 0 else rest
    hash_part = rest[h_pos + 1:] if h_pos >= 0 else ""
    q_pos = before_hash.find("?")
    path_part = before_hash[:q_pos] if q_pos >= 0 else before_hash
    _, path_part = _sanitize_embedded_path_urls(path_part, _depth=_depth)
    query_suffix = ""
    if q_pos >= 0:
        _, q_val = _sanitize_query_string(before_hash[q_pos + 1:], _depth=_depth)
        query_suffix = f"?{q_val}"
    if hash_part:
        _, hash_part = _sanitize_hash_body(hash_part, _depth=_depth)
    hash_suffix = f"#{hash_part}" if h_pos >= 0 else ""
    return f"{scheme_prefix}{authority}{path_part}{query_suffix}{hash_suffix}"


def _sanitize_single_url(raw_url: str, *, _depth: int = 0) -> str:
    trimmed = raw_url.strip()
    if not trimmed or not re.match(r"^(?:https?|wss?|ftp)://", trimmed, re.I):
        return raw_url
    try:
        parsed = urlparse(trimmed)
        scheme = (parsed.scheme or "").lower()
        host = parsed.hostname or ""
    except Exception:
        return _sanitize_malformed_url_fallback(trimmed, _depth=_depth)
    if scheme not in ("http", "https", "ws", "wss", "ftp") or not host:
        return _sanitize_malformed_url_fallback(trimmed, _depth=_depth)
    changed = bool(parsed.username or parsed.password)
    if ":" in host and not host.startswith("["):
        host_fmt = f"[{host}]"
    else:
        host_fmt = host
    try:
        port_val = parsed.port
        authority = f"{host_fmt}:{port_val}" if port_val else host_fmt
    except ValueError:
        raw_netloc = parsed.netloc or host_fmt
        if "@" in raw_netloc:
            raw_netloc = raw_netloc.rsplit("@", 1)[1]
            changed = True
        authority = raw_netloc
    path = parsed.path or ""
    p_changed, path = _sanitize_embedded_path_urls(path, _depth=_depth)
    if p_changed:
        changed = True
    clean_query = parsed.query
    if parsed.query:
        q_changed, q_val = _sanitize_query_string(parsed.query, _depth=_depth)
        if q_changed:
            clean_query = q_val
            changed = True
    clean_frag = parsed.fragment
    if parsed.fragment:
        f_changed, f_val = _sanitize_hash_body(parsed.fragment, _depth=_depth)
        if f_changed:
            clean_frag = f_val
            changed = True
    if not changed:
        return raw_url
    rebuilt = f"{scheme}://{authority}{path}"
    if clean_query:
        rebuilt += f"?{clean_query}"
    if clean_frag:
        rebuilt += f"#{clean_frag}"
    return rebuilt


def _peel_wrapper_trail(seg: str, lead_ch: str) -> tuple[str, str]:
    rx = _WRAPPER_TRAIL_RES.get(lead_ch)
    if rx is None or not seg:
        return seg, ""
    tm = rx.search(seg)
    if tm is None:
        return seg, ""
    return seg[: tm.start()], tm.group(0)


def _is_blocked_split_in_param_value(chunk: str, seg_start: int, split_pos: int, lead_ch: str) -> bool:
    """Prevent splitting inside a query/hash parameter value (e.g. `?token=(https://files.test/PRIVATE)&ok=1`),
    while preserving explicit list separators between adjacent URLs (`url1,url2`, `'url1','url2'`)."""
    prefix = chunk[seg_start:split_pos]
    if "?" not in prefix and "#" not in prefix:
        return False
    p_start = max(prefix.rfind("?"), prefix.rfind("#"), prefix.rfind("&"))
    active_param = prefix[p_start + 1:]
    eq_idx = active_param.find("=")
    if eq_idx <= 0:
        return False
    val_prefix = active_param[eq_idx + 1:]
    prev_ch = chunk[split_pos - 1]
    if lead_ch == "'" and _OUTER_SQUOTE_LIST_SEP_RE.search(val_prefix):
        return False
    outer_close = ")" if lead_ch == "(" else "]" if lead_ch == "[" else "}" if lead_ch == "{" else ""
    depth_b = 0
    for c in val_prefix:
        if c in ("(", "[", "{"):
            depth_b += 1
        elif c in (")", "]", "}"):
            if depth_b > 0:
                depth_b -= 1
            elif outer_close and c == outer_close:
                return False
    if prev_ch in ("(", "[", "{", "'", '"'):
        return True
    if lead_ch != "'" and val_prefix.startswith("'") and (val_prefix.count("'") % 2 == 1):
        return True
    if lead_ch != '"' and val_prefix.startswith('"') and (val_prefix.count('"') % 2 == 1):
        return True
    if val_prefix.startswith('\\"') and (val_prefix.count('\\"') % 2 == 1):
        return True
    return depth_b > 0


def _ends_with_sensitive_param_eq(prefix: str) -> bool:
    p = prefix
    if "\\u00" in p:
        ok, norm_p, _ = _normalize_json_escapes_in_chunk(p)
        if not ok:
            return False
        p = norm_p
    if not p.endswith("=") or ("?" not in p and "#" not in p):
        return False
    from urllib.parse import unquote
    p_start = max(p.rfind("?"), p.rfind("#"), p.rfind("&"))
    raw_k = p[p_start + 1 : -1]
    return bool(raw_k) and bool(_SENSITIVE_QUERY_KEY_RE.match(unquote(raw_k).strip()))


def _is_escaped_at(raw: str, pos: int) -> bool:
    bs = 0
    i = pos - 1
    while i >= 0 and raw[i] == "\\":
        bs += 1
        i -= 1
    return (bs % 2) == 1


def _scan_unclosed_sensitive_quote_end(raw: str, start_pos: int, outer_close: str) -> int:
    n = len(raw)
    k = start_pos
    while k < n:
        c = raw[k]
        if c.isspace() or c in "<>&#,}]":
            break
        if outer_close and c == outer_close:
            break
        if c == '"' and not _is_escaped_at(raw, k):
            break
        k += 1
    return k


def _scan_url_chunk_end(raw: str, start: int, lead_ch: str) -> int:
    n = len(raw)
    pos = start
    while pos < n and not raw[pos].isspace() and raw[pos] not in '"<>':
        pos += 1
    outer_close = (
        ")" if lead_ch == "(" else "]" if lead_ch == "[" else "}" if lead_ch == "{" else "'" if lead_ch == "'" else ""
    )
    while pos < n and raw[pos] == '"':
        if _is_escaped_at(raw, pos):
            if lead_ch == '"':
                pos += 1
                while pos < n and not raw[pos].isspace() and raw[pos] not in '"<>':
                    pos += 1
                continue
            if not _ends_with_sensitive_param_eq(raw[start : pos - 1]):
                break
            close_pos = raw.find('"', pos + 1)
            if close_pos >= 0 and not _is_escaped_at(raw, close_pos):
                inner_unesc = raw[pos + 1 : close_pos]
                if not any(c.isspace() or c in "<>" for c in inner_unesc):
                    pos = close_pos
                else:
                    unclosed_end = _scan_unclosed_sensitive_quote_end(raw, pos + 1, outer_close)
                    if unclosed_end > pos + 1:
                        pos = unclosed_end
                break
            paired_ok = False
            if close_pos >= 0:
                inner = raw[pos + 1 : close_pos - 1]
                after_ch = raw[close_pos + 1] if (close_pos + 1) < n else ""
                valid_after = (
                    after_ch == ""
                    or after_ch in ("&", "#", '"')
                    or after_ch.isspace()
                    or (outer_close != "" and after_ch == outer_close)
                )
                if not any(c.isspace() or c in "<>" for c in inner) and valid_after:
                    paired_ok = True
                    pos = close_pos + 1
                    while pos < n and not raw[pos].isspace() and raw[pos] not in '"<>':
                        pos += 1
            if paired_ok:
                continue
            unclosed_end = _scan_unclosed_sensitive_quote_end(raw, pos + 1, outer_close)
            if unclosed_end > pos + 1:
                pos = unclosed_end
                if pos < n and raw[pos] in ("&", "#"):
                    while pos < n and not raw[pos].isspace() and raw[pos] not in '"<>':
                        pos += 1
                    continue
            break
        if lead_ch == '"':
            break
        if not _ends_with_sensitive_param_eq(raw[start:pos]):
            break
        close_pos = raw.find('"', pos + 1)
        paired_ok = False
        if close_pos >= 0:
            inner = raw[pos + 1 : close_pos]
            after_ch = raw[close_pos + 1] if (close_pos + 1) < n else ""
            valid_after = (
                after_ch == ""
                or after_ch in ("&", "#")
                or after_ch.isspace()
                or (outer_close != "" and after_ch == outer_close)
            )
            if not any(c.isspace() or c in "<>" for c in inner) and valid_after:
                paired_ok = True
                pos = close_pos + 1
                while pos < n and not raw[pos].isspace() and raw[pos] not in '"<>':
                    pos += 1
        if paired_ok:
            continue
        unclosed_end = _scan_unclosed_sensitive_quote_end(raw, pos + 1, outer_close)
        if unclosed_end > pos + 1:
            pos = unclosed_end
            if pos < n and raw[pos] in ("&", "#"):
                while pos < n and not raw[pos].isspace() and raw[pos] not in '"<>':
                    pos += 1
                continue
        break
    return pos


def _reject_json_constant(_val: str) -> Any:
    raise ValueError("Non-standard JSON constant")


def _try_sanitize_json_text(raw: str, *, _depth: int = 0, _json_depth: int = 0) -> Optional[str]:
    if _json_depth >= 2 or len(raw.encode("utf-8", errors="replace")) > 262144:
        return None
    trimmed = raw.strip()
    is_obj = trimmed.startswith("{") and trimmed.endswith("}")
    is_arr = trimmed.startswith("[") and trimmed.endswith("]")
    if not (is_obj or is_arr):
        return None
    try:
        parsed = json.loads(trimmed, parse_constant=_reject_json_constant)
    except Exception:
        return None
    if not isinstance(parsed, (dict, list)):
        return None
    changed = False
    visited = 1
    stack: list[tuple[Any, int]] = [(parsed, 0)]
    while stack:
        node, d = stack.pop()
        if d > 32:
            return None
        if isinstance(node, list):
            for i, item in enumerate(node):
                visited += 1
                if visited > 10000:
                    return None
                if isinstance(item, str):
                    if _may_contain_url(item):
                        clean = sanitize_urls_in_text(item, _depth=_depth, _json_depth=_json_depth + 1)
                        if clean != item:
                            node[i] = clean
                            changed = True
                elif isinstance(item, float) and not math.isfinite(item):
                    node[i] = None
                    changed = True
                elif isinstance(item, (dict, list)):
                    if d + 1 > 32:
                        return None
                    stack.append((item, d + 1))
        else:
            key_renamed = False
            rebuilt_items: list[tuple[str, Any]] = []
            for k, val in list(node.items()):
                visited += 1
                if visited > 10000:
                    return None
                nk = k
                if isinstance(k, str) and _may_contain_url(k):
                    ck = sanitize_urls_in_text(k, _depth=_depth, _json_depth=_json_depth + 1)
                    if ck != k:
                        nk = ck
                        key_renamed = True
                        changed = True
                nv = val
                if isinstance(val, str):
                    if _may_contain_url(val):
                        cv = sanitize_urls_in_text(val, _depth=_depth, _json_depth=_json_depth + 1)
                        if cv != val:
                            nv = cv
                            changed = True
                elif isinstance(val, float) and not math.isfinite(val):
                    nv = None
                    changed = True
                elif isinstance(val, (dict, list)):
                    if d + 1 > 32:
                        return None
                    stack.append((val, d + 1))
                rebuilt_items.append((nk, nv))
            if key_renamed:
                node.clear()
                for nk, nv in rebuilt_items:
                    node[nk] = nv
            else:
                for nk, nv in rebuilt_items:
                    if node[nk] is not nv:
                        node[nk] = nv
    if not changed:
        return raw
    try:
        serialized = json.dumps(parsed, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    except Exception:
        return None
    lead_ws = raw[: raw.find(trimmed[0])]
    trail_ws = raw[raw.rfind(trimmed[-1]) + 1 :]
    return f"{lead_ws}{serialized}{trail_ws}"


def _scrub_url_chunk(chunk: str, lead_before_chunk: str, *, _depth: int = 0) -> str:
    # Split adjacent spaceless URLs ONLY when a subsequent protocol immediately follows an explicit
    # separator outside an active parameter value's brackets/quotes (so `?token=(https://files.test/PRIVATE)&ok=1`
    # stays intact -> `?token=REDACTED&ok=1` while `https://a.test/,https://o'neil:p@...` still splits cleanly!).
    splits: list[int] = []
    cur_seg_start = 0
    cur_lead_ch = lead_before_chunk
    for pm in _INTERNAL_PROTO_RE.finditer(chunk):
        pos = pm.start()
        if (
            pos > 0
            and chunk[pos - 1] in _URL_SPLIT_SEP_CHARS
            and not _is_blocked_split_in_param_value(chunk, cur_seg_start, pos, cur_lead_ch)
        ):
            splits.append(pos)
            cur_seg_start = pos
            cur_lead_ch = chunk[pos - 1]
    if not splits:
        url_part, trail = _peel_wrapper_trail(chunk, lead_before_chunk)
        return _sanitize_single_url(url_part, _depth=_depth) + trail

    parts: list[str] = []
    seg_start = 0
    lead_ch = lead_before_chunk
    for i in range(len(splits) + 1):
        raw_end = splits[i] if i < len(splits) else len(chunk)
        seg_end = raw_end
        sep = ""
        if i < len(splits):
            cut = raw_end
            min_end = seg_start + 8
            while cut > min_end and chunk[cut - 1] in _SEP_PEEL_CHARS:
                cut -= 1
            seg_end = cut
            sep = chunk[cut:raw_end]
        seg = chunk[seg_start:seg_end]
        url_part, trail = _peel_wrapper_trail(seg, lead_ch)
        parts.append(_sanitize_single_url(url_part, _depth=_depth) + trail + sep)
        seg_start = raw_end
        lead_ch = chunk[raw_end - 1] if raw_end > 0 else ""
    return "".join(parts)


def sanitize_urls_in_text(raw_text: Any, *, _depth: int = 0, _json_depth: int = 0) -> str:
    """Unified URL scanner & sanitizer for both free text and URL-typed fields."""
    if not isinstance(raw_text, str):
        return str(raw_text or "")
    if not _may_contain_url(raw_text):
        return raw_text
    json_out = _try_sanitize_json_text(raw_text, _depth=_depth, _json_depth=_json_depth)
    if json_out is not None:
        return json_out
    out: list[str] = []
    cursor = 0
    for m in _PROTO_OR_ESCAPED_RE.finditer(raw_text):
        start = m.start()
        if start < cursor:
            continue
        lead_ch = raw_text[start - 1] if start > 0 else ""
        end = _scan_url_chunk_end(raw_text, start, lead_ch)
        raw_chunk = raw_text[start:end]
        norm_ok, norm_val, was_escaped = _normalize_json_escapes_in_chunk(raw_chunk)
        scrubbed = _scrub_url_chunk(norm_val, lead_ch, _depth=_depth) if norm_ok else "[url_redacted]"
        if was_escaped and lead_ch == '"' and _UNESCAPED_DQUOTE_RE.search(scrubbed):
            scrubbed = "[url_redacted]"
        out.append(raw_text[cursor:start])
        out.append(scrubbed)
        cursor = end
    if cursor == 0:
        return raw_text
    out.append(raw_text[cursor:])
    return "".join(out)


def sanitize_sensitive_url(raw_url: Any) -> str:
    """Unified entry point matching JS `sanitizeSensitiveUrl` (handles single URL, embedded URL,
    comma/quote-adjacent URLs, and nested query/hash URLs identically)."""
    if not isinstance(raw_url, str):
        return str(raw_url or "")
    return sanitize_urls_in_text(raw_url)


def _truncate_utf8_bytes(text: str, max_bytes: int = 65_536) -> tuple[str, bool]:
    """Truncate text by UTF-8 byte length; returns (bounded_text, was_truncated)."""
    encoded = text.encode("utf-8", errors="replace")
    if len(encoded) <= max_bytes:
        return text, False
    return encoded[:max_bytes].decode("utf-8", errors="ignore"), True


_MAX_VALUE_SANITIZE_DEPTH = 32
_MAX_VALUE_SANITIZE_NODES = 10_000


def _sanitize_value_urls(value: Any) -> Any:
    """Iteratively sanitize embedded URLs in arbitrary JSON-like structures (e.g. evaluate.value).
    Hard tree-wide node budget invariant via slot pre-deduction: total materialized nodes in the
    returned tree (root + all containers + all scalars + all '[truncated]'/'[circular]') is ALWAYS
    strictly <= `_MAX_VALUE_SANITIZE_NODES` (10,000)."""
    if isinstance(value, str):
        return sanitize_urls_in_text(value)
    if not isinstance(value, (dict, list, tuple)):
        return value

    ancestors: set[int] = set()
    root_holder: list[Any] = [None]
    # Root slot is pre-deducted (1 node); every slot added to any container deducts 1 from `remaining`.
    remaining = _MAX_VALUE_SANITIZE_NODES - 1
    stack: list[tuple[Any, ...]] = [("enter", value, root_holder, 0, 0)]

    while stack:
        frame = stack.pop()
        if frame[0] == "exit":
            ancestors.discard(frame[1])
            continue
        _, src, parent, key_or_idx, depth = frame
        # `parent[key_or_idx]` is ALREADY pre-paid in `remaining`. Replacing it in-place adds 0 nodes.
        if isinstance(src, str):
            parent[key_or_idx] = sanitize_urls_in_text(src)
            continue
        if not isinstance(src, (dict, list, tuple)):
            parent[key_or_idx] = src
            continue
        src_id = id(src)
        if src_id in ancestors:
            parent[key_or_idx] = "[circular]"
            continue
        if depth >= _MAX_VALUE_SANITIZE_DEPTH:
            parent[key_or_idx] = "[truncated]"
            continue

        if isinstance(src, (list, tuple)):
            n = len(src)
            if n == 0:
                parent[key_or_idx] = []
                continue
            if remaining <= 0:
                # Replace pre-paid placeholder slot in-place with "[truncated]" (0 new nodes!).
                parent[key_or_idx] = "[truncated]"
                continue
            ancestors.add(src_id)
            stack.append(("exit", src_id))
            truncated = n > remaining
            take = max(0, remaining - 1) if truncated else n
            slots = take + (1 if truncated else 0)
            remaining -= slots
            arr_out: list[Any] = [None] * slots
            parent[key_or_idx] = arr_out
            child_frames: list[tuple[Any, ...]] = []
            for i in range(take):
                item = src[i]
                if isinstance(item, str):
                    arr_out[i] = sanitize_urls_in_text(item)
                elif isinstance(item, (dict, list, tuple)):
                    child_frames.append(("enter", item, arr_out, i, depth + 1))
                else:
                    arr_out[i] = item
            if truncated:
                arr_out[take] = "[truncated]"
            for cf in reversed(child_frames):
                stack.append(cf)
        else:
            if len(src) == 0:
                parent[key_or_idx] = {}
                continue
            if remaining <= 0:
                # Replace pre-paid placeholder slot in-place with "[truncated]" (0 new nodes!).
                parent[key_or_idx] = "[truncated]"
                continue
            ancestors.add(src_id)
            stack.append(("exit", src_id))
            obj_out: dict[Any, Any] = {}
            parent[key_or_idx] = obj_out
            child_frames = []

            def _commit_kv(k_raw: Any, v_raw: Any) -> None:
                clean_k = sanitize_urls_in_text(k_raw) if isinstance(k_raw, str) else k_raw
                if isinstance(v_raw, str):
                    obj_out[clean_k] = (
                        sanitize_sensitive_url(v_raw)
                        if clean_k in ("url", "matchedUrl", "href")
                        else sanitize_urls_in_text(v_raw)
                    )
                elif isinstance(v_raw, (dict, list, tuple)):
                    obj_out[clean_k] = None
                    child_frames.append(("enter", v_raw, obj_out, clean_k, depth + 1))
                else:
                    obj_out[clean_k] = v_raw

            pending: tuple[Any, Any] | None = None
            for k, v in src.items():
                if pending is None:
                    pending = (k, v)
                    continue
                if remaining <= 1:
                    obj_out["__truncated__"] = "[truncated]"
                    remaining -= 1
                    pending = None
                    break
                remaining -= 1
                _commit_kv(pending[0], pending[1])
                pending = (k, v)
            if pending is not None:
                if remaining >= 1:
                    remaining -= 1
                    _commit_kv(pending[0], pending[1])
                else:
                    parent[key_or_idx] = "[truncated]"
                    child_frames.clear()
            for cf in reversed(child_frames):
                stack.append(cf)
    return root_holder[0]


def _collect_raw_error_text(err: Any) -> tuple[str, bool]:
    """Collect full raw exception text (and __cause__) for host-side secret gate; returns (text, unreadable)."""
    if err is None:
        return "", False
    parts: list[str] = []
    try:
        s = str(err)
        if s:
            parts.append(s)
    except Exception:
        return "", True
    cause = getattr(err, "__cause__", None)
    if cause is not None and cause is not err:
        try:
            cs = str(cause)
            if cs and cs not in parts:
                parts.append(cs)
        except Exception:
            return "\n".join(parts), True
    return "\n".join(parts), False
_SENSITIVE_ERROR_RE = re.compile(
    r"密码|口令|验证码|校验码|动态码|密钥|银行卡|身份证|住址|私钥"
    r"|password|passcode|cookie|authorization"
    r"|\b(?:otp|pin|token|secret|bearer)\b"
    r"|api[_ -]?key|access[_ -]?token"
    r"|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]+",
    re.I,
)


def _normalize_trusted_timeout_ms(val: Any) -> int | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    if not math.isfinite(val):
        return None
    iv = int(round(val))
    if MIN_TRUSTED_TIMEOUT_MS <= iv <= MAX_TRUSTED_TIMEOUT_MS:
        return iv
    return None


def _is_pointer_intercepted_error(err: Any) -> bool:
    return "intercepts pointer events" in str(err or "").lower()


def _is_real_timeout_exception(err: Any) -> bool:
    """Return True ONLY for genuine timeout exception types (Python/asyncio/Playwright TimeoutError)."""
    if err is None:
        return False
    if isinstance(err, (TimeoutError, asyncio.TimeoutError)):
        return True
    for cls in type(err).__mro__:
        if cls.__name__ == "TimeoutError":
            mod = str(getattr(cls, "__module__", "") or "")
            if mod in ("builtins", "asyncio", "asyncio.exceptions", "concurrent.futures._base") or mod.startswith("playwright"):
                return True
    return False


def _is_sensitive_raw_error(err: Any) -> bool:
    """Check sensitive/secret patterns on the full raw exception BEFORE any rewrite or truncation."""
    if err is None:
        return False
    try:
        raw = str(err)
    except Exception:
        return True  # Undecidable -> conservatively suppress.
    if raw and _SENSITIVE_ERROR_RE.search(raw):
        return True
    cause = getattr(err, "__cause__", None)
    if cause is not None and cause is not err:
        try:
            cause_raw = str(cause)
        except Exception:
            return True
        if cause_raw and _SENSITIVE_ERROR_RE.search(cause_raw):
            return True
    return False


def _is_timeout_error(err: Any) -> bool:
    return _is_real_timeout_exception(err)


def _deadline_remaining_ms(deadline: float | None, *, cap_ms: int | None = None) -> int:
    """Return remaining integer ms before monotonic deadline (<= 0 when exhausted; never returns 0 to Playwright)."""
    if deadline is None:
        return cap_ms if cap_ms is not None else 0
    rem_s = deadline - time.monotonic()
    if rem_s <= 0:
        return 0
    rem = int(math.ceil(rem_s * 1000.0))
    if cap_ms is not None:
        rem = min(rem, cap_ms)
    return max(0, rem)


def _safe_blocker_label(tag: Any, role: Any) -> str:
    clean_tag = str(tag or "").strip().lower()
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,23}", clean_tag):
        clean_tag = ""
    clean_role = str(role or "").strip().lower()
    if clean_role not in _SAFE_BLOCKER_ROLES:
        clean_role = ""
    if clean_tag and clean_role:
        return f'<{clean_tag} role="{clean_role}">'
    if clean_tag:
        return f"<{clean_tag}>"
    return ""


def _normalize_modal_kind(kind: Any) -> str:
    val = str(kind or "").strip().lower()
    return val if val in _SAFE_MODAL_KINDS else ""


def _sanitize_active_modals(raw_modals: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_modals, list) or not raw_modals:
        return []
    out: list[dict[str, Any]] = []
    for item in raw_modals[:3]:
        if not isinstance(item, dict):
            continue
        tag = str(item.get("tag") or "").strip().lower()
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,23}", tag):
            tag = "div"
        role = str(item.get("role") or "").strip().lower()
        if role not in _SAFE_BLOCKER_ROLES:
            role = ""
        kind = _normalize_modal_kind(item.get("kind")) or "generic"
        raw_label = str(item.get("label") or "").strip()
        clean_label = ""
        if raw_label:
            candidate = re.sub(r"\s+", " ", sanitize_urls_in_text(raw_label)).strip()
            if candidate and not _SENSITIVE_ERROR_RE.search(candidate):
                clean_label = candidate[:48]
        entry: dict[str, Any] = {"tag": tag, "kind": kind}
        if role:
            entry["role"] = role
        if clean_label:
            entry["label"] = clean_label
        if isinstance(item.get("closeable"), bool):
            entry["closeable"] = item["closeable"]
        out.append(entry)
    return out


def _format_pointer_intercepted_message(
    category: str,
    blocker_tag: str = "",
    blocker_role: str = "",
    modal_kind: str = "",
    modal_closeable: bool | None = None,
) -> str:
    label = _safe_blocker_label(blocker_tag, blocker_role)
    subject = f" {label}" if label else ""
    if category == "pointer_intercepted_modal":
        kind = _normalize_modal_kind(modal_kind)
        if kind == "auth":
            return (
                f"Blocked by auth/login modal{subject} (intercepts pointer events; likely requires sign-in, QR scan, or human verification). "
                "Do NOT retry the blocked target; call control(action='user') to hand over to the user, or press Escape / close the dialog if sign-in is not needed."
            )
        if kind == "payment":
            return (
                f"Blocked by VIP/paywall modal{subject} (intercepts pointer events; likely requires membership or purchase). "
                "Do NOT retry the blocked target; call control(action='user') if user action is needed, or press Escape / close the dialog first."
            )
        if kind == "consent":
            return (
                f"Blocked by consent/notice modal{subject} (intercepts pointer events). "
                "Do NOT retry the blocked target; accept or dismiss the dialog inside the popup or press Escape first."
            )
        if modal_closeable is True:
            return (
                f"Blocked by closeable modal/overlay{subject} (intercepts pointer events). "
                "Do NOT retry the blocked target; press Escape, click its close button, or select an option inside the popup first."
            )
        return (
            f"Blocked by modal/overlay{subject} (intercepts pointer events). "
            "Press Escape, select an option inside the popup, or close the modal/overlay first."
        )
    if category == "pointer_intercepted_non_modal":
        return (
            f"Blocked by non-modal container/element{subject} (intercepts pointer events). "
            "未发现弹窗，建议先检查溢出菜单、滚动容器或 hover 展开，或先用 snapshot 确认实际可点击目标。"
        )
    return (
        f"Blocked by overlapping element{subject} (intercepts pointer events). "
        "暂无法确认遮挡来源，请先用 snapshot 检查当前页面布局或可见遮挡后再尝试。"
    )


def _compute_internal_page_key(tab_id: str, raw_url: str, doc_id: str = "") -> str:
    """Compute an opaque hash key for (stable tab_id + canonical origin/port/path/SPA route).

    Distinguishes dev/test hosts, ports, paths, and SPA hash routes without persisting raw URLs or query params.
    """
    tid = str(tab_id or "").strip()
    url = str(raw_url or "").strip()
    if not tid and not url:
        return ""
    canon_loc = ""
    if url:
        try:
            parsed = urlparse(url)
            scheme = (parsed.scheme or "").lower()
            if scheme in ("http", "https"):
                host = (parsed.hostname or "").lower()
                if host:
                    port = parsed.port or (443 if scheme == "https" else 80)
                    path = parsed.path or "/"
                    if len(path) > 1:
                        path = path.rstrip("/") or "/"
                    spa_route = ""
                    frag = (parsed.fragment or "").strip()
                    if frag.startswith(("/", "!/")):
                        route = frag[1:] if frag.startswith("!") else frag
                        route = route.split("?", 1)[0].split("&", 1)[0].strip()
                        if route and "=" not in route:
                            if len(route) > 1:
                                route = route.rstrip("/") or "/"
                            spa_route = f"#{route[:160]}"
                    canon_loc = f"{scheme}://{host}:{port}{path}{spa_route}"
            elif scheme in ("about", "chrome", "file"):
                canon_loc = f"{scheme}:{parsed.path or ''}"
            elif scheme in ("data", "blob"):
                canon_loc = f"{scheme}:{doc_id or 'opaque'}"
        except Exception:
            canon_loc = ""
    if not canon_loc:
        if not tid:
            return ""
        canon_loc = f"opaque:{doc_id or 'unknown'}"
    digest = hashlib.sha256(f"{tid}|{canon_loc}".encode("utf-8")).hexdigest()[:24]
    return f"pk_{digest}"


class _StructuredBrowserError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        error_category: str = "",
        timeout_ms: int | None = None,
        click_strategy: str = "",
        blocker_tag: str = "",
        blocker_role: str = "",
        modal_kind: str = "",
        modal_closeable: bool | None = None,
        page_key: str = "",
        error_sensitive: bool = False,
    ):
        super().__init__(message)
        self.error_category = error_category if error_category in _STRUCTURED_ERROR_CATEGORIES else ""
        self.error_sensitive = bool(error_sensitive)
        self.timeout_ms = None if self.error_sensitive else _normalize_trusted_timeout_ms(timeout_ms)
        self.click_strategy = click_strategy
        self.blocker_tag = blocker_tag
        self.blocker_role = blocker_role
        self.modal_kind = "" if self.error_sensitive else _normalize_modal_kind(modal_kind)
        self.modal_closeable = None if self.error_sensitive or not isinstance(modal_closeable, bool) else modal_closeable
        self.page_key = page_key


def _upload_paths(args: dict[str, Any]) -> list[str]:
    paths = args.get("files", args.get("paths") or ([args["path"]] if args.get("path") else []))
    if not isinstance(paths, list) or not paths:
        raise ValueError("upload requires a nonempty files array.")
    tmp = Path("/tmp").resolve()
    blocked = {
        ".ssh", ".gnupg", ".gpg", ".aws", ".azure", ".kube", ".docker", ".config", ".git",
        ".npmrc", ".netrc", ".pki", ".clouddive", ".credentials", "credentials", "credentials.json",
        "key", ".key", "keys", ".keys", "secret", ".secret", "secrets", ".secrets", "private_keys",
        "private-keys", "keychain", ".keychain", ".password-store", ".vault", ".certs", ".ssl", ".gcloud",
        "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
    }
    result = []
    for raw in paths:
        if not isinstance(raw, str) or not Path(raw).is_absolute():
            raise ValueError("Upload files must be absolute paths under /workspace or /tmp.")
        try:
            path = Path(raw).resolve(strict=True)
        except (OSError, RuntimeError, ValueError) as err:
            raise ValueError("Upload path does not resolve to a regular file.") from err
        if str(Path(raw)).casefold().startswith(("/tmp/clouddive", f"{tmp}/clouddive")):
            raise ValueError("Cannot upload runtime files.")
        if path.is_relative_to(tmp):
            parts = path.relative_to(tmp).parts
            if parts and parts[0].casefold().startswith("clouddive"):
                raise ValueError("Cannot upload runtime files.")
        elif not path.is_relative_to("/workspace"):
            raise ValueError("Upload files must be under /workspace or /tmp.")
        for part in (*Path(raw).parts, *path.parts):
            name = part.casefold()
            if (name in blocked or name.startswith(".env") or
                    name.endswith((".env", ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"))):
                raise ValueError("Cannot upload environment files, credentials or keys.")
        if not path.is_file():
            raise ValueError("Upload path must be a regular file.")
        result.append(str(path))
    return result


def _parse_target(args: dict[str, Any]) -> dict[str, Any]:
    """Translate the compact syntax only for actions that accept a DOM target."""
    args = dict(args)
    args.pop("_nth", None)
    if args.get("ref") is not None:
        return args
    raw = args.get("target") or args.get("selector")
    if not raw:
        return args
    selector = str(raw).strip()
    suffix = re.search(r"\s*>>\s*nth\s*=\s*(-?\d+)$", selector)
    if suffix:
        args["_nth"] = int(suffix[1])
        selector = selector[:suffix.start()].strip()
    args.pop("selector", None)
    ref = re.fullmatch(r"(?:@|ref=)(\d+)", selector)
    if ref:
        args["ref"] = int(ref[1])
    elif selector.startswith("text="):
        text = selector[5:].strip()
        exact = len(text) >= 2 and text.startswith('"') and text.endswith('"')
        args.pop("role", None)
        args.update(text=json.loads(text) if exact else text, exact=exact)
    elif selector.startswith("loc=role:"):
        role = re.fullmatch(r'loc=role:([\w-]+)(?:\[name(\*?=)("(?:[^"\\]|\\.)*")\])?', selector)
        if not role:
            raise ValueError("Invalid loc=role target.")
        args.update(role=role[1], name=json.loads(role[3]) if role[3] else None, exact=role[2] == "=")
    elif selector.startswith("loc=href:"):
        args["selector"] = 'a[href*=' + json.dumps(selector[9:], ensure_ascii=False) + ']'
    else:
        args["selector"] = selector.removeprefix("loc=css:").removeprefix("css=")
    if not any(args.get(k) for k in ("ref", "role", "text", "selector")):
        raise ValueError("Empty browser target.")
    return args


def _timeout_ms(args: dict[str, Any], default: int) -> int:
    for key, scale in (("timeout_ms", 1), ("timeout", 1), ("timeout_seconds", 1000)):
        if args.get(key) not in (None, ""):
            return max(100, min(30_000, int(float(args[key]) * scale)))
    return default


async def _interruptible(coro, control_check: ControlCheckFn | None, revision: int | None):
    if control_check is None:
        return await coro
    task = asyncio.create_task(coro)
    try:
        while not task.done():
            await control_check(revision)
            await asyncio.wait({task}, timeout=0.1)
        return await task
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def _finite_number(val: Any) -> float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def _clamp_int(val: float, lo: int, hi: int) -> int:
    return max(lo, min(hi, int(round(val))))


def _resolve_viewport_transform(win_metrics: Any) -> tuple[float, float, float, float, float] | None:
    """Return (origin_x, origin_y, inner_w, inner_h, scale) mapping viewport CSS px to X11 desktop px."""
    if not isinstance(win_metrics, dict):
        return None
    sx = _finite_number(win_metrics.get("screenX"))
    sy = _finite_number(win_metrics.get("screenY"))
    ow = _finite_number(win_metrics.get("outerWidth"))
    oh = _finite_number(win_metrics.get("outerHeight"))
    iw = _finite_number(win_metrics.get("innerWidth"))
    ih = _finite_number(win_metrics.get("innerHeight"))
    dpr = _finite_number(win_metrics.get("devicePixelRatio", 1.0))
    if None in (sx, sy, ow, oh, iw, ih, dpr):
        return None
    if ow <= 0 or oh <= 0 or iw <= 0 or ih <= 0 or dpr < 0.25 or dpr > 4.0:
        return None

    # Under Xvfb (OS scale 1.0), page zoom scales devicePixelRatio while outerWidth/outerHeight stay in DIPs.
    # Fall back to scale=1.0 if outer/inner are already reported in the same pixel space.
    scale = dpr
    if ow + 2.0 < iw * scale or oh + 2.0 < ih * scale:
        if ow + 2.0 < iw or oh + 2.0 < ih:
            return None
        scale = 1.0

    chrome_x_diff = max(0.0, ow - iw * scale)
    chrome_y_diff = max(0.0, oh - ih * scale)
    # Omit coordinates when outer-inner chrome delta is unusually large (e.g. docked DevTools / side panel).
    if chrome_x_diff > 64.0 or chrome_y_diff > 280.0:
        return None

    return sx + chrome_x_diff / 2.0, sy + chrome_y_diff, iw, ih, scale


def _map_viewport_rect_to_desktop(
    rect: Any,
    win_metrics: Any,
    *,
    desktop_width: int = DESKTOP_WIDTH,
    desktop_height: int = DESKTOP_HEIGHT,
) -> dict[str, Any] | None:
    """Convert a viewport-relative element bounding rect to clamped X11 desktop overlay coords."""
    if not isinstance(rect, dict):
        return None
    rx = _finite_number(rect.get("x"))
    ry = _finite_number(rect.get("y"))
    rw = _finite_number(rect.get("width"))
    rh = _finite_number(rect.get("height"))
    if None in (rx, ry, rw, rh) or rw <= 0 or rh <= 0:
        return None
    tf = _resolve_viewport_transform(win_metrics)
    if tf is None:
        return None
    origin_x, origin_y, iw, ih, scale = tf
    dw = max(1, int(desktop_width))
    dh = max(1, int(desktop_height))

    vx1 = max(0.0, min(iw, rx))
    vy1 = max(0.0, min(ih, ry))
    vx2 = max(0.0, min(iw, rx + rw))
    vy2 = max(0.0, min(ih, ry + rh))
    if vx2 <= vx1 or vy2 <= vy1:
        return None

    dx1 = origin_x + vx1 * scale
    dy1 = origin_y + vy1 * scale
    dx2 = origin_x + vx2 * scale
    dy2 = origin_y + vy2 * scale
    if dx2 <= 0 or dy2 <= 0 or dx1 >= dw or dy1 >= dh:
        return None

    cx1 = _clamp_int(dx1, 0, dw)
    cy1 = _clamp_int(dy1, 0, dh)
    cx2 = _clamp_int(dx2, 0, dw)
    cy2 = _clamp_int(dy2, 0, dh)
    hint: dict[str, Any] = {
        "x": _clamp_int((cx1 + cx2) / 2.0, 0, dw),
        "y": _clamp_int((cy1 + cy2) / 2.0, 0, dh),
    }
    bw = cx2 - cx1
    bh = cy2 - cy1
    max_bw = int(round(dw * 1000 / _OVERLAY_BOX_REF_WIDTH))
    max_bh = int(round(dh * 600 / _OVERLAY_BOX_REF_HEIGHT))
    if 4 <= bw <= max_bw and 4 <= bh <= max_bh:
        hint["box"] = {"x": cx1, "y": cy1, "width": bw, "height": bh}
    return hint


def _map_viewport_point_to_desktop(
    x: Any,
    y: Any,
    win_metrics: Any,
    *,
    desktop_width: int = DESKTOP_WIDTH,
    desktop_height: int = DESKTOP_HEIGHT,
) -> dict[str, Any] | None:
    """Convert a viewport-relative point to clamped X11 desktop overlay coords."""
    px = _finite_number(x)
    py = _finite_number(y)
    if px is None or py is None:
        return None
    tf = _resolve_viewport_transform(win_metrics)
    if tf is None:
        return None
    origin_x, origin_y, iw, ih, scale = tf
    dw = max(1, int(desktop_width))
    dh = max(1, int(desktop_height))
    if px < 0 or py < 0 or px > iw or py > ih:
        return None
    dx = origin_x + px * scale
    dy = origin_y + py * scale
    if dx < 0 or dy < 0 or dx > dw or dy > dh:
        return None
    return {"x": _clamp_int(dx, 0, dw), "y": _clamp_int(dy, 0, dh)}


def _normalize_url(raw_url: str) -> str:
    url = str(raw_url or "").strip()
    if not url:
        raise ValueError("URL cannot be empty.")
    lower = url.lower()
    if any(lower.startswith(p) for p in ("http://", "https://", "file://", "about:", "data:", "chrome://")):
        return url
    return f"https://{url}"


def _validate_fetch_url(raw_url: Any) -> str:
    url = str(raw_url or "").strip()
    if not url or any(c in url for c in ("\r", "\n", "\x00")):
        raise ValueError("fetch url must be a relative path starting with '/' or a valid http(s):// URL.")
    if url.startswith("/") and not url.startswith("//"):
        return url
    parsed = urlparse(url)
    if parsed.scheme.lower() in ("http", "https") and parsed.netloc:
        return url
    raise ValueError("fetch url must be a relative path starting with '/' or a valid http(s):// URL.")


def _parse_bool_flag(val: Any, default: bool) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    norm = str(val).strip().lower()
    if norm in ("1", "true", "yes", "on", "accept"):
        return True
    if norm in ("0", "false", "no", "off", "dismiss", "cancel"):
        return False
    return default


class _PendingDialogError(RuntimeError):
    def __init__(self, message: str, dialog_info: dict[str, Any]):
        super().__init__(message)
        self.dialog_info = dialog_info


TAB_QUERY_ALIAS_GROUPS: tuple[tuple[str, ...], ...] = (
    ("飞书", "feishu", "lark", "larksuite", "larkoffice"),
    ("抖音", "douyin"),
    ("百度", "baidu"),
    ("微信", "weixin", "wechat"),
    ("小红书", "xiaohongshu"),
    ("淘宝", "taobao"),
    ("b站", "哔哩哔哩", "bilibili"),
    ("知乎", "zhihu"),
    ("微博", "weibo"),
    ("钉钉", "dingtalk"),
    ("企业微信", "wecom", "wxwork"),
    ("谷歌", "google"),
    ("油管", "youtube"),
)

APP_PAGE_PATH_RE = re.compile(
    r"/(?:messenger|next|chat|im|docs|docx|wiki|sheets|base|drive|mail|calendar|"
    r"workspace|app|dashboard|console|inbox|messages|meetings|minutes|video|explore|"
    r"search|space|note|item)(?:/|$)",
    re.I,
)

MARKETING_ROOT_PATHS = {
    "",
    "/",
    "/index.html",
    "/index.htm",
    "/home",
    "/home/",
    "/zh-cn",
    "/zh-cn/",
    "/en",
    "/en/",
}

MARKETING_STATIC_PATH_RE = re.compile(
    r"^/(?:about|download|pricing|product|products|landing|solutions|customers|privacy|terms|contact)(?:/|$)",
    re.I,
)


def _expand_tab_terms(term: str) -> list[tuple[str, bool]]:
    q = str(term or "").strip().lower()
    if not q:
        return []
    out: list[tuple[str, bool]] = [(q, True)]
    seen = {q}
    for group in TAB_QUERY_ALIAS_GROUPS:
        if q in group:
            for alias in group:
                if alias not in seen:
                    seen.add(alias)
                    out.append((alias, False))
    return out


def _term_in_text(term: str, text: str, *, is_direct: bool) -> bool:
    if not term or not text:
        return False
    if is_direct:
        return term in text
    if term.isascii():
        return re.search(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])", text) is not None
    return term in text


def _score_tab_match(query: str, url: str, title: str) -> int:
    """Score how well an open browser tab matches a switch_tab text query."""
    q = str(query or "").strip().lower()
    if not q:
        return 0

    raw_url = str(url or "").strip()
    url_low = raw_url.lower()
    title_low = str(title or "").strip().lower()
    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    host_labels = [lbl for lbl in host.split(".") if lbl]
    path = (parsed.path or "").lower()
    path_and_query = f"{path}?{parsed.query.lower()}" if parsed.query else path

    def score_term(term_str: str) -> tuple[int, bool]:
        best_host = 0
        best_path = 0
        best_title = 0
        host_hit = False
        for cand, is_direct in _expand_tab_terms(term_str):
            cand_host = 0
            if host:
                if cand == host:
                    cand_host = 130 if is_direct else 120
                elif cand in host_labels:
                    cand_host = 105 if is_direct else 100
                elif _term_in_text(cand, host, is_direct=is_direct):
                    cand_host = 70 if is_direct else 60
            if cand_host > best_host:
                best_host = cand_host
                host_hit = True

            cand_path = 0
            if _term_in_text(cand, path_and_query, is_direct=is_direct):
                cand_path = 45 if is_direct else 35
            elif not host and _term_in_text(cand, url_low, is_direct=is_direct):
                cand_path = 45 if is_direct else 35
            if cand_path > best_path:
                best_path = cand_path

            cand_title = 0
            if title_low:
                if title_low == cand:
                    cand_title = 55 if is_direct else 45
                elif _term_in_text(cand, title_low, is_direct=is_direct):
                    cand_title = 25 if is_direct else 20
            if cand_title > best_title:
                best_title = cand_title

        total = best_host + (0 if host_hit else best_path) + best_title
        return total, host_hit

    base_score, host_hit = score_term(q)
    tokens = [t for t in q.split() if t]
    if len(tokens) > 1:
        tok_total = 0
        tok_host_hit = False
        all_matched = True
        for tok in tokens:
            ts, th = score_term(tok)
            if ts <= 0:
                all_matched = False
                break
            tok_total += ts
            tok_host_hit = tok_host_hit or th
        if all_matched and tok_total > base_score:
            base_score = tok_total
            host_hit = host_hit or tok_host_hit

    if base_score <= 0:
        return 0

    if host_hit:
        if APP_PAGE_PATH_RE.search(path):
            base_score += 45
        elif path in MARKETING_ROOT_PATHS:
            base_score -= 15
            if host.startswith("www."):
                base_score -= 10
        elif MARKETING_STATIC_PATH_RE.search(path):
            base_score -= 5
        else:
            base_score += 15

        if len(host_labels) >= 3 and host_labels[0] not in ("www", "m"):
            base_score += 15

    return max(1, base_score)


def _format_frame_url_summary(raw_url: Any, max_len: int = 80) -> str:
    """Return a sanitized origin+path iframe URL summary (strips query/fragment/userinfo)."""
    raw = str(raw_url or "").strip()
    if not raw or raw in ("about:blank", "about:srcdoc"):
        return raw
    if raw.lower().startswith(("javascript:", "data:", "blob:")):
        return raw.split(":", 1)[0].lower() + ":..."
    try:
        parsed = urlparse(raw)
        if parsed.scheme and parsed.hostname:
            port_part = f":{parsed.port}" if parsed.port else ""
            path = parsed.path if parsed.path and parsed.path != "/" else ""
            summary = f"{parsed.scheme}://{parsed.hostname}{port_part}{path}"
            return summary if len(summary) <= max_len else (summary[: max_len - 1] + "…")
    except Exception:
        pass
    clean = raw.split("?", 1)[0].split("#", 1)[0]
    return clean if len(clean) <= max_len else (clean[: max_len - 1] + "…")


def _format_snapshot_lines(data: dict[str, Any], url: str, title: str) -> str:
    safe_url = sanitize_sensitive_url(url)
    lines = [f"Page: {title or '(untitled)'} | {safe_url}"]
    active_modals = _sanitize_active_modals(data.get("activeModals"))
    if active_modals:
        top_modal = active_modals[0]
        modal_el = _safe_blocker_label(top_modal.get("tag"), top_modal.get("role")) or "<dialog>"
        modal_label = f"「{top_modal['label']}」" if top_modal.get("label") else ""
        modal_kind = top_modal.get("kind") or "generic"
        if modal_kind == "auth":
            action_tip = "疑似登录/扫码/安全验证弹窗，如需人工完成请调用 control(action='user')，否则请先操作弹窗内关闭按钮或按 Escape"
        elif modal_kind == "payment":
            action_tip = "疑似会员/VIP/付费弹窗，如需用户操作请调用 control(action='user')，否则请先关闭弹窗"
        elif modal_kind == "consent":
            action_tip = "疑似协议/确认弹窗，请先操作弹窗内按钮或按 Escape 关闭"
        else:
            action_tip = "请优先操作弹窗内控件，或按 Escape / 点击弹窗关闭按钮"
        lines.append(
            f"[ACTIVE MODAL] 检测到活跃弹窗遮挡背景元素（{modal_el}{modal_label}）：{action_tip}，请勿继续点击弹窗背后的背景 ref。"
        )
    elems = data.get("elements") or []
    lines.append(f"Interactive elements ({len(elems)}):")
    for item in elems:
        attrs = []
        if item.get("frameIndex") is not None:
            attrs.append(f'frame={item["frameIndex"]}')
        if item.get("type"):
            attrs.append(f'type="{item["type"]}"')
        if item.get("role"):
            attrs.append(f'role="{item["role"]}"')
        if item.get("value"):
            attrs.append(f'value="{item["value"]}"')
        if item.get("checked") is True:
            attrs.append("checked")
        if item.get("disabled") is True:
            attrs.append("disabled")
        if item.get("href"):
            attrs.append(f'href="{sanitize_sensitive_url(item["href"])}"')
        attr_str = (" " + " ".join(attrs)) if attrs else ""
        r = item.get("rect") or {}
        cx = int(r.get("x", 0)) + int(r.get("w", 0)) // 2
        cy = int(r.get("y", 0)) + int(r.get("h", 0)) // 2
        label = item.get("name") or ""
        lines.append(f'[{item["ref"]}] <{item["tag"]}{attr_str}>{label}</{item["tag"]}> ({cx},{cy})')
    excerpt = (data.get("excerpt") or "").strip()
    if excerpt:
        lines.append("")
        lines.append("--- Visible Text ---")
        lines.append(excerpt)
    return "\n".join(lines)


PAGE_CRASHED_ERROR_RE = re.compile(
    r"page\s+crashed|target\s+crashed|renderer(?:\s+process)?\s+crashed|tab\s+crashed",
    re.I,
)


def _is_page_crashed_error(err: Any) -> bool:
    """Return True when an exception indicates a crashed browser tab/renderer."""
    msg = str(err or "")
    return bool(msg and PAGE_CRASHED_ERROR_RE.search(msg))


def _is_page_target_closed_error(err: Any) -> bool:
    """Return True when a page-level navigation failed because the target tab closed."""
    low = str(err or "").lower()
    return (
        "target closed" in low
        or "target page, context or browser has been closed" in low
        or "page has been closed" in low
    )


def _classify_crash_log_code(err: Any) -> str:
    """Map raw browser crash/disconnect exceptions to fixed safe category codes (never logs raw exception text)."""
    if err is None:
        return "page_crash_event"
    if _is_page_crashed_error(err):
        return "page_crashed"
    if _is_page_target_closed_error(err):
        return "target_closed"
    return "browser_error"


def _context_priority(item: dict[str, Any]) -> int:
    if not item.get("inViewport"):
        return 3
    if item.get("focused") or item.get("isNew"):
        return 0
    tag = item.get("tag")
    if tag in ("input", "textarea", "select", "button", "option") or item.get("role") in (
        "textbox", "searchbox", "combobox", "listbox", "option", "button", "checkbox", "radio", "switch",
    ):
        return 1
    if tag == "a" and re.search(r"查询|搜索|登录|提交|确认|预订", re.sub(r"\s+", "", item.get("name") or "")):
        return 1
    return 2


class _PageRefs:
    """Keep refs for connected nodes even when the next scan skips their frame or viewport."""

    def __init__(self, next_global_ref: count):
        self.next_global_ref = next_global_ref
        self.by_id: dict[int, tuple[Any, int, str]] = {}
        self.by_frame: dict[Any, dict[int, int]] = {}
        self.documents: dict[Any, str] = {}

    def drop_frame(self, frame: Any) -> None:
        self.documents.pop(frame, None)
        for ref in self.by_frame.pop(frame, {}).values():
            self.by_id.pop(ref, None)

    def sync(self, frame: Any, snapshot: dict[str, Any]) -> None:
        document_id = snapshot.get("documentId", "")
        if self.documents.get(frame) != document_id:
            self.drop_frame(frame)
        self.documents[frame] = document_id
        local = self.by_frame.setdefault(frame, {})
        for removed in snapshot.get("removedRefs", []):
            ref = local.pop(removed, None)
            if ref is not None:
                self.by_id.pop(ref, None)

    def register(self, frame: Any, local_id: int) -> int:
        local = self.by_frame[frame]
        if local_id not in local:
            ref = local[local_id] = next(self.next_global_ref)
            self.by_id[ref] = (frame, local_id, self.documents[frame])
        return local[local_id]


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _resolve_cdp_connect_timeout_ms() -> int:
    raw = str(os.environ.get("CLOUDDIVE_CDP_CONNECT_TIMEOUT_MS") or "").strip()
    if raw:
        try:
            val = int(raw)
            return max(2_000, min(30_000, val))
        except ValueError:
            pass
    return DEFAULT_CDP_CONNECT_TIMEOUT_MS


def _is_cdp_connect_timeout_error(err: BaseException) -> bool:
    if isinstance(err, (TimeoutError, asyncio.TimeoutError)):
        return True
    return bool(re.search(r"timeout|timed out", str(err or ""), re.IGNORECASE))


def _is_loopback_host(host: str | None) -> bool:
    h = str(host or "").strip().lower().strip("[]")
    return h in ("127.0.0.1", "localhost", "::1")


def _sanitize_cdp_target_url(raw_url: str | None) -> str:
    raw = str(raw_url or "").strip()
    if not raw:
        return "about:blank"
    try:
        parsed = urlparse(raw)
        if parsed.scheme in ("http", "https") and parsed.hostname:
            host = parsed.hostname
            if ":" in host and not host.startswith("["):
                host = f"[{host}]"
            try:
                port = parsed.port
            except ValueError:
                port = None
            authority = f"{host}:{port}" if port else host
            path = sanitize_urls_in_text(parsed.path or "/")
            if len(path) > 64:
                path = path[:63] + "…"
            return f"{parsed.scheme}://{authority}{path}"
        scheme = re.sub(r"[^a-zA-Z0-9+.-]", "", parsed.scheme or "")
        if scheme:
            return f"{scheme}:{sanitize_urls_in_text(parsed.path[:40]) if parsed.path else ''}"
        return "[url_redacted]"
    except Exception:
        return "[url_redacted]"


def _cdp_http_request_sync(
    cdp_base_url: str,
    path: str,
    *,
    method: str = "GET",
    timeout_s: float = 2.0,
) -> tuple[int, str]:
    parsed = urlparse(cdp_base_url)
    if parsed.scheme not in ("http", "https") or not _is_loopback_host(parsed.hostname):
        raise ValueError(f"Refusing non-loopback CDP endpoint: {cdp_base_url}")
    base = f"{parsed.scheme}://{parsed.netloc}"
    url = base + (path if path.startswith("/") else "/" + path)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
    req = urllib.request.Request(url, method=method.upper())
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            status = getattr(resp, "status", 200)
            body = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")
            return int(status), body
    except urllib.error.HTTPError as exc:
        body = exc.read(65536).decode("utf-8", errors="replace") if exc.fp else ""
        return int(exc.code), body


async def _cdp_http_request(
    cdp_base_url: str,
    path: str,
    *,
    method: str = "GET",
    timeout_s: float = 2.0,
) -> tuple[int, str]:
    return await asyncio.wait_for(
        asyncio.to_thread(_cdp_http_request_sync, cdp_base_url, path, method=method, timeout_s=timeout_s),
        timeout=timeout_s + 0.5,
    )


def _encode_ws_client_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    header = bytearray([0x80 | (opcode & 0x0F)])
    length = len(payload)
    if length < 126:
        header.append(0x80 | length)
    elif length < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", length))
    mask = secrets.token_bytes(4)
    header.extend(mask)
    masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
    return bytes(header) + masked


async def _read_ws_frame(reader: asyncio.StreamReader) -> tuple[int, bool, bytes]:
    head = await reader.readexactly(2)
    b0, b1 = head[0], head[1]
    fin = bool(b0 & 0x80)
    opcode = b0 & 0x0F
    masked = bool(b1 & 0x80)
    length = b1 & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]
    if length > 4 * 1024 * 1024:
        raise ValueError("CDP WebSocket frame too large")
    mask = await reader.readexactly(4) if masked else b""
    data = await reader.readexactly(length) if length else b""
    if masked:
        data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
    return opcode, fin, data


async def _cdp_ws_exchange(
    ws_url: str,
    commands: list[dict[str, Any]],
    *,
    await_ids: set[int] | None = None,
    timeout_s: float = CDP_TARGET_PROBE_TIMEOUT_S,
) -> dict[int, dict[str, Any]]:
    """Minimal pure-stdlib RFC-6455 CDP JSON-RPC exchange restricted to loopback."""
    parsed = urlparse(ws_url)
    if parsed.scheme != "ws" or not _is_loopback_host(parsed.hostname):
        raise ValueError(f"Refusing non-loopback CDP WebSocket URL: {ws_url}")
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 80
    target_path = parsed.path or "/"
    if parsed.query:
        target_path += "?" + parsed.query

    want_ids = (
        {int(c["id"]) for c in commands if "id" in c}
        if await_ids is None
        else set(await_ids)
    )

    async def _run() -> dict[int, dict[str, Any]]:
        reader, writer = await asyncio.open_connection(host, port)
        try:
            key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
            req = (
                f"GET {target_path} HTTP/1.1\r\n"
                f"Host: {host}:{port}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                "Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode("ascii")
            writer.write(req)
            await writer.drain()
            raw_head = await reader.readuntil(b"\r\n\r\n")
            status_line = raw_head.split(b"\r\n", 1)[0].decode("latin1", errors="replace")
            if " 101 " not in status_line:
                raise RuntimeError(f"CDP WebSocket handshake rejected: {status_line}")

            for cmd in commands:
                writer.write(_encode_ws_client_frame(json.dumps(cmd).encode("utf-8"), opcode=0x1))
            await writer.drain()

            if not want_ids:
                return {}

            replies: dict[int, dict[str, Any]] = {}
            frag_buf = bytearray()
            frag_opcode = 0
            while len(replies) < len(want_ids):
                opcode, fin, payload = await _read_ws_frame(reader)
                if opcode == 0x8:  # close
                    break
                if opcode == 0x9:  # ping -> pong
                    writer.write(_encode_ws_client_frame(payload[:125], opcode=0xA))
                    await writer.drain()
                    continue
                if opcode == 0xA:  # pong
                    continue
                if opcode == 0x0:  # continuation
                    frag_buf.extend(payload)
                    if not fin:
                        continue
                    opcode = frag_opcode
                    payload = bytes(frag_buf)
                    frag_buf.clear()
                    frag_opcode = 0
                elif not fin:
                    frag_opcode = opcode
                    frag_buf = bytearray(payload)
                    continue
                if opcode != 0x1:
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8", errors="replace"))
                except Exception:
                    continue
                if isinstance(msg, dict) and isinstance(msg.get("id"), int) and msg["id"] in want_ids:
                    replies[msg["id"]] = msg
            return replies
        finally:
            try:
                writer.close()
                await asyncio.wait_for(writer.wait_closed(), timeout=0.3)
            except Exception:
                pass

    return await asyncio.wait_for(_run(), timeout=timeout_s)


async def _probe_cdp_page_target(
    target: dict[str, Any],
    *,
    timeout_s: float = CDP_TARGET_PROBE_TIMEOUT_S,
) -> dict[str, Any]:
    """Probe the exact CDP handshake calls Playwright blocks on during connect_over_cdp."""
    tid = str(target.get("id") or "")
    ws_url = str(target.get("webSocketDebuggerUrl") or "")
    url = str(target.get("url") or "")
    t0 = time.monotonic()
    if not ws_url:
        return {"ok": False, "id": tid, "url": url, "reason": "missing_ws_url"}
    try:
        # Step 1: Page.enable + Page.getFrameTree
        r1 = await _cdp_ws_exchange(
            ws_url,
            [
                {"id": 1, "method": "Page.enable"},
                {"id": 2, "method": "Page.getFrameTree"},
            ],
            await_ids={1, 2},
            timeout_s=max(0.4, timeout_s * 0.5),
        )
        frame_id = (
            (((r1.get(2) or {}).get("result") or {}).get("frameTree") or {}).get("frame") or {}
        ).get("id") or tid
        # Step 2: Runtime.enable + Page.createIsolatedWorld + Runtime.evaluate
        # (exact CDP commands Playwright blocks on during connect_over_cdp)
        rem = max(0.4, timeout_s - (time.monotonic() - t0))
        r2 = await _cdp_ws_exchange(
            ws_url,
            [
                {"id": 3, "method": "Runtime.enable"},
                {
                    "id": 4,
                    "method": "Page.createIsolatedWorld",
                    "params": {
                        "frameId": frame_id,
                        "worldName": "__clouddive_cdp_probe__",
                        "grantUniveralAccess": True,
                    },
                },
                {
                    "id": 5,
                    "method": "Runtime.evaluate",
                    "params": {"expression": "1", "returnByValue": True},
                },
            ],
            await_ids={3, 4, 5},
            timeout_s=rem,
        )
        ok = (3 in r2) and (4 in r2) and (5 in r2) and ("error" not in (r2.get(4) or {}))
        return {
            "ok": ok,
            "id": tid,
            "url": url,
            "ms": int((time.monotonic() - t0) * 1000),
            **({} if ok else {"reason": "isolated_world_error"}),
        }
    except Exception as exc:
        return {
            "ok": False,
            "id": tid,
            "url": url,
            "ms": int((time.monotonic() - t0) * 1000),
            "reason": type(exc).__name__,
        }


async def _unstick_cdp_page_target(target: dict[str, Any], *, timeout_s: float = 1.0) -> bool:
    """Non-destructively abort infinite pending loads or stray modal dialogs on a stuck tab."""
    ws_url = str(target.get("webSocketDebuggerUrl") or "")
    if not ws_url:
        return False
    try:
        await _cdp_ws_exchange(
            ws_url,
            [
                {"id": 1, "method": "Page.stopLoading"},
                {"id": 2, "method": "Page.handleJavaScriptDialog", "params": {"accept": False}},
            ],
            await_ids={1},
            timeout_s=timeout_s,
        )
        return True
    except Exception:
        # Even if waiting for id=1 timed out, fire-and-forget stopLoading best-effort.
        try:
            await _cdp_ws_exchange(
                ws_url,
                [{"id": 1, "method": "Page.stopLoading"}],
                await_ids=set(),
                timeout_s=0.6,
            )
            return True
        except Exception:
            return False


def _looks_like_pending_navigation_target(target: dict[str, Any]) -> bool:
    url = str(target.get("url") or "").strip()
    title = str(target.get("title") or "").strip()
    if not url or url == "about:blank" or url.startswith(("chrome://", "devtools://")):
        return False
    if not title:
        return True
    try:
        host = (urlparse(url).hostname or "").lower()
        norm_title = title.lower().lstrip("www.")
        norm_host = host.lstrip("www.")
        if norm_host and (norm_title == norm_host or title.startswith(("http://", "https://"))):
            return True
    except Exception:
        pass
    return False


async def recover_stuck_cdp_targets(
    cdp_url: str,
    *,
    close_if_still_stuck: bool = False,
    probe_timeout_s: float = CDP_TARGET_PROBE_TIMEOUT_S,
) -> dict[str, Any]:
    """Detect and unstick Chrome page targets that block Playwright connect_over_cdp."""
    summary: dict[str, Any] = {
        "acted": False,
        "phase": "close" if close_if_still_stuck else "stop_loading",
        "totalPages": 0,
        "stuckCount": 0,
        "stopped": [],
        "closed": [],
    }
    try:
        status, raw = await _cdp_http_request(cdp_url, "/json/list", method="GET", timeout_s=2.0)
        if status != 200:
            return summary
        targets = json.loads(raw)
        if not isinstance(targets, list):
            return summary
    except Exception:
        return summary

    page_targets = [
        t for t in targets
        if isinstance(t, dict)
        and t.get("type") == "page"
        and t.get("id")
        and t.get("webSocketDebuggerUrl")
        and not str(t.get("url") or "").startswith("devtools://")
    ]
    summary["totalPages"] = len(page_targets)
    if not page_targets:
        return summary

    probes = await asyncio.gather(
        *(_probe_cdp_page_target(t, timeout_s=probe_timeout_s) for t in page_targets),
        return_exceptions=False,
    )
    stuck_targets = [t for t, pr in zip(page_targets, probes) if not pr.get("ok")]
    summary["stuckCount"] = len(stuck_targets)

    if not close_if_still_stuck:
        candidates = stuck_targets or [t for t in page_targets if _looks_like_pending_navigation_target(t)]
        if not candidates:
            return summary
        results = await asyncio.gather(
            *(_unstick_cdp_page_target(t) for t in candidates),
            return_exceptions=False,
        )
        for t, sent in zip(candidates, results):
            if sent:
                safe_url = _sanitize_cdp_target_url(t.get("url"))
                summary["stopped"].append({"id": str(t["id"]), "url": safe_url})
        summary["acted"] = bool(summary["stopped"])
        if summary["acted"]:
            urls = ", ".join(item["url"] for item in summary["stopped"])
            print(f"[clouddive-browser] cdp_connect_recovery(stop_loading): {urls}", file=sys.stderr, flush=True)
        return summary

    # Phase B: surgically close ONLY targets confirmed unresponsive even after stopLoading
    # (or still stuck in pending navigation after Phase A failed to unstick connect_over_cdp).
    to_close = stuck_targets or [t for t in page_targets if _looks_like_pending_navigation_target(t)]
    if not to_close:
        return summary
    if len(to_close) >= len(page_targets):
        # Keep Chrome alive with a clean about:blank tab before closing the last wedged tab.
        try:
            st, _ = await _cdp_http_request(cdp_url, "/json/new?about:blank", method="PUT", timeout_s=2.0)
            if st >= 400:
                await _cdp_http_request(cdp_url, "/json/new?about:blank", method="GET", timeout_s=2.0)
        except Exception:
            pass
    for t in to_close:
        tid = str(t["id"])
        try:
            st, _ = await _cdp_http_request(cdp_url, f"/json/close/{quote(tid, safe='')}", method="GET", timeout_s=2.0)
            if st < 400:
                safe_url = _sanitize_cdp_target_url(t.get("url"))
                summary["closed"].append({"id": tid, "url": safe_url})
        except Exception:
            continue
    summary["acted"] = bool(summary["closed"])
    if summary["acted"]:
        urls = ", ".join(item["url"] for item in summary["closed"])
        print(f"[clouddive-browser] cdp_connect_recovery(closed_unresponsive): {urls}", file=sys.stderr, flush=True)
    return summary


class BrowserEngine:
    """Async Playwright/CDP engine with in-memory reference table and resilient reconnect."""

    def __init__(
        self,
        cdp_url: str | None = None,
        run_dir: str | Path | None = None,
        downloads_dir: str | Path | None = None,
        display: str | None = None,
        width: int = DESKTOP_WIDTH,
        height: int = DESKTOP_HEIGHT,
    ):
        self.cdp_url = cdp_url or os.environ.get("CLOUDDIVE_CDP_URL", "http://127.0.0.1:9222")
        self.run_dir = Path(run_dir or os.environ.get("CLOUDDIVE_RUN_DIR", "/tmp/clouddive-run"))
        self.downloads_dir = Path(
            downloads_dir or Path(os.environ.get("CLOUDDIVE_WORKSPACE", "/workspace")) / "downloads"
        )
        self.display = display or os.environ.get("DISPLAY", ":99")
        self.width = max(1, int(width))
        self.height = max(1, int(height))
        self._playwright = None
        self._browser = None
        self._context = None
        self._active_page = None
        self._opened_from: dict[Any, int] = {}
        self._last_download: dict[Any, Any] = {}
        self._crashed_pages: set[Any] = set()
        self._crash_listener_pages: set[Any] = set()
        self._dialog_listener_pages: set[Any] = set()
        self._pending_dialogs: dict[Any, dict[str, Any]] = {}
        self._dialog_events: dict[Any, asyncio.Event] = {}
        self._dialog_paused_tasks: dict[Any, list[asyncio.Task]] = {}
        # Share one monotonically increasing sequence so a stale ref cannot hit another tab.
        self._next_global_ref = count(1)
        self._next_tab_id = count(1)
        self._page_tab_ids: dict[Any, str] = {}
        self._frame_ref_maps: dict[Any, _PageRefs] = {}
        self._last_cdp_recovery: dict[str, Any] | None = None
        self._revoked_revisions_lt: int = 0
        self._revocation_waiters: set[asyncio.Event] = set()
        self._any_dialog_waiters: set[asyncio.Event] = set()
        self._needs_foreground_sync: bool = False
        self._lock = asyncio.Lock()

    def notify_control_state(self, control: Any, revision: Any = None) -> None:
        """Immediately record human takeover revocation without waiting for delayed CDP detach or self._lock."""
        ctrl_low = str(control or "").strip().lower()
        if ctrl_low in ("user", "agent"):
            self._needs_foreground_sync = True
        if ctrl_low == "user":
            try:
                rev_int = int(revision)
            except (TypeError, ValueError):
                rev_int = self._revoked_revisions_lt + 1
            if rev_int > self._revoked_revisions_lt:
                self._revoked_revisions_lt = rev_int
            for ev in tuple(self._revocation_waiters):
                ev.set()

    def _is_revision_revoked(self, revision: Any) -> bool:
        if revision is None or self._revoked_revisions_lt <= 0:
            return False
        try:
            return int(revision) < self._revoked_revisions_lt
        except (TypeError, ValueError):
            return False

    def _assert_revision_not_revoked(self, revision: Any) -> None:
        if self._is_revision_revoked(revision):
            raise HandoffInterrupted("Desktop is currently under human control (revision revoked).")

    async def _await_abortable_for_revision(
        self,
        coro,
        *,
        revision: Any = None,
        abort_on_dialog: bool = False,
    ):
        """Await a probe coroutine while immediately cancelling & raising on takeover revocation
        (highest priority -> HandoffInterrupted 125/409) or pre-goto dialog (cross_tab_guard)."""
        self._assert_revision_not_revoked(revision)
        if abort_on_dialog and any(pg in self._pending_dialogs for pg in self._valid_pages()):
            raise _StructuredBrowserError(
                "检测到待处理 JS 弹窗，受保护导航已暂停（零导航、零关闭弹窗）。请先用 browser(action='dialog') 或 tabs 核实。",
                error_category="cross_tab_guard",
            )
        if revision is None and not abort_on_dialog:
            return await coro
        wait_tasks: set[asyncio.Task] = set()
        probe_task = asyncio.create_task(coro)
        wait_tasks.add(probe_task)
        revoke_ev: asyncio.Event | None = None
        revoke_task: asyncio.Task | None = None
        if revision is not None:
            revoke_ev = asyncio.Event()
            self._revocation_waiters.add(revoke_ev)
            revoke_task = asyncio.create_task(revoke_ev.wait())
            wait_tasks.add(revoke_task)
        dialog_ev: asyncio.Event | None = None
        dialog_task: asyncio.Task | None = None
        if abort_on_dialog:
            dialog_ev = asyncio.Event()
            self._any_dialog_waiters.add(dialog_ev)
            dialog_task = asyncio.create_task(dialog_ev.wait())
            wait_tasks.add(dialog_task)
        try:
            done, _ = await asyncio.wait(wait_tasks, return_when=asyncio.FIRST_COMPLETED)
            # Revocation ALWAYS takes precedence over dialogs and probe completion.
            if self._is_revision_revoked(revision):
                if not probe_task.done():
                    probe_task.cancel()
                    try:
                        await probe_task
                    except BaseException:
                        pass
                raise HandoffInterrupted("Desktop is currently under human control (revision revoked).")
            if probe_task in done and not probe_task.cancelled():
                p_exc = probe_task.exception()
                if p_exc is not None:
                    raise p_exc
            if abort_on_dialog and (
                (dialog_task is not None and dialog_task in done)
                or any(pg in self._pending_dialogs for pg in self._valid_pages())
            ):
                if not probe_task.done():
                    probe_task.cancel()
                    try:
                        await probe_task
                    except BaseException:
                        pass
                self._assert_revision_not_revoked(revision)
                raise _StructuredBrowserError(
                    "检测到待处理 JS 弹窗，受保护导航已暂停（零导航、零关闭弹窗）。请先用 browser(action='dialog') 或 tabs 核实。",
                    error_category="cross_tab_guard",
                )
            res = await probe_task
            self._assert_revision_not_revoked(revision)
            if abort_on_dialog and any(pg in self._pending_dialogs for pg in self._valid_pages()):
                raise _StructuredBrowserError(
                    "检测到待处理 JS 弹窗，受保护导航已暂停（零导航、零关闭弹窗）。请先用 browser(action='dialog') 或 tabs 核实。",
                    error_category="cross_tab_guard",
                )
            return res
        finally:
            for t in (revoke_task, dialog_task):
                if t is not None and not t.done():
                    t.cancel()
                    try:
                        await t
                    except asyncio.CancelledError:
                        pass
            if not probe_task.done():
                probe_task.cancel()
                try:
                    await probe_task
                except BaseException:
                    pass
            if revoke_ev is not None:
                self._revocation_waiters.discard(revoke_ev)
            if dialog_ev is not None:
                self._any_dialog_waiters.discard(dialog_ev)

    def _get_page_tab_id(self, page: Any) -> str:
        if page is None:
            return ""
        tid = self._page_tab_ids.get(page)
        if tid is None:
            tid = f"t{next(self._next_tab_id)}"
            self._page_tab_ids[page] = tid
        return tid

    def _build_page_key(self, page: Any) -> str:
        if page is None:
            return ""
        tid = self._get_page_tab_id(page)
        raw_url = str(getattr(page, "url", "") or "")
        refs = self._frame_ref_maps.get(page)
        main_frame = getattr(page, "main_frame", None) or page
        doc_id = refs.documents.get(main_frame, "") if refs else ""
        return _compute_internal_page_key(tid, raw_url, doc_id=doc_id)

    def set_resolution(self, width: int, height: int) -> None:
        self.width = max(1, int(width))
        self.height = max(1, int(height))

    @staticmethod
    async def _run_x11_cmd(
        cmd: list[str],
        *,
        env: dict[str, str],
        timeout: float = RESIZE_X11_STEP_TIMEOUT_S,
    ) -> tuple[int, str]:
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                env=env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError:
            return 127, ""
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
            return 124, ""
        return int(proc.returncode or 0), stdout.decode("utf-8", "replace")

    async def _resize_windows_via_wmctrl(self, w: int, h: int, env: dict[str, str]) -> int:
        rc, out = await self._run_x11_cmd(["wmctrl", "-l", "-x"], env=env, timeout=RESIZE_X11_STEP_TIMEOUT_S)
        if rc != 0 or not out:
            return 0
        wids: list[str] = []
        seen: set[str] = set()
        for line in out.splitlines():
            parts = line.split(None, 4)
            if len(parts) < 3:
                continue
            wid, desktop_id, wm_class = parts[0], parts[1], parts[2].lower()
            if desktop_id == "-1":
                continue
            if ("chrome" in wm_class or "chromium" in wm_class) and wid not in seen:
                seen.add(wid)
                wids.append(wid)
                if len(wids) >= RESIZE_MAX_X11_WINDOWS:
                    break
        if not wids:
            return 0

        async def _resize_one(wid: str) -> bool:
            await self._run_x11_cmd(
                ["wmctrl", "-i", "-r", wid, "-b", "remove,maximized_vert,maximized_horz"],
                env=env,
                timeout=RESIZE_X11_STEP_TIMEOUT_S,
            )
            rc_mv, _ = await self._run_x11_cmd(
                ["wmctrl", "-i", "-r", wid, "-e", f"0,0,0,{w},{h}"],
                env=env,
                timeout=RESIZE_X11_STEP_TIMEOUT_S,
            )
            return rc_mv == 0

        results = await asyncio.gather(*(_resize_one(wid) for wid in wids), return_exceptions=True)
        return sum(1 for ok in results if ok is True)

    async def _resize_windows_via_xdotool(self, w: int, h: int, env: dict[str, str]) -> int:
        rc, out = await self._run_x11_cmd(
            ["xdotool", "search", "--onlyvisible", "--class", "chrome"],
            env=env,
            timeout=RESIZE_X11_STEP_TIMEOUT_S,
        )
        if rc != 0 or not out:
            return 0
        wids: list[str] = []
        seen: set[str] = set()
        for line in out.splitlines():
            wid = line.strip()
            if wid and wid not in seen:
                seen.add(wid)
                wids.append(wid)
                if len(wids) >= RESIZE_MAX_X11_WINDOWS:
                    break
        if not wids:
            return 0

        async def _resize_one(wid: str) -> bool:
            rc_mv, _ = await self._run_x11_cmd(
                ["xdotool", "windowmove", wid, "0", "0", "windowsize", wid, str(w), str(h)],
                env=env,
                timeout=RESIZE_X11_STEP_TIMEOUT_S,
            )
            return rc_mv == 0

        results = await asyncio.gather(*(_resize_one(wid) for wid in wids), return_exceptions=True)
        return sum(1 for ok in results if ok is True)

    async def resize_window_to_desktop(self, width: int, height: int) -> dict[str, Any]:
        """Best-effort resize/reposition all visible Chrome windows to match a live desktop
        resolution change with tight per-step timeouts and fast wmctrl/xdotool fallback."""
        self.set_resolution(width, height)
        w = self.width
        h = self.height

        # 1. Try CDP Browser.setWindowBounds with tight per-step & total deadlines when connected.
        if self.connected and self._context is not None:
            pages = self._valid_pages()
            target_page = self._active_page if self._active_page in pages else (pages[0] if pages else None)
            if target_page is not None and hasattr(self._context, "new_cdp_session"):
                deadline = time.monotonic() + RESIZE_CDP_TOTAL_TIMEOUT_S

                def _step_budget(cap: float = RESIZE_CDP_STEP_TIMEOUT_S) -> float:
                    return max(0.05, min(cap, deadline - time.monotonic()))

                cdp = None
                resized_win_ids: set[int] = set()
                try:
                    cdp = await asyncio.wait_for(self._context.new_cdp_session(target_page), timeout=_step_budget())

                    async def _apply_win_bounds(win_id: int, bounds: dict[str, Any] | None) -> bool:
                        state = str((bounds or {}).get("windowState") or "normal")
                        if state in ("maximized", "fullscreen"):
                            await asyncio.wait_for(
                                cdp.send("Browser.setWindowBounds", {"windowId": win_id, "bounds": {"windowState": "normal"}}),
                                timeout=_step_budget(),
                            )
                        await asyncio.wait_for(
                            cdp.send(
                                "Browser.setWindowBounds",
                                {"windowId": win_id, "bounds": {"left": 0, "top": 0, "width": w, "height": h}},
                            ),
                            timeout=_step_budget(),
                        )
                        return True

                    win_info = await asyncio.wait_for(cdp.send("Browser.getWindowForTarget"), timeout=_step_budget())
                    win_id = win_info.get("windowId") if isinstance(win_info, dict) else None
                    bounds = win_info.get("bounds") if isinstance(win_info, dict) else {}
                    if win_id is not None:
                        await _apply_win_bounds(win_id, bounds)
                        resized_win_ids.add(win_id)

                    # Fast multi-window pass via Target.getTargets on the same CDP session when >1 page exists.
                    if len(pages) > 1 and (deadline - time.monotonic()) > 0.15:
                        try:
                            targets_resp = await asyncio.wait_for(
                                cdp.send("Target.getTargets"),
                                timeout=_step_budget(0.25),
                            )
                            target_infos = targets_resp.get("targetInfos") if isinstance(targets_resp, dict) else None
                            if isinstance(target_infos, list):
                                page_tids = [
                                    str(t.get("targetId"))
                                    for t in target_infos
                                    if isinstance(t, dict) and t.get("type") == "page" and t.get("targetId")
                                ][:RESIZE_MAX_X11_WINDOWS]
                                if len(page_tids) > 1 and (deadline - time.monotonic()) > 0.12:
                                    win_lookups = await asyncio.gather(
                                        *(
                                            asyncio.wait_for(
                                                cdp.send("Browser.getWindowForTarget", {"targetId": tid}),
                                                timeout=_step_budget(0.25),
                                            )
                                            for tid in page_tids
                                        ),
                                        return_exceptions=True,
                                    )
                                    extra_windows: dict[int, dict[str, Any]] = {}
                                    for info in win_lookups:
                                        if not isinstance(info, dict):
                                            continue
                                        other_id = info.get("windowId")
                                        if other_id is not None and other_id not in resized_win_ids and other_id not in extra_windows:
                                            extra_windows[other_id] = info.get("bounds") if isinstance(info.get("bounds"), dict) else {}
                                    if extra_windows and (deadline - time.monotonic()) > 0.1:
                                        extra_results = await asyncio.gather(
                                            *(_apply_win_bounds(oid, ob) for oid, ob in extra_windows.items()),
                                            return_exceptions=True,
                                        )
                                        for oid, res in zip(extra_windows.keys(), extra_results):
                                            if res is True:
                                                resized_win_ids.add(oid)
                        except Exception:
                            pass

                    if resized_win_ids:
                        return {
                            "ok": True,
                            "resized": True,
                            "method": "cdp",
                            "windows": len(resized_win_ids),
                            "width": w,
                            "height": h,
                        }
                except Exception:
                    pass
                finally:
                    if cdp is not None:
                        try:
                            await asyncio.wait_for(cdp.detach(), timeout=0.25)
                        except Exception:
                            pass

        # 2. Fast fallback: batch-resize all visible Chrome windows via wmctrl (unmaximizing first),
        #    falling back to xdotool batch resize if wmctrl is unavailable or finds no windows.
        env = dict(os.environ)
        if self.display:
            env["DISPLAY"] = self.display

        wmctrl_count = await self._resize_windows_via_wmctrl(w, h, env)
        if wmctrl_count > 0:
            return {"ok": True, "resized": True, "method": "wmctrl", "windows": wmctrl_count, "width": w, "height": h}

        xdotool_count = await self._resize_windows_via_xdotool(w, h, env)
        if xdotool_count > 0:
            return {"ok": True, "resized": True, "method": "xdotool", "windows": xdotool_count, "width": w, "height": h}

        return {"ok": True, "resized": False, "width": w, "height": h}

    @property
    def connected(self) -> bool:
        try:
            return self._browser is not None and self._browser.is_connected()
        except Exception:
            return False

    async def detach(self) -> dict[str, Any]:
        """Release Playwright CDP connection cleanly without terminating Chrome."""
        async with self._lock:
            await self._reset_connection(keep_playwright=True)
            return {"ok": True, "detached": True}

    async def _reset_connection(self, *, keep_playwright: bool = False) -> None:
        self._active_page = None
        self._context = None
        self._needs_foreground_sync = True
        self._opened_from.clear()
        self._last_download.clear()
        self._crashed_pages.clear()
        self._crash_listener_pages.clear()
        self._dialog_listener_pages.clear()
        self._pending_dialogs.clear()
        self._dialog_events.clear()
        for tasks in self._dialog_paused_tasks.values():
            for t in tasks:
                if not t.done():
                    t.cancel()
        self._dialog_paused_tasks.clear()
        self._frame_ref_maps.clear()
        self._page_tab_ids.clear()
        if self._browser is not None:
            try:
                await self._browser.close()
            except Exception:
                pass
            self._browser = None
        if not keep_playwright and self._playwright is not None:
            try:
                await self._playwright.stop()
            except Exception:
                pass
            self._playwright = None

    def _log_crash_event(self, context: str, err: Any = None) -> None:
        safe_ctx = re.sub(r"[^a-zA-Z0-9_:-]", "_", str(context or "unknown"))[:48]
        code = _classify_crash_log_code(err)
        try:
            print(f"[clouddive-browser] crashed tab handled ({safe_ctx}): {code}", file=sys.stderr, flush=True)
        except Exception:
            pass

    def _clear_page_dialog_state(self, pg: Any) -> None:
        self._pending_dialogs.pop(pg, None)
        ev = self._dialog_events.pop(pg, None)
        if ev is not None:
            ev.clear()
        tasks = self._dialog_paused_tasks.pop(pg, None)
        if tasks:
            for t in tasks:
                if not t.done():
                    t.cancel()

    def _mark_page_crashed(self, pg: Any, *, reason: str = "") -> None:
        if pg is None:
            return
        self._crashed_pages.add(pg)
        self._frame_ref_maps.pop(pg, None)
        self._clear_page_dialog_state(pg)
        if self._active_page is pg:
            self._active_page = None
        if reason:
            self._log_crash_event(reason)

    def _pending_dialog_payload(self, pg: Any) -> dict[str, Any] | None:
        entry = self._pending_dialogs.get(pg)
        if not isinstance(entry, dict):
            return None
        return {
            "pending": True,
            "type": entry.get("type") or "alert",
            "message": sanitize_urls_in_text(entry.get("message") or ""),
            "defaultValue": sanitize_urls_in_text(entry.get("defaultValue") or ""),
        }

    def _attach_page_listeners(self, pg: Any) -> None:
        if pg is None:
            return
        on_fn = getattr(pg, "on", None)
        if not callable(on_fn):
            return
        if pg not in self._crash_listener_pages:
            self._crash_listener_pages.add(pg)

            def _on_crash(*_args, **_kwargs):
                self._mark_page_crashed(pg, reason="page_crash_event")

            def _on_close(*_args):
                self._frame_ref_maps.pop(pg, None)
                self._page_tab_ids.pop(pg, None)
                self._opened_from.pop(pg, None)
                self._last_download.pop(pg, None)
                self._crash_listener_pages.discard(pg)
                self._dialog_listener_pages.discard(pg)

            try:
                on_fn("crash", _on_crash)
                on_fn("close", _on_close)
                on_fn("download", lambda download: self._last_download.update({pg: download}))
            except Exception:
                self._crash_listener_pages.discard(pg)

        if pg not in self._dialog_listener_pages:
            self._dialog_listener_pages.add(pg)

            def _on_dialog(dialog, *_args, **_kwargs):
                d_type = str(getattr(dialog, "type", "") or "alert")
                d_msg = str(getattr(dialog, "message", "") or "")
                d_default = str(getattr(dialog, "default_value", getattr(dialog, "defaultValue", "")) or "")
                self._pending_dialogs[pg] = {
                    "dialog": dialog,
                    "type": d_type,
                    "message": d_msg,
                    "defaultValue": d_default,
                    "createdAt": time.monotonic(),
                }
                ev = self._dialog_events.get(pg)
                if ev is not None:
                    ev.set()
                for any_ev in tuple(self._any_dialog_waiters):
                    any_ev.set()

            try:
                on_fn("dialog", _on_dialog)
            except Exception:
                self._dialog_listener_pages.discard(pg)

    def _track_paused_dialog_task(self, pg: Any, task: asyncio.Task) -> None:
        def _swallow_exc(t: asyncio.Task) -> None:
            try:
                if not t.cancelled():
                    t.exception()
            except Exception:
                pass

        task.add_done_callback(_swallow_exc)
        self._dialog_paused_tasks.setdefault(pg, []).append(task)

    async def _settle_paused_dialog_tasks(self, pg: Any, *, timeout: float = 0.5) -> None:
        tasks = self._dialog_paused_tasks.pop(pg, None)
        if not tasks:
            return
        pending = [t for t in tasks if not t.done()]
        if pending:
            done, still = await asyncio.wait(pending, timeout=timeout)
            for t in done:
                try:
                    t.result()
                except Exception:
                    pass
            for t in still:
                t.cancel()

    async def _await_with_dialog_guard(
        self,
        page: Any,
        coro,
        *,
        eager: bool = False,
        is_dispatched: Callable[[], bool] | None = None,
        revision: Any = None,
    ) -> tuple[bool, Any]:
        """Await a Playwright action without deadlocking if the page opens a blocking JS dialog.
        - Revocation (`HandoffInterrupted`) & safety guards (`_StructuredBrowserError`) ALWAYS take precedence
          over dialog pause handling and are never swallowed.
        - When `is_dispatched` is supplied (protected open), any dialog firing BEFORE `is_dispatched()` becomes
          True immediately cancels & awaits `action_task` cleanly (never tracks it as a paused task, never returns
          `ok=True`), raising `cross_tab_guard` (or `HandoffInterrupted` if revoked)."""
        ev = self._dialog_events.get(page)
        if ev is None:
            ev = asyncio.Event()
            self._dialog_events[page] = ev
        ev.clear()

        if eager:
            loop = asyncio.get_running_loop()
            try:
                action_task = asyncio.Task(coro, loop=loop, eager_start=True)
            except TypeError:
                action_task = asyncio.create_task(coro)
            if action_task.done():
                res = action_task.result()
                return (page in self._pending_dialogs), res
        else:
            action_task = asyncio.create_task(coro)

        dialog_wait_task = asyncio.create_task(ev.wait())
        any_dlg_ev: asyncio.Event | None = None
        any_dlg_task: asyncio.Task | None = None
        revoke_ev: asyncio.Event | None = None
        revoke_task: asyncio.Task | None = None
        if is_dispatched is not None:
            any_dlg_ev = asyncio.Event()
            self._any_dialog_waiters.add(any_dlg_ev)
            any_dlg_task = asyncio.create_task(any_dlg_ev.wait())
            if revision is not None:
                revoke_ev = asyncio.Event()
                self._revocation_waiters.add(revoke_ev)
                revoke_task = asyncio.create_task(revoke_ev.wait())

        async def _cancel_and_drain(t: asyncio.Task | None) -> BaseException | None:
            if t is None:
                return None
            if not t.done():
                t.cancel()
            try:
                await t
            except asyncio.CancelledError:
                return None
            except BaseException as exc:
                return exc
            return None

        try:
            wait_set: set[asyncio.Task] = {action_task, dialog_wait_task}
            if any_dlg_task is not None:
                wait_set.add(any_dlg_task)
            if revoke_task is not None:
                wait_set.add(revoke_task)
            done, _ = await asyncio.wait(wait_set, return_when=asyncio.FIRST_COMPLETED)

            # 1. Revocation / structured guard errors raised by `action_task` ALWAYS win immediately!
            if action_task.done() and not action_task.cancelled():
                act_exc = action_task.exception()
                if isinstance(act_exc, (HandoffInterrupted, _StructuredBrowserError)):
                    raise act_exc

            # 2. Pre-dispatch revocation ALWAYS takes precedence over dialogs!
            dispatched_now = True if is_dispatched is None else bool(is_dispatched())
            if not dispatched_now and revision is not None and self._is_revision_revoked(revision):
                drained_exc = await _cancel_and_drain(action_task)
                if isinstance(drained_exc, HandoffInterrupted):
                    raise drained_exc
                raise HandoffInterrupted("Desktop is currently under human control (revision revoked).")

            # 3. Pre-dispatch dialog on ANY page: cancel & drain `action_task` cleanly (ZERO paused task,
            #    ZERO navigation after dialog dismiss, NEVER returns open.ok=true) -> raise cross_tab_guard!
            any_pending_now = any(pg in self._pending_dialogs for pg in self._valid_pages())
            pre_dialog_hit = (
                not dispatched_now
                and (
                    (dialog_wait_task in done)
                    or (any_dlg_task is not None and any_dlg_task in done)
                    or any_pending_now
                )
            )
            if pre_dialog_hit:
                drained_exc = await _cancel_and_drain(action_task)
                if isinstance(drained_exc, HandoffInterrupted) or (
                    revision is not None and self._is_revision_revoked(revision)
                ):
                    raise HandoffInterrupted("Desktop is currently under human control (revision revoked).")
                if isinstance(drained_exc, _StructuredBrowserError):
                    raise drained_exc
                raise _StructuredBrowserError(
                    "检测到待处理 JS 弹窗，受保护导航已暂停（零导航、零关闭弹窗）。请先用 browser(action='dialog') 或 tabs 核实。",
                    error_category="cross_tab_guard",
                )

            # 4. Post-dispatch dialog on `page` (ONLY when goto/action was genuinely dispatched!):
            if dialog_wait_task in done and page in self._pending_dialogs:
                if not action_task.done():
                    await asyncio.wait({action_task}, timeout=0.05)
                if action_task.done() and not action_task.cancelled():
                    act_exc = action_task.exception()
                    if isinstance(act_exc, (HandoffInterrupted, _StructuredBrowserError)):
                        raise act_exc
                    try:
                        action_task.result()
                    except Exception:
                        pass
                elif not action_task.done():
                    self._track_paused_dialog_task(page, action_task)
                return True, self._pending_dialog_payload(page)

            # 5. If only `any_dlg_task` or `revoke_task` fired AFTER `goto` was already dispatched,
            #    wait for `action_task` vs `dialog_wait_task` to finish normally.
            if action_task not in done:
                done2, _ = await asyncio.wait(
                    {action_task, dialog_wait_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if action_task.done() and not action_task.cancelled():
                    act_exc = action_task.exception()
                    if isinstance(act_exc, (HandoffInterrupted, _StructuredBrowserError)):
                        raise act_exc
                if dialog_wait_task in done2 and page in self._pending_dialogs:
                    if not action_task.done():
                        await asyncio.wait({action_task}, timeout=0.05)
                    if action_task.done() and not action_task.cancelled():
                        act_exc = action_task.exception()
                        if isinstance(act_exc, (HandoffInterrupted, _StructuredBrowserError)):
                            raise act_exc
                        try:
                            action_task.result()
                        except Exception:
                            pass
                    elif not action_task.done():
                        self._track_paused_dialog_task(page, action_task)
                    return True, self._pending_dialog_payload(page)

            res = await action_task
            return (page in self._pending_dialogs), res
        except BaseException:
            if not action_task.done():
                action_task.cancel()
                try:
                    await action_task
                except BaseException:
                    pass
            raise
        finally:
            for t in (dialog_wait_task, any_dlg_task, revoke_task):
                if t is not None and not t.done():
                    t.cancel()
                    try:
                        await t
                    except asyncio.CancelledError:
                        pass
            if any_dlg_ev is not None:
                self._any_dialog_waiters.discard(any_dlg_ev)
            if revoke_ev is not None:
                self._revocation_waiters.discard(revoke_ev)

    async def _dismiss_stale_dialog_for_navigation(self, page: Any) -> dict[str, Any] | None:
        entry = self._pending_dialogs.pop(page, None)
        if not entry:
            return None
        ev = self._dialog_events.get(page)
        if ev is not None:
            ev.clear()
        dlg = entry.get("dialog")
        dismiss_fn = getattr(dlg, "dismiss", None)
        if callable(dismiss_fn):
            try:
                await asyncio.wait_for(dismiss_fn(), timeout=2.0)
            except Exception:
                pass
        await self._settle_paused_dialog_tasks(page, timeout=0.35)
        return {
            "type": entry.get("type") or "alert",
            "message": sanitize_urls_in_text(str(entry.get("message") or "")),
        }

    @staticmethod
    async def _safe_dispose_elem(elem: Any, *, dialog_pending: bool = False) -> None:
        if elem is None:
            return
        disp = getattr(elem, "dispose", None)
        if not callable(disp):
            return
        try:
            await asyncio.wait_for(disp(), timeout=0.3 if dialog_pending else 2.0)
        except Exception:
            pass

    async def _close_crashed_page(self, pg: Any) -> None:
        if pg is None:
            return
        self._mark_page_crashed(pg)
        close_fn = getattr(pg, "close", None)
        if callable(close_fn):
            try:
                await asyncio.wait_for(close_fn(), timeout=2.0)
            except Exception:
                pass

    async def _create_fresh_page(self) -> Any:
        pg = await self._context.new_page()
        self._attach_page_listeners(pg)
        self._active_page = pg
        return pg

    async def _goto_with_crash_recovery(
        self,
        page: Any,
        url: str,
        *,
        wait_until: str = "domcontentloaded",
        timeout_ms: int = 30_000,
        action: str = "open",
        allow_crash_recovery: bool = True,
    ) -> tuple[Any, bool]:
        try:
            await page.goto(url, wait_until=wait_until, timeout=timeout_ms)
            return page, False
        except Exception as err:
            if not allow_crash_recovery or not (_is_page_crashed_error(err) or _is_page_target_closed_error(err)):
                raise
            self._log_crash_event(f"{action}:goto_retry", err)
            await self._close_crashed_page(page)
            if not self.connected or self._context is None:
                await self._ensure_connected()
            fresh_page = await self._create_fresh_page()
            await fresh_page.goto(url, wait_until=wait_until, timeout=timeout_ms)
            return fresh_page, True

    async def _connect_over_cdp_once(self, timeout_ms: int) -> None:
        await self._reset_connection(keep_playwright=True)
        if self._playwright is None:
            from playwright.async_api import async_playwright

            self._playwright = await async_playwright().start()
        try:
            self._browser = await self._playwright.chromium.connect_over_cdp(self.cdp_url, timeout=timeout_ms)
        except Exception:
            await self._reset_connection(keep_playwright=False)
            raise

    async def _ensure_connected(self):
        if self.connected and self._context is not None:
            return
        timeout_ms = _resolve_cdp_connect_timeout_ms()
        self._last_cdp_recovery = None
        try:
            await self._connect_over_cdp_once(timeout_ms)
        except Exception as first_err:
            if not _is_cdp_connect_timeout_error(first_err):
                raise
            # Phase A: non-destructively abort stuck pending loads / modal dialogs on wedged tabs.
            rec_a = await recover_stuck_cdp_targets(self.cdp_url, close_if_still_stuck=False)
            self._last_cdp_recovery = rec_a
            connected_after_a = False
            if rec_a.get("acted"):
                await asyncio.sleep(0.25)
                try:
                    await self._connect_over_cdp_once(timeout_ms)
                    connected_after_a = True
                except Exception as second_err:
                    if not _is_cdp_connect_timeout_error(second_err):
                        raise
            if not connected_after_a:
                # Phase B: surgically close ONLY targets still wedged after Page.stopLoading.
                rec_b = await recover_stuck_cdp_targets(self.cdp_url, close_if_still_stuck=True)
                if rec_b.get("acted"):
                    self._last_cdp_recovery = {
                        "stopped": rec_a.get("stopped") or [],
                        "closed": rec_b.get("closed") or [],
                        "phase": "close",
                    }
                    await asyncio.sleep(0.25)
                    await self._connect_over_cdp_once(timeout_ms)
                else:
                    raise first_err

        contexts = self._browser.contexts
        self._context = contexts[0] if contexts else await self._browser.new_context(viewport={"width": self.width, "height": self.height})
        ctx_on = getattr(self._context, "on", None)
        if callable(ctx_on):
            try:
                ctx_on("page", lambda pg: self._attach_page_listeners(pg))
            except Exception:
                pass
        for pg in getattr(self._context, "pages", []) or []:
            self._attach_page_listeners(pg)

    def _valid_pages(self) -> list[Any]:
        if self._context is None:
            return []
        pages = []
        for pg in self._context.pages:
            try:
                if pg.is_closed():
                    self._crash_listener_pages.discard(pg)
                    self._dialog_listener_pages.discard(pg)
                    self._frame_ref_maps.pop(pg, None)
                    self._page_tab_ids.pop(pg, None)
                    self._clear_page_dialog_state(pg)
                    continue
                if pg in self._crashed_pages:
                    self._frame_ref_maps.pop(pg, None)
                    self._page_tab_ids.pop(pg, None)
                    self._clear_page_dialog_state(pg)
                    continue
                self._attach_page_listeners(pg)
                if str(pg.url or "").startswith("devtools://"):
                    continue
                pages.append(pg)
            except Exception:
                continue
        return pages

    async def _probe_page_state(self, pg: Any) -> tuple[bool, bool]:
        """Return (visible, focused) for a page without raising."""
        try:
            state = await asyncio.wait_for(
                pg.evaluate(
                    "() => ({ visible: document.visibilityState === 'visible', "
                    "focused: document.visibilityState === 'visible' && document.hasFocus() })"
                ),
                timeout=1.5,
            )
            if isinstance(state, dict):
                return bool(state.get("visible")), bool(state.get("focused"))
        except Exception:
            pass
        return False, False

    async def _get_x11_active_window_title(self) -> str:
        """Best-effort query of the active X11 window title for multi-window disambiguation."""
        env = dict(os.environ)
        if self.display:
            env["DISPLAY"] = self.display
        try:
            proc = await asyncio.create_subprocess_exec(
                "xdotool",
                "getactivewindow",
                "getwindowname",
                env=env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError:
            return ""
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=1.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
            return ""
        if (proc.returncode or 0) != 0:
            return ""
        return stdout.decode("utf-8", "replace").strip()

    async def _match_page_by_window_title(
        self,
        pages: list[Any],
        win_title: str,
        *,
        require_unique: bool = False,
    ) -> Any | None:
        raw_win = str(win_title or "").strip()
        if not raw_win:
            return None
        clean_win = re.sub(
            r"\s*[-–—]\s*(?:Google Chrome|Chromium)(?:\s*\([^)]*\))?\s*$",
            "",
            raw_win,
            flags=re.I,
        ).strip()
        win_clean_low = clean_win.lower()
        win_raw_low = raw_win.lower()
        best_pages: list[Any] = []
        best_rank: tuple[int, int] = (0, 0)
        for pg in pages:
            try:
                t = (await asyncio.wait_for(pg.title(), timeout=1.5) or "").strip()
            except Exception:
                t = ""
            t_low = t.lower()
            if not t_low:
                continue
            rank = (0, 0)
            if win_clean_low and t_low == win_clean_low:
                rank = (3, len(t_low))
            elif win_clean_low and (t_low in win_clean_low or win_clean_low in t_low):
                rank = (2, min(len(t_low), len(win_clean_low)))
            elif t_low in win_raw_low:
                rank = (1, len(t_low))
            if rank > best_rank:
                best_rank = rank
                best_pages = [pg]
            elif rank == best_rank and rank > (0, 0):
                best_pages.append(pg)
        if not best_pages:
            return None
        if require_unique and len(best_pages) != 1:
            return None
        return best_pages[0]

    async def _probe_foreground_readonly(self, action: str = "url") -> dict[str, Any]:
        """Strictly read-only foreground probe (`url`/`title`/`tabs`): never connects, wakes,
        creates pages, closes pages, mutates self._active_page, switches focus, or dismisses dialogs."""
        eff_action = action if action in ("url", "title", "tabs") else "url"
        if not self.connected or self._context is None:
            return {
                "ok": True,
                "action": eff_action,
                "url": "",
                "title": "",
                "tabId": "",
                "activeTabId": "",
                "tabCount": 0,
                **({"tabs": [], "tabDetails": [], "activeIndex": -1} if eff_action == "tabs" else {}),
                "foregroundKnown": False,
                "browserFocused": False,
                "foregroundReason": "browser_disconnected",
                "pendingDialogTabIds": [],
            }

        pages = self._valid_pages()
        active_page = self._active_page if self._active_page in pages else None
        active_tab_id = self._get_page_tab_id(active_page) if active_page is not None else ""
        pending_dialog_tab_ids = [self._get_page_tab_id(pg) for pg in pages if pg in self._pending_dialogs]
        if not pages:
            return {
                "ok": True,
                "action": eff_action,
                "url": "",
                "title": "",
                "tabId": "",
                "activeTabId": active_tab_id,
                "tabCount": 0,
                **({"tabs": [], "tabDetails": [], "activeIndex": -1} if eff_action == "tabs" else {}),
                "foregroundKnown": False,
                "browserFocused": False,
                "foregroundReason": "no_pages",
                "pendingDialogTabIds": pending_dialog_tab_ids,
            }

        async def _unknown_payload(reason: str) -> dict[str, Any]:
            live_pages = self._valid_pages()
            live_active = self._active_page if self._active_page in live_pages else None
            live_active_id = self._get_page_tab_id(live_active) if live_active is not None else ""
            live_pending = [self._get_page_tab_id(pg) for pg in live_pages if pg in self._pending_dialogs]
            extra_tabs: dict[str, Any] = {}
            if eff_action == "tabs" and live_pages:
                t_strs, t_dets, t_idx = await self._collect_tabs_info(live_active or live_pages[-1], live_pages)
                live_pending = [self._get_page_tab_id(pg) for pg in self._valid_pages() if pg in self._pending_dialogs]
                extra_tabs = {"tabs": t_strs, "tabDetails": t_dets, "activeIndex": t_idx}
            return {
                "ok": True,
                "action": eff_action,
                "url": "",
                "title": "",
                "tabId": "",
                "activeTabId": live_active_id,
                "tabCount": len(live_pages),
                **extra_tabs,
                "foregroundKnown": False,
                "browserFocused": False,
                "foregroundReason": reason,
                "pendingDialogTabIds": live_pending,
            }

        win_title = await self._get_x11_active_window_title()
        if win_title and not re.search(
            r"(?:^|[-–—]\s*)(?:Google Chrome|Chromium)(?:\s*\([^)]*\))?$",
            win_title,
            flags=re.I,
        ):
            return await _unknown_payload("non_browser_window")

        focused_pages: list[Any] = []
        dialog_blocked_pages: list[Any] = []
        # Probe focus on EVERY page including single-tab (never assume 1 tab == focused).
        for pg in pages:
            if pg in self._pending_dialogs:
                dialog_blocked_pages.append(pg)
                continue
            _vis, focused = await self._probe_page_state(pg)
            if focused:
                focused_pages.append(pg)

        fg_page: Any | None = None
        if len(focused_pages) == 1:
            fg_page = focused_pages[0]
        elif len(focused_pages) > 1 and win_title:
            # Strict uniqueness required: if two focused tabs tie on title (e.g. both "Work"),
            # NEVER guess the first tab — report ambiguous_focus / foregroundKnown=False.
            fg_page = await self._match_page_by_window_title(focused_pages, win_title, require_unique=True)

        if fg_page is None:
            if dialog_blocked_pages:
                reason = "pending_dialog"
            elif len(focused_pages) > 1:
                reason = "ambiguous_focus"
            else:
                reason = "no_focused_tab"
            return await _unknown_payload(reason)

        tabs, details, active_idx = await self._collect_tabs_info(fg_page, pages)
        # Re-read live pending dialog & active state after awaiting pg.title() so stale snapshots cannot slip through.
        live_pages = self._valid_pages()
        live_pending = [self._get_page_tab_id(pg) for pg in live_pages if pg in self._pending_dialogs]
        live_active = self._active_page if self._active_page in live_pages else None
        live_active_id = self._get_page_tab_id(live_active) if live_active is not None else ""
        if live_pending or fg_page not in live_pages:
            return await _unknown_payload("pending_dialog" if live_pending else "no_focused_tab")

        fg_tab_id = self._get_page_tab_id(fg_page)
        fg_page_key = self._build_page_key(fg_page)
        out: dict[str, Any] = {
            "ok": True,
            "action": eff_action,
            "url": sanitize_sensitive_url(fg_page.url or ""),
            "title": details[active_idx]["title"] if details else "",
            "tabId": fg_tab_id,
            "activeTabId": live_active_id,
            "tabCount": len(live_pages),
            "activeIndex": active_idx,
            "tabs": tabs,
            "tabDetails": details,
            "foregroundKnown": True,
            "browserFocused": True,
            "pendingDialogTabIds": live_pending,
        }
        if fg_page_key:
            out["pageKey"] = fg_page_key
        return out

    async def _verify_protected_open_target(
        self,
        target_page: Any,
        expected_tab_id: str,
        *,
        baseline_page_ids: tuple[int, ...] | None = None,
        control_check: ControlCheck | None = None,
        revision: Any = None,
    ) -> None:
        """Live atomic re-verification on the bound target_page inside the navigation task right before goto.
        Never re-selects another page, never absorbs newly appeared tabs into baseline, aborts immediately on
        takeover revocation during slow probes, and re-verifies original revision before the final target_page check."""
        self._assert_revision_not_revoked(revision)
        if not self.connected or self._context is None:
            raise _StructuredBrowserError(
                "导航前原子复核发现浏览器未连接，已暂停受保护导航（零导航、零关闭弹窗）。",
                error_category="foreground_uncertain",
            )

        def _check_pages(cur_pages: list[Any], *, prefix: str = "导航前原子复核") -> None:
            self._assert_revision_not_revoked(revision)
            if not cur_pages or target_page not in cur_pages:
                raise _StructuredBrowserError(
                    f"{prefix}发现目标标签页已关闭或不存在，已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            if baseline_page_ids is not None and tuple(id(pg) for pg in cur_pages) != baseline_page_ids:
                raise _StructuredBrowserError(
                    f"{prefix}发现标签页集合相对初始基线发生变化（新增/替换/关闭标签页），已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            if self._get_page_tab_id(target_page) != expected_tab_id:
                raise _StructuredBrowserError(
                    f"{prefix}发现绑定页面与 expectedTabId 不一致，已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            if self._active_page is not target_page:
                raise _StructuredBrowserError(
                    f"{prefix}发现活动标签页已偏离目标标签页，已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            if any(pg in self._pending_dialogs for pg in cur_pages):
                raise _StructuredBrowserError(
                    "检测到待处理 JS 弹窗，受保护导航已暂停（零导航、零关闭弹窗）。请先用 browser(action='dialog') 或 tabs 核实。",
                    error_category="cross_tab_guard",
                )

        pages = self._valid_pages()
        _check_pages(pages)

        win_title = await self._await_abortable_for_revision(
            self._get_x11_active_window_title(),
            revision=revision,
            abort_on_dialog=True,
        )
        if win_title and not re.search(
            r"(?:^|[-–—]\s*)(?:Google Chrome|Chromium)(?:\s*\([^)]*\))?$",
            win_title,
            flags=re.I,
        ):
            raise _StructuredBrowserError(
                "导航前原子复核发现当前前台不是浏览器窗口，已暂停受保护导航（零导航、零关闭弹窗）。",
                error_category="foreground_uncertain",
            )

        # Re-read live page list & probe NON-TARGET pages first (abortable on immediate takeover revocation
        # or any dialog), then re-verify `control_check(revision)` BEFORE directly awaiting `target_page`
        # focus probe (NO extra child task around final target_page probe -> zero scheduling gap before goto!).
        live_pages = self._valid_pages()
        _check_pages(live_pages)
        non_target_pages = [pg for pg in live_pages if pg is not target_page]
        focused_pages: list[Any] = []
        for pg in non_target_pages:
            if pg in self._pending_dialogs:
                raise _StructuredBrowserError(
                    "检测到待处理 JS 弹窗，受保护导航已暂停（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            _vis, focused = await self._await_abortable_for_revision(
                self._probe_page_state(pg),
                revision=revision,
                abort_on_dialog=True,
            )
            if focused:
                focused_pages.append(pg)

        self._assert_revision_not_revoked(revision)
        if control_check is not None:
            await control_check(revision)
        self._assert_revision_not_revoked(revision)
        _check_pages(self._valid_pages())

        if target_page in self._pending_dialogs:
            raise _StructuredBrowserError(
                "检测到待处理 JS 弹窗，受保护导航已暂停（零导航、零关闭弹窗）。",
                error_category="cross_tab_guard",
            )
        # Direct in-task await for the final target_page probe (NO extra create_task scheduling gap!).
        _t_vis, t_focused = await self._probe_page_state(target_page)
        if t_focused:
            focused_pages.append(target_page)

        # Final post-probe check: catch any revocation, new tab, dialog, or active-page change during async checks.
        final_pages = self._valid_pages()
        _check_pages(final_pages)

        if not focused_pages:
            raise _StructuredBrowserError(
                "导航前原子复核发现浏览器前台焦点不明，已暂停受保护导航（零导航、零关闭弹窗）。",
                error_category="foreground_uncertain",
            )
        if len(focused_pages) == 1:
            if focused_pages[0] is not target_page:
                raise _StructuredBrowserError(
                    "导航前原子复核发现前台已切换到另一标签页，已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            return

        # Multiple pages reported focused: require strict unique match to target_page, then re-confirm live state!
        matched = (
            await self._await_abortable_for_revision(
                self._match_page_by_window_title(focused_pages, win_title, require_unique=True),
                revision=revision,
                abort_on_dialog=True,
            )
            if win_title
            else None
        )
        if matched is None:
            raise _StructuredBrowserError(
                "导航前原子复核发现多标签页焦点歧义，已暂停受保护导航（零导航、零关闭弹窗）。",
                error_category="foreground_uncertain",
            )
        if matched is not target_page:
            raise _StructuredBrowserError(
                "导航前原子复核发现前台已切换到另一标签页，已暂停受保护导航（零导航、零关闭弹窗）。",
                error_category="cross_tab_guard",
            )
        # Re-check focus (non-target pages first, then control_check, then direct in-task target_page probe LAST)!
        post_title_pages = self._valid_pages()
        _check_pages(post_title_pages, prefix="读标题后复核")
        re_focused: list[Any] = []
        for pg in [pg for pg in post_title_pages if pg is not target_page]:
            if pg in self._pending_dialogs:
                raise _StructuredBrowserError(
                    "读标题后复核发现待处理 JS 弹窗，已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            _v2, f2 = await self._await_abortable_for_revision(
                self._probe_page_state(pg),
                revision=revision,
                abort_on_dialog=True,
            )
            if f2:
                re_focused.append(pg)
        self._assert_revision_not_revoked(revision)
        if control_check is not None:
            await control_check(revision)
        self._assert_revision_not_revoked(revision)
        _check_pages(self._valid_pages(), prefix="读标题后复核")
        if target_page in self._pending_dialogs:
            raise _StructuredBrowserError(
                "读标题后复核发现待处理 JS 弹窗，已暂停受保护导航（零导航、零关闭弹窗）。",
                error_category="cross_tab_guard",
            )
        _vt, ft = await self._probe_page_state(target_page)
        if ft:
            re_focused.append(target_page)
        # Synchronously verify ALL live pages for revocation, baseline identity, pending dialogs & active binding!
        after_recheck_pages = self._valid_pages()
        _check_pages(after_recheck_pages, prefix="读标题后复核")
        if len(re_focused) != 1 or re_focused[0] is not target_page:
            cat = "cross_tab_guard" if (len(re_focused) == 1 and re_focused[0] is not target_page) else "foreground_uncertain"
            raise _StructuredBrowserError(
                "读标题后复核发现前台焦点已变化或仍不唯一，已暂停受保护导航（零导航、零关闭弹窗）。",
                error_category=cat,
            )

    async def _detect_foreground_page(self, pages: list[Any], current: Any) -> Any:
        if len(pages) == 1:
            return pages[0]
        cur_visible = False
        if current is not None and current not in self._pending_dialogs:
            cur_visible, cur_focused = await self._probe_page_state(current)
            if cur_focused:
                return current

        other_visible: list[Any] = []
        for pg in reversed(pages):
            if pg is current or pg in self._pending_dialogs:
                continue
            visible, focused = await self._probe_page_state(pg)
            if focused:
                return pg
            if visible:
                other_visible.append(pg)

        # When no tab holds document focus (e.g. overlapping Chrome windows or non-browser X11 focus),
        # preserve current as long as it is still visible instead of letting a higher-index
        # background window tab hijack it.
        if current is not None and cur_visible:
            return current

        if len(other_visible) == 1:
            return other_visible[0]
        if len(other_visible) > 1:
            win_title = await self._get_x11_active_window_title()
            matched = await self._match_page_by_window_title(other_visible, win_title)
            return matched or other_visible[0]
        return current if current is not None else pages[-1]

    async def _get_active_page(self, *, observe_current: bool = False, sync_foreground: bool = True):
        await self._ensure_connected()
        pages = self._valid_pages()
        if not pages:
            if observe_current:
                raise RuntimeError("No open browser tab to observe.")
            return await self._create_fresh_page()

        current = self._active_page if self._active_page in pages else None
        if observe_current:
            # Read-only observation MUST NEVER mutate self._active_page or wake/create tabs.
            return await self._detect_foreground_page(pages, current)

        if current is None or (sync_foreground and self._needs_foreground_sync):
            # Sync with Chrome's real visible foreground tab after reconnect or human takeover/return
            # so Agent reads/acts on the tab the user is actually viewing instead of a stale tab.
            self._active_page = await self._detect_foreground_page(pages, current)
            self._needs_foreground_sync = False
            return self._active_page

        return current

    async def _collect_tabs_info(
        self, active_page: Any, pages: list[Any] | None = None,
    ) -> tuple[list[str], list[dict[str, Any]], int]:
        if pages is None:
            pages = self._valid_pages()
        tab_strings: list[str] = []
        tab_details: list[dict[str, Any]] = []
        active_idx = 0

        async def read_title(pg):
            if pg not in self._pending_dialogs:
                try:
                    return await asyncio.wait_for(pg.title(), timeout=2.0)
                except Exception:
                    pass
            return ""

        titles = await asyncio.gather(*(read_title(pg) for pg in pages))
        for idx, (pg, title) in enumerate(zip(pages, titles)):
            is_active = pg is active_page
            if is_active:
                active_idx = idx
            url = sanitize_sensitive_url(pg.url or "")
            safe_title = sanitize_urls_in_text(title) if title else ""
            mark = "*" if is_active else ""
            label = f"{idx}{mark}: {url}" + (f" — {safe_title}" if safe_title else "")
            tab_strings.append(label)
            detail = {"index": idx, "tabId": self._get_page_tab_id(pg), "active": is_active, "url": url, "title": safe_title}
            if pg in self._opened_from:
                detail["newFrom"] = self._opened_from[pg]
            tab_details.append(detail)
        return tab_strings, tab_details, active_idx

    @staticmethod
    def _is_frame_detached(frame: Any) -> bool:
        fn = getattr(frame, "is_detached", None)
        if not callable(fn):
            return False
        try:
            return bool(fn())
        except Exception:
            return True

    async def _get_frame_viewport_box(self, frame: Any, main_frame: Any) -> dict[str, float] | None:
        """Compute an iframe's top-level viewport offset & size, supporting multi-level nesting.

        Returns None if the frame or any ancestor iframe is detached, hidden, or <2px.
        """
        chain: list[Any] = []
        seen: set[Any] = set()
        cur = frame
        while cur is not None and cur is not main_frame and cur not in seen and len(chain) < 8:
            seen.add(cur)
            if self._is_frame_detached(cur):
                return None
            chain.append(cur)
            cur = getattr(cur, "parent_frame", None)
        if not chain:
            return None

        entries: list[tuple[dict[str, float], str]] = []

        for fr in chain:
            fe_fn = getattr(fr, "frame_element", None)
            if not callable(fe_fn):
                return None
            fe = None
            try:
                fe = await asyncio.wait_for(fe_fn(), timeout=CHILD_FRAME_EVAL_TIMEOUT_S)
                if fe is None:
                    return None
                eval_fn = getattr(fe, "evaluate", None)
                got_box = None
                eval_errored = False
                if callable(eval_fn):
                    try:
                        res = await asyncio.wait_for(eval_fn(FRAME_LOCAL_RECT_JS), timeout=CHILD_FRAME_EVAL_TIMEOUT_S)
                        if res is None:
                            return None
                        if isinstance(res, dict):
                            fx = _finite_number(res.get("x"))
                            fy = _finite_number(res.get("y"))
                            fw = _finite_number(res.get("width"))
                            fh = _finite_number(res.get("height"))
                            if None not in (fx, fy, fw, fh) and fw >= 2.0 and fh >= 2.0:
                                got_box = {"x": fx, "y": fy, "width": fw, "height": fh}
                                entries.append((got_box, "eval"))
                    except Exception:
                        eval_errored = True
                        got_box = None

                if got_box is None:
                    bb_fn = getattr(fe, "bounding_box", None)
                    if not callable(bb_fn):
                        return None
                    box = await asyncio.wait_for(bb_fn(), timeout=CHILD_FRAME_EVAL_TIMEOUT_S)
                    if not isinstance(box, dict):
                        return None
                    bx = _finite_number(box.get("x"))
                    by = _finite_number(box.get("y"))
                    bw = _finite_number(box.get("width"))
                    bh = _finite_number(box.get("height"))
                    if None in (bx, by, bw, bh) or bw < 2.0 or bh < 2.0:
                        return None
                    entries.append(
                        (
                            {"x": bx, "y": by, "width": bw, "height": bh},
                            "bb_after_eval_err" if eval_errored else "bb_only",
                        )
                    )
            except Exception:
                return None
            finally:
                if fe is not None:
                    disp_fn = getattr(fe, "dispose", None)
                    if callable(disp_fn):
                        try:
                            await disp_fn()
                        except Exception:
                            pass

        if len(entries) != len(chain):
            return None

        # If the leaf frame had Playwright's ElementHandle.evaluate and fell back to bounding_box()
        # after an error, Playwright's bounding_box() already returns top-level viewport coordinates.
        if entries[0][1] == "bb_after_eval_err" and len(chain) > 1:
            inner = entries[0][0]
            return {"x": inner["x"], "y": inner["y"], "width": inner["width"], "height": inner["height"]}

        total_x = sum(b["x"] for b, _ in entries)
        total_y = sum(b["y"] for b, _ in entries)
        return {
            "x": total_x,
            "y": total_y,
            "width": entries[0][0]["width"],
            "height": entries[0][0]["height"],
        }

    async def _iter_visible_child_frames(self, page: Any) -> list[tuple[Any, dict[str, float]]]:
        raw_frames = getattr(page, "frames", None)
        if not raw_frames:
            return []
        main_frame = getattr(page, "main_frame", None)
        visible: list[tuple[Any, dict[str, float]]] = []
        for frame in raw_frames:
            if len(visible) >= MAX_CHILD_FRAMES:
                break
            if frame is None or frame is main_frame or frame is page:
                continue
            if self._is_frame_detached(frame):
                continue
            try:
                fbox = await asyncio.wait_for(
                    self._get_frame_viewport_box(frame, main_frame),
                    timeout=CHILD_FRAME_EVAL_TIMEOUT_S,
                )
            except Exception:
                continue
            if fbox is None:
                continue
            visible.append((frame, fbox))
        return visible

    async def _collect_page_snapshot(
        self,
        page: Any,
        *,
        max_items: int = 220,
        scope: str = "full_page",
        root: Any = None,
    ) -> dict[str, Any]:
        """Collect interactive elements across main frame and visible child iframes with zero DOM mutation."""
        norm_scope = str(scope or "full_page").strip().lower()
        if norm_scope == "full":
            norm_scope = "full_page"
        if norm_scope not in SNAPSHOT_ALLOWED_SCOPES:
            raise ValueError(f"Invalid snapshot scope '{scope}'. Use 'full_page', 'viewport' or 'subtree'.")
        vp_only = norm_scope == "viewport"

        eval_arg: Any = {"maxItems": max_items, "viewportOnly": True} if vp_only else max_items
        main_target = getattr(page, "main_frame", None) or page
        target_frame = main_target
        if norm_scope == "subtree":
            if type(root) is int:
                target = {"ref": root}
            elif isinstance(root, str) and root.strip():
                target = _parse_target({"target": root})
            else:
                raise ValueError("snapshot scope='subtree' requires a root ref or selector.")
            elem, _, target_frame = await self._resolve_element_handle(page, target)
            try:
                child = await elem.content_frame()
                if child is not None:
                    target_frame = child
                    collected = await child.evaluate(SNAPSHOT_COLLECTOR_JS, max_items)
                else:
                    collected = await target_frame.evaluate(SNAPSHOT_COLLECTOR_JS, {"root": elem, "maxItems": max_items})
            finally:
                await self._safe_dispose_elem(elem)
        else:
            collected = await page.evaluate(SNAPSHOT_COLLECTOR_JS, eval_arg)
        if not isinstance(collected, dict):
            return {"epoch": 0, "viewport": {"width": self.width, "height": self.height}, "elements": [], "excerpt": ""}

        raw_main_elements = list(collected.get("elements") or [])
        viewport = collected.get("viewport") or {"width": self.width, "height": self.height}
        vp_w = float(_finite_number(viewport.get("width")) or self.width)
        vp_h = float(_finite_number(viewport.get("height")) or self.height)
        refs = self._frame_ref_maps.get(page)
        if refs is None or (target_frame is main_target and main_target in refs.documents
                            and refs.documents[main_target] != collected.get("documentId", "")):
            refs = self._frame_ref_maps[page] = _PageRefs(self._next_global_ref)
        for frame in list(refs.documents):
            if self._is_frame_detached(frame):
                refs.drop_frame(frame)
        refs.sync(target_frame, collected)
        frame_box = None
        if target_frame is not main_target:
            frame_box = await self._get_frame_viewport_box(target_frame, main_target)
            if not frame_box:
                raise ValueError("Subtree frame is detached or hidden.")
        combined_elements: list[dict[str, Any]] = []
        for item in raw_main_elements:
            if not isinstance(item, dict) or item.get("ref") is None:
                continue
            if vp_only and item.get("inViewport") is not True:
                continue
            try:
                local_rid = int(item["ref"])
            except Exception:
                continue
            if frame_box:
                rect = item["rect"]
                rect["x"] += round(frame_box["x"])
                rect["y"] += round(frame_box["y"])
                item["frameIndex"] = page.frames.index(target_frame)
            clean_item = {**item, "ref": refs.register(target_frame, local_rid)}
            if isinstance(clean_item.get("href"), str) and clean_item["href"]:
                clean_item["href"] = sanitize_sensitive_url(clean_item["href"])[:120]
            if isinstance(clean_item.get("name"), str) and clean_item["name"]:
                clean_item["name"] = sanitize_urls_in_text(clean_item["name"])
            if isinstance(clean_item.get("value"), str) and clean_item["value"]:
                clean_item["value"] = sanitize_urls_in_text(clean_item["value"])
            combined_elements.append(clean_item)

        main_excerpt = sanitize_urls_in_text(str(collected.get("excerpt") or "").strip())
        extra_excerpts: list[str] = []

        if norm_scope != "subtree" and len(combined_elements) < max_items:
            child_frames = await self._iter_visible_child_frames(page)
            for frame_idx, (frame, fbox) in enumerate(child_frames, start=1):
                if len(combined_elements) >= max_items:
                    break
                fx = fbox["x"]
                fy = fbox["y"]
                fw = fbox["width"]
                fh = fbox["height"]
                if vp_only and ((fx + fw) < 0 or fx > vp_w or (fy + fh) < 0 or fy > vp_h):
                    continue
                remaining = max_items - len(combined_elements)
                child_limit = min(max(remaining, 10), 120)
                child_arg: Any = {"maxItems": child_limit, "viewportOnly": True} if vp_only else child_limit
                try:
                    child_data = await asyncio.wait_for(
                        frame.evaluate(SNAPSHOT_COLLECTOR_JS, child_arg),
                        timeout=CHILD_FRAME_EVAL_TIMEOUT_S,
                    )
                except Exception:
                    continue
                if not isinstance(child_data, dict):
                    continue

                refs.sync(frame, child_data)
                frame_url_summary = _format_frame_url_summary(getattr(frame, "url", ""))

                for raw_el in child_data.get("elements") or []:
                    if len(combined_elements) >= max_items:
                        break
                    if not isinstance(raw_el, dict) or raw_el.get("ref") is None:
                        continue
                    try:
                        local_ref = int(raw_el["ref"])
                    except Exception:
                        continue
                    r = raw_el.get("rect") or {}
                    ex = float(_finite_number(r.get("x")) or 0.0)
                    ey = float(_finite_number(r.get("y")) or 0.0)
                    ew = float(_finite_number(r.get("w")) or 0.0)
                    eh = float(_finite_number(r.get("h")) or 0.0)
                    top_x = int(round(ex + fx))
                    top_y = int(round(ey + fy))
                    top_w = int(round(ew))
                    top_h = int(round(eh))

                    in_frame_clip = (
                        (ex + ew) >= 0 and ex <= fw and (ey + eh) >= 0 and ey <= fh
                    )
                    in_top_vp = (
                        in_frame_clip
                        and (top_x + top_w) >= 0
                        and top_x <= vp_w
                        and (top_y + top_h) >= 0
                        and top_y <= vp_h
                    )
                    if vp_only and not in_top_vp:
                        continue

                    translated = {
                        **raw_el,
                        "ref": refs.register(frame, local_ref),
                        "rect": {"x": top_x, "y": top_y, "w": top_w, "h": top_h},
                        "inViewport": in_top_vp,
                        "frameIndex": frame_idx,
                    }
                    if frame_url_summary:
                        translated["frameUrl"] = frame_url_summary
                    if isinstance(translated.get("href"), str) and translated["href"]:
                        translated["href"] = sanitize_sensitive_url(translated["href"])[:120]
                    if isinstance(translated.get("name"), str) and translated["name"]:
                        translated["name"] = sanitize_urls_in_text(translated["name"])
                    if isinstance(translated.get("value"), str) and translated["value"]:
                        translated["value"] = sanitize_urls_in_text(translated["value"])
                    combined_elements.append(translated)

                child_excerpt = sanitize_urls_in_text(str(child_data.get("excerpt") or "").strip())
                if child_excerpt:
                    extra_excerpts.append(child_excerpt[:600])

        full_excerpt = sanitize_urls_in_text(main_excerpt)
        if extra_excerpts and len(full_excerpt) < 3000:
            joined_extra = "\n".join(extra_excerpts)
            full_excerpt = (f"{full_excerpt}\n{joined_extra}" if full_excerpt else joined_extra)[:3000]

        active_modals = _sanitize_active_modals(collected.get("activeModals"))
        snapshot_result: dict[str, Any] = {
            **collected,
            "scope": norm_scope,
            "elements": combined_elements,
            "excerpt": full_excerpt,
        }
        if active_modals:
            snapshot_result["activeModals"] = active_modals
        else:
            snapshot_result.pop("activeModals", None)
        return snapshot_result

    async def _collect_compact_context(self, page: Any) -> dict[str, Any] | None:
        """Collect bounded visible excerpt + viewport-prioritized compact interactive refs (incl. iframes).

        Reuses SNAPSHOT_COLLECTOR_JS so window.__cdRefMap stays synchronized for immediate
        follow-up click/fill/type by ref. Never raises on timeout or transient navigation.
        """
        try:
            collected = await asyncio.wait_for(
                self._collect_page_snapshot(page, max_items=400),
                timeout=CONTEXT_COLLECT_TIMEOUT_S,
            )
        except Exception:
            return None
        if not isinstance(collected, dict):
            return None

        raw_elems = collected.get("elements")
        compact_elems: list[dict[str, Any]] = []
        if isinstance(raw_elems, list):
            candidates = (e for e in raw_elems if isinstance(e, dict) and e.get("ref") is not None)
            for item in sorted(candidates, key=_context_priority)[:CONTEXT_MAX_ELEMENTS]:
                entry: dict[str, Any] = {}
                for k in ("ref", "tag", "type", "name", "value", "href", "frameIndex"):
                    v = item.get(k)
                    if v is not None and v != "":
                        if k == "href" and isinstance(v, str):
                            entry[k] = sanitize_sensitive_url(v)[:120]
                        elif k in ("name", "value") and isinstance(v, str):
                            entry[k] = sanitize_urls_in_text(v)
                        else:
                            entry[k] = v
                compact_elems.append(entry)

        raw_excerpt = sanitize_urls_in_text(str(collected.get("excerpt") or "").strip())
        excerpt = raw_excerpt[:CONTEXT_MAX_EXCERPT_CHARS]
        compact_out: dict[str, Any] = {"excerpt": excerpt, "elements": compact_elems}
        active_modals = _sanitize_active_modals(collected.get("activeModals"))
        if active_modals:
            compact_out["activeModals"] = active_modals
        return compact_out

    async def _page_meta(self, page: Any, *, new_pages=()) -> dict[str, Any]:
        pages = self._valid_pages()
        tabs, details, active_idx = await self._collect_tabs_info(page, pages)
        page_key = self._build_page_key(page)
        tab_id = self._get_page_tab_id(page)
        meta = {
            "url": sanitize_sensitive_url(page.url or ""),
            "title": details[active_idx]["title"] if details else "",
            "tabs": tabs,
            "tabDetails": details,
            "activeIndex": active_idx,
        }
        if tab_id:
            meta["tabId"] = tab_id
        if page_key:
            meta["pageKey"] = page_key
        if len(details) > 1 or new_pages:
            # Retain the active page and most recent tabs even for long-lived sessions.
            recent = [i for i in range(len(details)) if i != active_idx][-7:]
            indexes = sorted([active_idx, *recent])
            meta["tabsSummary"] = [
                {
                    **details[i],
                    "title": details[i]["title"][:80],
                    "url": sanitize_sensitive_url(details[i]["url"])[:180],
                }
                for i in indexes
            ]
        if new_pages:
            meta["popups"] = [
                {k: info[k] for k in ("index", "url", "title", "newFrom")}
                for pg, info in zip(pages, details) if pg in new_pages and "newFrom" in info
            ]
        return meta

    async def _type_keys(self, page, elem, text, should_clear, control_check, revision):
        # Keyboard.type uses insertText for characters outside the US keyboard
        # layout, skipping keydown/keyup. Chromium CDP emits trusted events for
        # these too, so IME-style station pickers can update on every keyup.
        cdp = None
        if not text.isascii():
            if hasattr(self._context, "new_cdp_session"):
                cdp = await self._context.new_cdp_session(page)
            elif elem and should_clear:
                return await elem.fill(text, timeout=10_000)
            else:
                return await page.keyboard.type(text, delay=20)
        try:
            for char in text:
                if control_check is not None:
                    await control_check(revision)
                if char.isascii():
                    await page.keyboard.type(char, delay=20)
                else:
                    await cdp.send("Input.dispatchKeyEvent", {"type": "keyDown", "key": char, "text": char})
                    await asyncio.sleep(0.02)
                    await cdp.send("Input.dispatchKeyEvent", {"type": "keyUp", "key": char})
        finally:
            if cdp:
                await cdp.detach()

    async def _save_download(self, download) -> dict[str, str]:
        suggested = download.suggested_filename
        name = re.sub(r"[^\w.-]", "_", suggested.replace("\\", "/").split("/")[-1]).strip(".") or "download"
        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        if self.downloads_dir.is_symlink():
            raise ValueError("Cannot save to a symlinked downloads directory.")
        path = self.downloads_dir / f"{secrets.token_hex(8)}-{name[-56:]}"
        await download.save_as(str(path))
        return {
            "path": str(path),
            "suggestedFilename": suggested,
            "url": sanitize_sensitive_url(download.url),
        }

    @staticmethod
    def _role_locator_kwargs(args: dict[str, Any]) -> tuple[str, dict[str, Any], str]:
        role_name = str(args.get("role") or "").strip().lower()
        aria_name = args.get("name")
        exact = _parse_bool_flag(args.get("exact"), False)
        kwargs: dict[str, Any] = {}
        if aria_name is not None and str(aria_name).strip() != "":
            kwargs["name"] = str(aria_name)
            kwargs["exact"] = exact
        desc = f'role:{role_name}[name="{kwargs["name"]}"]' if "name" in kwargs else f"role:{role_name}"
        return role_name, kwargs, desc

    def _locator_spec(self, args):
        def pick(loc):
            return loc.nth(args["_nth"]) if "_nth" in args else loc.first

        if args.get("selector"):
            sel = str(args["selector"])
            return lambda fr: pick(fr.locator(sel)), f"selector:{sel}", "attached"
        if args.get("role"):
            role, kwargs, desc = self._role_locator_kwargs(args)
            return lambda fr: pick(fr.get_by_role(role, **kwargs)), desc, "visible"
        text = str(args["text"])
        exact = _parse_bool_flag(args.get("exact"), False)
        return lambda fr: pick(fr.get_by_text(text, exact=exact)), f"text:{text}", "visible"

    async def _wait_for_ref_state(
        self,
        page: Any,
        ref_id: int,
        state: str,
        timeout_s: float,
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
    ) -> None:
        deadline = time.monotonic() + timeout_s
        while True:
            if control_check is not None:
                await control_check(revision)
            refs = self._frame_ref_maps.get(page)
            mapped = refs.by_id.get(ref_id) if refs else None
            if mapped is None or self._is_frame_detached(mapped[0]):
                is_vis = False
            else:
                target_frame, local_ref_id, document_id = mapped
                try:
                    is_vis = bool(
                        await asyncio.wait_for(
                            target_frame.evaluate(REF_VISIBILITY_CHECK_JS, [local_ref_id, document_id]),
                            timeout=min(1.0, max(0.1, deadline - time.monotonic())),
                        )
                    )
                except Exception:
                    is_vis = False

            if (state == "visible" and is_vis) or (state == "hidden" and not is_vis):
                return
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(
                    f"Timeout {int(timeout_s * 1000)}ms exceeded waiting for ref {ref_id} to become {state}."
                )
            await asyncio.sleep(min(0.06, rem))

    async def _wait_for_locator_state(
        self,
        page: Any,
        *,
        make_locator: Callable[[Any], Any],
        desc: str,
        state: str,
        timeout_ms: int,
    ) -> tuple[Any, Any]:
        """Use one deadline, preferring the main document before visible child frames."""
        deadline = time.monotonic() + timeout_ms / 1000
        main = getattr(page, "main_frame", None) or page
        loc = make_locator(page)
        has_frames = len(getattr(page, "frames", None) or []) > 1
        if not has_frames or state == "hidden":
            await loc.wait_for(state=state, timeout=timeout_ms)
            if not has_frames:
                return loc, main
        else:
            try:
                await loc.wait_for(state=state, timeout=min(timeout_ms, 80))
                return loc, main
            except Exception as err:
                if "timeout" not in str(err).lower():
                    raise

        # Hidden means absent everywhere. For a positive match, revisit all
        # visible frames so late-loading controls can still satisfy the wait.
        remaining = deadline - time.monotonic()
        if remaining > 0:
            try:
                children = await asyncio.wait_for(self._iter_visible_child_frames(page), timeout=remaining)
            except asyncio.TimeoutError:
                children = []
            candidates = [(make_locator(frame), frame) for frame, _ in children]
            if state != "hidden":
                candidates.append((loc, main))
            while time.monotonic() < deadline:
                for candidate, frame in candidates:
                    if self._is_frame_detached(frame):
                        continue
                    remaining_ms = int((deadline - time.monotonic()) * 1000)
                    if remaining_ms <= 0:
                        break
                    budget = remaining_ms if state == "hidden" or not children else min(100, remaining_ms)
                    try:
                        await candidate.wait_for(state=state, timeout=budget)
                    except Exception as err:
                        if self._is_frame_detached(frame):
                            continue
                        if "timeout" not in str(err).lower():
                            raise
                        if state == "hidden":
                            raise
                        continue
                    if state != "hidden":
                        return candidate, frame
                else:
                    if state == "hidden":
                        return loc, main
                    continue
                break
        raise TimeoutError(f"Timeout {timeout_ms}ms exceeded waiting for {desc} to become {state}.")

    async def _wait_for_url(
        self,
        page: Any,
        target_url: str,
        timeout_s: float,
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
    ) -> None:
        needle = str(target_url or "").strip()
        if not needle:
            return
        deadline = time.monotonic() + timeout_s
        while True:
            if control_check is not None:
                await control_check(revision)
            cur = str(page.url or "")
            if needle in cur or cur.startswith(needle):
                return
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(
                    f"Timeout {int(timeout_s * 1000)}ms exceeded waiting for URL matching '{needle}' (current: '{cur}')."
                )
            await asyncio.sleep(min(0.06, rem))

    async def _resolve_element_handle(self, page: Any, args: dict[str, Any], *, deadline: float | None = None):
        """Resolve an ElementHandle via cross-frame __cdRefMap ref, CSS selector, or visible text."""
        default_ms = _timeout_ms(args, 3500)
        if deadline is not None:
            timeout_ms = _deadline_remaining_ms(deadline, cap_ms=default_ms)
            if timeout_ms <= 0:
                raise _StructuredBrowserError(
                    f"Locator.wait_for: Timeout {default_ms}ms exceeded before resolving target.",
                    timeout_ms=default_ms,
                    page_key=self._build_page_key(page),
                )
        else:
            timeout_ms = default_ms
        main_frame = getattr(page, "main_frame", None) or page

        if args.get("ref") is not None:
            ref_id = int(args["ref"])
            refs = self._frame_ref_maps.get(page)
            mapped = refs.by_id.get(ref_id) if refs else None
            missing = f"Element ref #{ref_id} not found on current page. Run snapshot again."
            if mapped is None:
                raise ValueError(missing)
            target_frame, local_ref_id, document_id = mapped
            if self._is_frame_detached(target_frame):
                raise ValueError(f"Element ref #{ref_id} belongs to a detached iframe. Run snapshot again.")

            eval_coro = target_frame.evaluate_handle(
                """([id, documentId]) => {
                  const registry = window.__cdRefMap;
                  const el = registry?.documentId === documentId && registry.byId.get(id);
                  return el?.isConnected && el.ownerDocument === document ? el : null;
                }""",
                [local_ref_id, document_id],
            )
            if deadline is not None:
                ref_rem_ms = _deadline_remaining_ms(deadline)
                if ref_rem_ms <= 0:
                    raise _StructuredBrowserError(
                        f"Timeout {default_ms}ms exceeded resolving ref #{ref_id}.",
                        timeout_ms=default_ms,
                        page_key=self._build_page_key(page),
                    )
                try:
                    handle = await asyncio.wait_for(eval_coro, timeout=ref_rem_ms / 1000.0)
                except Exception as err:
                    raw_sens = _is_sensitive_raw_error(err)
                    if _is_real_timeout_exception(err):
                        raise _StructuredBrowserError(
                            str(err),
                            timeout_ms=None if raw_sens else ref_rem_ms,
                            error_sensitive=raw_sens,
                            page_key=self._build_page_key(page),
                        ) from err
                    raise
            else:
                handle = await eval_coro
            elem = handle.as_element()
            if elem is None:
                await handle.dispose()
                raise ValueError(missing)
            return elem, f"ref:{ref_id}", target_frame

        if not any(args.get(k) for k in ("selector", "role", "text")):
            return None, "", main_frame
        make_locator, desc, state = self._locator_spec(args)
        stage_ms = timeout_ms
        try:
            loc, frame = await self._wait_for_locator_state(
                page, make_locator=make_locator, desc=desc, state=state, timeout_ms=timeout_ms,
            )
            if deadline is not None:
                eh_rem_ms = _deadline_remaining_ms(deadline, cap_ms=timeout_ms)
                if eh_rem_ms <= 0:
                    raise TimeoutError(f"Locator.element_handle: Timeout {stage_ms}ms exceeded for {desc}.")
                stage_ms = eh_rem_ms
                eh_timeout_s = eh_rem_ms / 1000.0
            else:
                eh_timeout_s = timeout_ms / 1000.0
            return await asyncio.wait_for(loc.element_handle(), timeout=eh_timeout_s), desc, frame
        except Exception as err:
            is_real_to = _is_real_timeout_exception(err)
            if not is_real_to and "timeout" not in str(err).lower():
                raise
            raw_sens = _is_sensitive_raw_error(err)
            raise _StructuredBrowserError(
                f"Locator.wait_for: Timeout {stage_ms}ms exceeded waiting for {desc}. "
                "Call browser(action='snapshot') first to inspect the current page and get real element ref numbers.",
                timeout_ms=(stage_ms if is_real_to and not raw_sens else None),
                error_sensitive=raw_sens,
                page_key=self._build_page_key(page),
            ) from err

    @staticmethod
    async def _describe_target(
        target: Any,
        locator: str,
        expression: str = TARGET_DESCRIPTION_JS,
        *,
        timeout_s: float = OVERLAY_PROBE_TIMEOUT_S,
    ) -> str:
        # Read the label before clicking (which may navigate), never the input value.
        safe_loc = sanitize_urls_in_text(locator)
        if timeout_s <= 0.01:
            return safe_loc
        try:
            label = await asyncio.wait_for(target.evaluate(expression), timeout=timeout_s)
            if isinstance(label, str) and label:
                return sanitize_urls_in_text(f"{safe_loc} {label}")
        except Exception:
            pass
        return safe_loc

    async def _compute_element_overlay(
        self,
        elem: Any,
        *,
        page: Any = None,
        frame: Any = None,
        deadline: float | None = None,
    ) -> dict[str, Any] | None:
        """Best-effort element center & box in X11 desktop coordinates (supports cross-origin iframes); never raises."""
        def _probe_budget() -> float:
            if deadline is None:
                return OVERLAY_PROBE_TIMEOUT_S
            return max(0.0, min(OVERLAY_PROBE_TIMEOUT_S, deadline - time.monotonic()))

        b = _probe_budget()
        if b <= 0.01:
            return None
        try:
            raw = await asyncio.wait_for(elem.evaluate(ELEMENT_OVERLAY_PROBE_JS), timeout=b)
        except Exception:
            raw = None
        if isinstance(raw, dict):
            return _map_viewport_rect_to_desktop(
                raw.get("rect"),
                raw.get("window"),
                desktop_width=self.width,
                desktop_height=self.height,
            )

        # Cross-origin iframe fallback: combine frame viewport offset + local rect with top-level window metrics.
        if page is None:
            return None
        try:
            rect: dict[str, Any] | None = None
            main_frame = getattr(page, "main_frame", None)
            if frame is not None and frame is not main_frame and frame is not page:
                b = _probe_budget()
                if b <= 0.01:
                    return None
                local_rect = await asyncio.wait_for(
                    elem.evaluate(ELEMENT_LOCAL_RECT_JS),
                    timeout=b,
                )
                b = _probe_budget()
                if b <= 0.01:
                    return None
                frame_box = await asyncio.wait_for(
                    self._get_frame_viewport_box(frame, main_frame),
                    timeout=b,
                )
                if isinstance(local_rect, dict) and isinstance(frame_box, dict):
                    lx = _finite_number(local_rect.get("x"))
                    ly = _finite_number(local_rect.get("y"))
                    lw = _finite_number(local_rect.get("width"))
                    lh = _finite_number(local_rect.get("height"))
                    if None not in (lx, ly, lw, lh):
                        rect = {
                            "x": lx + frame_box["x"],
                            "y": ly + frame_box["y"],
                            "width": lw,
                            "height": lh,
                        }
            if rect is None:
                bb_fn = getattr(elem, "bounding_box", None)
                if callable(bb_fn):
                    b = _probe_budget()
                    if b <= 0.01:
                        return None
                    bb = await asyncio.wait_for(bb_fn(), timeout=b)
                    if isinstance(bb, dict):
                        rect = bb
            if rect is None:
                return None
            b = _probe_budget()
            if b <= 0.01:
                return None
            metrics = await asyncio.wait_for(page.evaluate(WINDOW_METRICS_JS), timeout=b)
            return _map_viewport_rect_to_desktop(
                rect,
                metrics,
                desktop_width=self.width,
                desktop_height=self.height,
            )
        except Exception:
            return None

    async def _diagnose_pointer_interception(
        self,
        elem: Any,
        *,
        page: Any = None,
        frame: Any = None,
        dialog_pending: bool = False,
        deadline: float | None = None,
        budget_s: float = POINTER_DIAG_BUDGET_S,
    ) -> dict[str, Any]:
        """Read-only pointer interception diagnosis executed before ElementHandle disposal within the shared deadline."""
        fallback = {"category": "pointer_intercepted_unknown", "blockerTag": "", "blockerRole": ""}
        if elem is None or dialog_pending:
            return fallback
        if deadline is None:
            effective_deadline = time.monotonic() + max(0.05, float(budget_s))
        else:
            effective_deadline = min(deadline, time.monotonic() + max(0.05, float(budget_s)))

        def remaining_s() -> float:
            return max(0.0, effective_deadline - time.monotonic())

        try:
            rem = remaining_s()
            if rem <= 0.005:
                return fallback
            raw = await asyncio.wait_for(elem.evaluate(POINTER_INTERCEPT_DIAG_JS), timeout=rem)
        except Exception:
            return fallback

        if not isinstance(raw, dict):
            return fallback

        category = str(raw.get("category") or "")
        if category not in _POINTER_INTERCEPT_CATEGORIES:
            category = "pointer_intercepted_unknown"
        blocker_tag = str(raw.get("blockerTag") or "")
        blocker_role = str(raw.get("blockerRole") or "")
        modal_kind = _normalize_modal_kind(raw.get("modalKind"))
        modal_closeable = raw.get("modalCloseable") if isinstance(raw.get("modalCloseable"), bool) else None

        # When target is inside an iframe and locally unblocked, inspect top-level document at translated point.
        main_frame = getattr(page, "main_frame", None) if page is not None else None
        local_pt = raw.get("localPoint") if isinstance(raw.get("localPoint"), dict) else None
        if (
            raw.get("hitSelf") is True
            and page is not None
            and frame is not None
            and frame is not main_frame
            and frame is not page
            and local_pt is not None
        ):
            lx = _finite_number(local_pt.get("x"))
            ly = _finite_number(local_pt.get("y"))
            rem = remaining_s()
            if lx is not None and ly is not None and rem > 0.01:
                try:
                    frame_box = await asyncio.wait_for(
                        self._get_frame_viewport_box(frame, main_frame),
                        timeout=rem,
                    )
                    rem2 = remaining_s()
                    if isinstance(frame_box, dict) and rem2 > 0.01:
                        top_raw = await asyncio.wait_for(
                            page.evaluate(
                                POINTER_POINT_DIAG_JS,
                                {"x": lx + frame_box["x"], "y": ly + frame_box["y"]},
                            ),
                            timeout=rem2,
                        )
                        if isinstance(top_raw, dict):
                            top_cat = str(top_raw.get("category") or "")
                            if top_cat in _POINTER_INTERCEPT_CATEGORIES:
                                category = top_cat
                                blocker_tag = str(top_raw.get("blockerTag") or "")
                                blocker_role = str(top_raw.get("blockerRole") or "")
                                modal_kind = _normalize_modal_kind(top_raw.get("modalKind"))
                                modal_closeable = (
                                    top_raw.get("modalCloseable")
                                    if isinstance(top_raw.get("modalCloseable"), bool)
                                    else None
                                )
                except Exception:
                    pass

        diag_out: dict[str, Any] = {
            "category": category,
            "blockerTag": blocker_tag,
            "blockerRole": blocker_role,
        }
        if category == "pointer_intercepted_modal":
            diag_out["modalKind"] = modal_kind or "generic"
            if isinstance(modal_closeable, bool):
                diag_out["modalCloseable"] = modal_closeable
        return diag_out

    async def _probe_benign_input_overlay(
        self,
        elem: Any,
        *,
        page: Any = None,
        frame: Any = None,
        dialog_pending: bool = False,
        deadline: float | None = None,
        budget_s: float = 0.25,
    ) -> dict[str, Any] | None:
        """Read-only fast probe detecting benign non-modal placeholder overlays covering an editable input."""
        if elem is None or dialog_pending or not hasattr(elem, "evaluate"):
            return None
        if deadline is None:
            effective_deadline = time.monotonic() + max(0.05, float(budget_s))
        else:
            effective_deadline = min(deadline, time.monotonic() + max(0.05, float(budget_s)))

        def remaining_s() -> float:
            return max(0.0, effective_deadline - time.monotonic())

        try:
            rem = remaining_s()
            if rem <= 0.01:
                return None
            raw = await asyncio.wait_for(elem.evaluate(BENIGN_INPUT_OVERLAY_PROBE_JS), timeout=rem)
        except Exception:
            return None

        if not isinstance(raw, dict) or raw.get("benignOverlay") is not True:
            return None

        local_pt = raw.get("localPoint") if isinstance(raw.get("localPoint"), dict) else None
        lx = _finite_number(local_pt.get("x")) if local_pt else None
        ly = _finite_number(local_pt.get("y")) if local_pt else None
        click_pt: dict[str, float] | None = {"x": lx, "y": ly} if (lx is not None and ly is not None) else None

        main_frame = getattr(page, "main_frame", None) if page is not None else None
        if page is not None and frame is not None and frame is not main_frame and frame is not page:
            # Verify parent document has NO active modal or non-iframe blocker covering this child iframe point.
            if lx is None or ly is None:
                return None
            rem = remaining_s()
            if rem <= 0.01:
                return None
            try:
                frame_box = await asyncio.wait_for(
                    self._get_frame_viewport_box(frame, main_frame),
                    timeout=rem,
                )
                rem2 = remaining_s()
                if not isinstance(frame_box, dict) or rem2 <= 0.01:
                    return None
                top_pt = {"x": lx + frame_box["x"], "y": ly + frame_box["y"]}
                uncovered = await asyncio.wait_for(
                    page.evaluate(TOP_FRAME_IFRAME_UNCOVERED_JS, top_pt),
                    timeout=rem2,
                )
                if uncovered is not True:
                    return None
                click_pt = top_pt
            except Exception:
                return None

        return {
            "overlayTag": str(raw.get("overlayTag") or ""),
            "associatedLabel": bool(raw.get("associatedLabel")),
            "clickPoint": click_pt,
        }

    async def _focus_editable_with_benign_overlay(
        self,
        elem: Any,
        benign_info: dict[str, Any],
        *,
        page: Any,
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
        deadline: float | None = None,
    ) -> tuple[bool, str, bool] | None:
        """Focus an editable control covered by a verified benign placeholder overlay.

        Returns (dialog_triggered, focus_strategy, still_covered) on success, or None to fall back.
        """
        async def _check_focus_state() -> tuple[bool, bool]:
            rem_s = 0.25 if deadline is None else max(0.0, min(0.25, deadline - time.monotonic()))
            if rem_s <= 0.005:
                return False, True
            try:
                st = await asyncio.wait_for(elem.evaluate(EDITABLE_FOCUS_STATE_JS), timeout=rem_s)
                if isinstance(st, dict):
                    return bool(st.get("focused")), bool(st.get("stillCovered"))
            except Exception:
                pass
            return False, True

        # Step 1: Lightweight click on the benign overlay itself (triggers site placeholder-hide listeners).
        click_pt = benign_info.get("clickPoint") if isinstance(benign_info, dict) else None
        if isinstance(click_pt, dict) and hasattr(page, "mouse") and hasattr(page.mouse, "click"):
            if control_check is not None:
                rem_s = 1.0 if deadline is None else (deadline - time.monotonic())
                if rem_s <= 0:
                    return None
                await asyncio.wait_for(control_check(revision), timeout=rem_s)
            rem_click_s = 0.6 if deadline is None else max(0.0, min(0.6, deadline - time.monotonic()))
            if rem_click_s > 0.02:
                try:
                    dialog_triggered, _ = await asyncio.wait_for(
                        self._await_with_dialog_guard(
                            page, page.mouse.click(float(click_pt["x"]), float(click_pt["y"])),
                        ),
                        timeout=rem_click_s,
                    )
                    if dialog_triggered or page in self._pending_dialogs:
                        return True, "label_fallback", False
                    focused, still_covered = await _check_focus_state()
                    if focused:
                        return False, "label_fallback", still_covered
                except (HandoffInterrupted, _PendingDialogError):
                    raise
                except Exception:
                    pass

        # Step 2: Direct programmatic focus on the verified editable target.
        if hasattr(elem, "focus"):
            if control_check is not None:
                rem_s = 1.0 if deadline is None else (deadline - time.monotonic())
                if rem_s <= 0:
                    return None
                await asyncio.wait_for(control_check(revision), timeout=rem_s)
            rem_focus_s = 0.6 if deadline is None else max(0.0, min(0.6, deadline - time.monotonic()))
            if rem_focus_s > 0.02:
                try:
                    dialog_triggered, _ = await asyncio.wait_for(
                        self._await_with_dialog_guard(page, elem.focus()),
                        timeout=rem_focus_s,
                    )
                    if dialog_triggered or page in self._pending_dialogs:
                        return True, "direct_focus", False
                    focused, still_covered = await _check_focus_state()
                    if focused:
                        return False, "direct_focus", still_covered
                except (HandoffInterrupted, _PendingDialogError):
                    raise
                except Exception:
                    pass

        return None

    async def _probe_hover_reveal_target(
        self,
        elem: Any,
        *,
        page: Any = None,
        frame: Any = None,
        dialog_pending: bool = False,
        deadline: float | None = None,
        budget_s: float = 0.20,
    ) -> dict[str, Any] | None:
        """Read-only fast probe detecting non-modal hover-reveal targets inside row/list/card containers."""
        if (
            elem is None
            or dialog_pending
            or not hasattr(elem, "evaluate")
            or page is None
            or not hasattr(page, "mouse")
            or not hasattr(page.mouse, "move")
        ):
            return None
        if deadline is None:
            effective_deadline = time.monotonic() + max(0.05, float(budget_s))
        else:
            effective_deadline = min(deadline, time.monotonic() + max(0.05, float(budget_s)))

        def remaining_s() -> float:
            return max(0.0, effective_deadline - time.monotonic())

        try:
            rem = remaining_s()
            if rem <= 0.01:
                return None
            raw = await asyncio.wait_for(elem.evaluate(HOVER_REVEAL_PROBE_JS), timeout=rem)
        except Exception:
            return None

        if not isinstance(raw, dict) or raw.get("shouldHover") is not True:
            return None

        hover_pt = raw.get("hoverPoint") if isinstance(raw.get("hoverPoint"), dict) else None
        hx = _finite_number(hover_pt.get("x")) if hover_pt else None
        hy = _finite_number(hover_pt.get("y")) if hover_pt else None
        if hx is None or hy is None:
            return None

        main_frame = getattr(page, "main_frame", None)
        is_child_frame = bool(frame is not None and frame is not main_frame and frame is not page)
        frame_box: dict[str, float] | None = None
        top_hover_pt = {"x": hx, "y": hy}

        if is_child_frame:
            rem = remaining_s()
            if rem <= 0.01:
                return None
            try:
                frame_box = await asyncio.wait_for(
                    self._get_frame_viewport_box(frame, main_frame),
                    timeout=rem,
                )
                rem2 = remaining_s()
                if not isinstance(frame_box, dict) or rem2 <= 0.01:
                    return None
                top_hover_pt = {"x": hx + frame_box["x"], "y": hy + frame_box["y"]}
                uncovered = await asyncio.wait_for(
                    page.evaluate(TOP_FRAME_IFRAME_UNCOVERED_JS, top_hover_pt),
                    timeout=rem2,
                )
                if uncovered is not True:
                    return None
            except Exception:
                return None

        return {
            "hoverPoint": top_hover_pt,
            "isChildFrame": is_child_frame,
            "frameBox": frame_box,
            "hasHiddenStyle": bool(raw.get("hasHiddenStyle")),
            "containerTag": str(raw.get("containerTag") or ""),
        }

    async def _attempt_hover_reveal_click(
        self,
        elem: Any,
        hover_info: dict[str, Any],
        *,
        page: Any,
        frame: Any = None,
        button: str = "left",
        double: bool = False,
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
        deadline: float,
        click_timeout: int = 4000,
    ) -> tuple[bool, bool] | None:
        """Hover the verified non-modal ancestor container, confirm visibility + hit-test, then run standard click.

        NEVER uses force=True. Returns (dialog_triggered, True) when hover-reveal click succeeds,
        or None if target did not become cleanly visible/hittable (caller falls back to standard error path).
        """
        hover_pt = hover_info.get("hoverPoint") if isinstance(hover_info, dict) else None
        if not isinstance(hover_pt, dict):
            return None
        hx = _finite_number(hover_pt.get("x"))
        hy = _finite_number(hover_pt.get("y"))
        if hx is None or hy is None:
            return None

        rem_s = deadline - time.monotonic()
        if rem_s <= 0.08:
            return None

        if control_check is not None:
            ctrl_rem_ms = _deadline_remaining_ms(deadline, cap_ms=click_timeout)
            if ctrl_rem_ms <= 0:
                return None
            try:
                await asyncio.wait_for(control_check(revision), timeout=ctrl_rem_ms / 1000.0)
            except HandoffInterrupted:
                raise
            except Exception as ctrl_err:
                raw_sens = _is_sensitive_raw_error(ctrl_err)
                if _is_real_timeout_exception(ctrl_err):
                    raise _StructuredBrowserError(
                        str(ctrl_err),
                        timeout_ms=None if raw_sens else ctrl_rem_ms,
                        error_sensitive=raw_sens,
                        click_strategy="standard",
                        page_key=self._build_page_key(page),
                    ) from ctrl_err
                raise

        rem_move_s = max(0.0, min(0.35, deadline - time.monotonic() - 0.05))
        if rem_move_s <= 0.02:
            return None
        try:
            dialog_triggered, _ = await asyncio.wait_for(
                self._await_with_dialog_guard(page, page.mouse.move(hx, hy)),
                timeout=rem_move_s,
            )
            if dialog_triggered or page in self._pending_dialogs:
                pending_info = self._pending_dialog_payload(page) or {"pending": True}
                raise _PendingDialogError(
                    f"A JS {pending_info.get('type', 'alert')} dialog opened while hovering; "
                    "call browser(action='dialog', accept=true|false) to handle it first.",
                    pending_info,
                )
        except (HandoffInterrupted, _PendingDialogError):
            raise
        except Exception:
            return None

        # Poll read-only hit-test + effective opacity (up to 3 attempts, bounded <= ~300ms inside click_deadline).
        main_frame = getattr(page, "main_frame", None)
        is_child_frame = bool(hover_info.get("isChildFrame"))
        frame_box = hover_info.get("frameBox") if isinstance(hover_info.get("frameBox"), dict) else None
        rem_after_move = max(0.0, deadline - time.monotonic())
        poll_budget_s = min(0.30, max(0.05, rem_after_move * 0.42))
        poll_deadline = min(deadline - 0.06, time.monotonic() + poll_budget_s)
        verified_ready = False

        for attempt in range(3):
            poll_rem = poll_deadline - time.monotonic()
            if poll_rem <= 0.01:
                break
            wait_s = min(0.08 if attempt == 0 else 0.09, poll_rem * 0.6)
            if wait_s > 0.005:
                await asyncio.sleep(wait_s)
            if page in self._pending_dialogs:
                pending_info = self._pending_dialog_payload(page) or {"pending": True}
                raise _PendingDialogError(
                    f"A JS {pending_info.get('type', 'alert')} dialog is pending on this page; "
                    "call browser(action='dialog', accept=true|false) to handle it first.",
                    pending_info,
                )
            if control_check is not None:
                ctrl_rem = deadline - time.monotonic()
                if ctrl_rem <= 0:
                    return None
                await asyncio.wait_for(control_check(revision), timeout=ctrl_rem)
            verify_rem = max(0.0, min(0.12, deadline - time.monotonic() - 0.04))
            if verify_rem <= 0.01:
                break
            try:
                vraw = await asyncio.wait_for(elem.evaluate(HOVER_REVEAL_VERIFY_JS), timeout=verify_rem)
            except Exception:
                break
            if not isinstance(vraw, dict):
                continue
            if vraw.get("hasActiveModal") is True:
                return None
            if vraw.get("ready") is True:
                if is_child_frame:
                    lpt = vraw.get("localPoint") if isinstance(vraw.get("localPoint"), dict) else None
                    lx = _finite_number(lpt.get("x")) if lpt else None
                    ly = _finite_number(lpt.get("y")) if lpt else None
                    if lx is None or ly is None:
                        continue
                    try:
                        if frame_box is None:
                            fb_rem = max(0.0, min(0.08, deadline - time.monotonic() - 0.03))
                            if fb_rem <= 0.01:
                                break
                            frame_box = await asyncio.wait_for(
                                self._get_frame_viewport_box(frame, main_frame),
                                timeout=fb_rem,
                            )
                        top_rem = max(0.0, min(0.08, deadline - time.monotonic() - 0.03))
                        if not isinstance(frame_box, dict) or top_rem <= 0.01:
                            break
                        top_target_pt = {"x": lx + frame_box["x"], "y": ly + frame_box["y"]}
                        uncovered = await asyncio.wait_for(
                            page.evaluate(TOP_FRAME_IFRAME_UNCOVERED_JS, top_target_pt),
                            timeout=top_rem,
                        )
                        if uncovered is not True:
                            return None
                    except Exception:
                        return None
                verified_ready = True
                break

        if not verified_ready:
            return None

        if control_check is not None:
            ctrl_rem_ms = _deadline_remaining_ms(deadline, cap_ms=click_timeout)
            if ctrl_rem_ms <= 0:
                raise _StructuredBrowserError(
                    f"ElementHandle.click: Timeout {click_timeout}ms exceeded before hover-reveal click.",
                    timeout_ms=click_timeout,
                    click_strategy="standard",
                    page_key=self._build_page_key(page),
                )
            try:
                await asyncio.wait_for(control_check(revision), timeout=ctrl_rem_ms / 1000.0)
            except HandoffInterrupted:
                raise
            except Exception as ctrl_err:
                raw_sens = _is_sensitive_raw_error(ctrl_err)
                if _is_real_timeout_exception(ctrl_err):
                    raise _StructuredBrowserError(
                        str(ctrl_err),
                        timeout_ms=None if raw_sens else ctrl_rem_ms,
                        error_sensitive=raw_sens,
                        click_strategy="standard",
                        page_key=self._build_page_key(page),
                    ) from ctrl_err
                raise

        rem_for_click_ms = _deadline_remaining_ms(deadline, cap_ms=click_timeout)
        if rem_for_click_ms <= 0:
            raise _StructuredBrowserError(
                f"ElementHandle.click: Timeout {click_timeout}ms exceeded.",
                timeout_ms=click_timeout,
                click_strategy="standard",
                page_key=self._build_page_key(page),
            )
        if rem_for_click_ms >= 150:
            diag_reserve_ms = min(120, rem_for_click_ms - MIN_TRUSTED_TIMEOUT_MS, rem_for_click_ms // 4)
            click_phase_ms = max(MIN_TRUSTED_TIMEOUT_MS, rem_for_click_ms - diag_reserve_ms)
        else:
            click_phase_ms = rem_for_click_ms

        click_coro = (
            elem.dblclick(button=button, timeout=click_phase_ms)
            if double
            else elem.click(button=button, timeout=click_phase_ms)
        )
        try:
            dialog_triggered, _ = await self._await_with_dialog_guard(page, click_coro)
            return dialog_triggered, True
        except Exception as click_err:
            raw_sens = _is_sensitive_raw_error(click_err)
            is_real_to = _is_real_timeout_exception(click_err)
            if _is_pointer_intercepted_error(click_err):
                diag = await self._diagnose_pointer_interception(
                    elem,
                    page=page,
                    frame=frame,
                    dialog_pending=page in self._pending_dialogs,
                    deadline=deadline,
                )
                raise _StructuredBrowserError(
                    str(click_err),
                    error_category=diag["category"],
                    timeout_ms=(click_phase_ms if is_real_to and not raw_sens else None),
                    error_sensitive=raw_sens,
                    click_strategy="standard",
                    blocker_tag=diag.get("blockerTag", ""),
                    blocker_role=diag.get("blockerRole", ""),
                    modal_kind=diag.get("modalKind", ""),
                    modal_closeable=diag.get("modalCloseable"),
                    page_key=self._build_page_key(page),
                ) from click_err
            if is_real_to:
                raise _StructuredBrowserError(
                    str(click_err),
                    timeout_ms=None if raw_sens else click_phase_ms,
                    error_sensitive=raw_sens,
                    click_strategy="standard",
                    page_key=self._build_page_key(page),
                ) from click_err
            raise

    async def _compute_viewport_point_overlay(
        self,
        page: Any,
        x: float,
        y: float,
        *,
        deadline: float | None = None,
    ) -> dict[str, Any] | None:
        """Best-effort viewport point in X11 desktop coordinates; never raises."""
        if deadline is None:
            budget = OVERLAY_PROBE_TIMEOUT_S
        else:
            budget = max(0.0, min(OVERLAY_PROBE_TIMEOUT_S, deadline - time.monotonic()))
        if budget <= 0.01:
            return None
        try:
            metrics = await asyncio.wait_for(page.evaluate(WINDOW_METRICS_JS), timeout=budget)
        except Exception:
            return None
        return _map_viewport_point_to_desktop(
            x,
            y,
            metrics,
            desktop_width=self.width,
            desktop_height=self.height,
        )

    async def _capture_screenshot(self, page: Any, *, full_page: bool = False, custom_path: str | None = None) -> str:
        self.run_dir.mkdir(parents=True, exist_ok=True)
        out_path = (
            Path(custom_path)
            if custom_path
            else (self.run_dir / f"shot-browser-{int(time.time() * 1000)}-{secrets.token_hex(3)}.jpg")
        )
        out_path.parent.mkdir(parents=True, exist_ok=True)
        await page.screenshot(path=str(out_path), type="jpeg", quality=82, full_page=bool(full_page))
        return str(out_path)

    async def _evaluate_js(self, page: Any, script: str) -> Any:
        code = str(script or "").strip()
        if not code:
            return None
        expr_wrapper = (
            "() => {\n"
            f"  const __cdVal = ({code});\n"
            '  return typeof __cdVal === "function" ? __cdVal() : __cdVal;\n'
            "}"
        )
        try:
            return await page.evaluate(expr_wrapper)
        except Exception as first_err:
            # Retry as a statement block when caller passes `const x = ...; return x;`
            if "SyntaxError" in str(first_err) or "Unexpected" in str(first_err):
                return await page.evaluate(f"() => {{\n{code}\n}}")
            raise

    async def dispatch(
        self,
        args: dict[str, Any],
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
    ) -> dict[str, Any]:
        if not isinstance(args, dict):
            return {"exitCode": 1, "result": {"ok": False, "error": "args must be a JSON object."}}

        raw_action = str(args.get("action") or "").strip().lower()
        alias_map = {
            "goto": "open",
            "navigate": "open",
            "visit": "open",
            "eval": "evaluate",
            "list_tabs": "tabs",
            "get_tabs": "tabs",
            "list": "tabs",
        }
        action = alias_map.get(raw_action, raw_action)
        if not action:
            return {"exitCode": 1, "result": {"ok": False, "error": "Missing browser action."}}

        async with self._lock:
            try:
                if control_check is not None:
                    await control_check(revision)
                result = await self._run_action(action, args, control_check, revision)
                overlay = result.pop("_overlay", None) if isinstance(result, dict) else None
                resp: dict[str, Any] = {"exitCode": 0, "result": result}
                if overlay is not None:
                    resp["_overlay"] = overlay
                return resp
            except HandoffInterrupted as hi:
                return {
                    "exitCode": HandoffInterrupted.exit_code,
                    "handoff": True,
                    "result": {"ok": False, "handoff": True, "error": str(hi)},
                }
            except _PendingDialogError as pde:
                return {
                    "exitCode": 1,
                    "result": {
                        "ok": False,
                        "action": action,
                        "dialog": pde.dialog_info,
                        "error": str(pde)[:600],
                    },
                }
            except Exception as err:
                # Evaluate sensitive/secret gate on the FULL raw exception BEFORE any rewrite or truncation.
                # Enforce the 65536 limit in UTF-8 bytes so multi-byte characters cannot bypass truncation detection.
                raw_full, raw_unreadable = _collect_raw_error_text(err)
                raw_capped, raw_exceeded_cap = _truncate_utf8_bytes(raw_full, 65_536)
                error_sensitive = raw_unreadable or raw_exceeded_cap or _is_sensitive_raw_error(err)
                msg = str(err)
                error_category = ""
                timeout_ms: int | None = None
                click_strategy = ""
                modal_kind = ""
                modal_closeable: bool | None = None
                page_key = ""
                tab_id = ""
                if isinstance(err, _StructuredBrowserError):
                    error_category = err.error_category
                    error_sensitive = error_sensitive or err.error_sensitive
                    timeout_ms = None if error_sensitive else err.timeout_ms
                    click_strategy = err.click_strategy
                    modal_kind = "" if error_sensitive else err.modal_kind
                    modal_closeable = None if error_sensitive else err.modal_closeable
                    page_key = err.page_key
                is_pointer_intercept = (
                    error_category in _POINTER_INTERCEPT_CATEGORIES
                    or (action in ("click", "fill", "type") and _is_pointer_intercepted_error(err))
                )
                is_guard_pause = error_category in ("cross_tab_guard", "foreground_uncertain")
                is_real_wait_timeout = (
                    action == "wait"
                    and (
                        _is_real_timeout_exception(err)
                        or (isinstance(err, _StructuredBrowserError) and _is_real_timeout_exception(err.__cause__))
                    )
                )
                if is_real_wait_timeout:
                    msg = (msg[:350] + " 若元素未出现，请勿猜测选择器死等，请改用 snapshot 检查当前页面"
                           "或检查 tabsSummary 是否打开了新标签页。")
                if action in ("click", "fill", "type"):
                    if error_category in _POINTER_INTERCEPT_CATEGORIES:
                        msg = _format_pointer_intercepted_message(
                            error_category,
                            getattr(err, "blocker_tag", ""),
                            getattr(err, "blocker_role", ""),
                            modal_kind=modal_kind,
                            modal_closeable=modal_closeable,
                        )
                    elif _is_pointer_intercepted_error(err):
                        error_category = "pointer_intercepted_unknown"
                        msg = _format_pointer_intercepted_message(error_category)
                    if action == "click" and not click_strategy:
                        click_strategy = "standard"
                if is_pointer_intercept or is_guard_pause:
                    # Structured pointer interception / protected-navigation pause MUST NEVER trigger
                    # crash detection, page closure, or raw-DOM crash logging.
                    if not page_key and self._active_page is not None:
                        try:
                            if not self._active_page.is_closed():
                                page_key = self._build_page_key(self._active_page)
                                tab_id = self._get_page_tab_id(self._active_page)
                        except Exception:
                            page_key = ""
                else:
                    if not page_key and self._active_page is not None and not _is_page_crashed_error(err):
                        try:
                            if not self._active_page.is_closed():
                                page_key = self._build_page_key(self._active_page)
                                tab_id = self._get_page_tab_id(self._active_page)
                        except Exception:
                            page_key = ""
                    if _is_page_crashed_error(err):
                        bad_page = self._active_page
                        self._log_crash_event(f"dispatch:{action}", err)
                        if bad_page is not None:
                            await self._close_crashed_page(bad_page)
                        self._active_page = None
                        page_key = ""
                        tab_id = ""
                    elif "Target closed" in msg or "Connection closed" in msg or "Browser has been closed" in msg:
                        # If CDP transport broke mid-call, reset so next call reconnects cleanly.
                        await self._reset_connection()
                        page_key = ""
                        tab_id = ""
                if error_sensitive:
                    timeout_ms = None
                    modal_kind = ""
                    modal_closeable = None
                safe_err_msg = sanitize_urls_in_text(msg)[:600]
                res_payload: dict[str, Any] = {"ok": False, "action": action, "error": safe_err_msg}
                if error_category:
                    res_payload["errorCategory"] = error_category
                if timeout_ms is not None:
                    res_payload["timeoutMs"] = timeout_ms
                if error_sensitive:
                    res_payload["errorSensitive"] = True
                if click_strategy:
                    res_payload["clickStrategy"] = click_strategy
                if error_category == "pointer_intercepted_modal" and modal_kind:
                    res_payload["modalKind"] = modal_kind
                if error_category == "pointer_intercepted_modal" and isinstance(modal_closeable, bool):
                    res_payload["modalCloseable"] = modal_closeable
                if page_key:
                    res_payload["pageKey"] = page_key
                if tab_id:
                    res_payload["tabId"] = tab_id
                err_resp: dict[str, Any] = {
                    "exitCode": 1,
                    "result": res_payload,
                }
                # Private in-memory UDS-only field consumed and immediately deleted by server.mjs
                # so known runtime secrets in truncated/rewritten raw errors suppress timeoutMs cleanly.
                if raw_capped:
                    err_resp["_rawErrorForSecretGate"] = raw_capped
                if raw_exceeded_cap or raw_unreadable:
                    err_resp["_rawErrorTruncated"] = True
                return err_resp

    async def _run_action(
        self,
        action: str,
        args: dict[str, Any],
        control_check: ControlCheckFn | None,
        revision: int | None,
    ) -> dict[str, Any]:
        if action == "upload":
            _upload_paths(args)  # Reject unsafe input before touching the browser.
        if action in ("fill", "type") and "submit" in args:
            args = {**args, "submit": _parse_bool_flag(args["submit"], False)}
        if action in ("fill", "type") and args.get("value") is None and args.get("content") is None:
            # Historical text-only calls type into the focused field.
            args = dict(args)
            args["value"] = args.pop("text", None)
        if action in ("click", "fill", "type", "press", "hover", "scroll", "select", "upload", "wait"):
            args = _parse_target(args)
        # Strict boolean semantics matching Node server.mjs (`=== true`): non-bool strings like "true"/"false" are False.
        observe_current = (args.get("observe_current") is True)
        is_fg_probe = (args.get("foreground_probe") is True)
        if action in ("url", "title", "tabs") and (is_fg_probe or observe_current):
            return await self._probe_foreground_readonly(action=action)

        # P0-1: Atomic pre-navigation verification for protected open (expectedTabId / requireSafeNavigation).
        # Binds the exact target_page by expectedTabId (NEVER re-selects pages, NEVER wakes/creates pages,
        # NEVER dismisses pending dialogs) and re-verifies live focus & pending dialogs right before goto.
        require_safe_nav = (args.get("requireSafeNavigation") is True) or bool(str(args.get("expectedTabId") or "").strip())
        if action == "open" and not args.get("new_tab") and require_safe_nav:
            expected_tab_id = str(args.get("expectedTabId") or "").strip()
            if not expected_tab_id:
                raise _StructuredBrowserError(
                    "受保护的导航缺少 expectedTabId，已暂停覆盖（零导航、零关闭弹窗）。请先核实当前标签页。",
                    error_category="cross_tab_guard",
                )
            if not self.connected or self._context is None:
                raise _StructuredBrowserError(
                    "导航前原子复核发现浏览器未连接，已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="foreground_uncertain",
                )
            initial_open_pages = self._valid_pages()
            initial_page_ids: tuple[int, ...] | None = tuple(id(pg) for pg in initial_open_pages)
            bound_page = next(
                (pg for pg in initial_open_pages if self._get_page_tab_id(pg) == expected_tab_id),
                None,
            )
            if bound_page is None:
                raise _StructuredBrowserError(
                    "导航前原子复核未找到目标标签页，已暂停受保护导航（零导航、零关闭弹窗）。",
                    error_category="cross_tab_guard",
                )
            page = bound_page
        else:
            initial_page_ids = None
            page = await self._get_active_page(
                observe_current=observe_current and action not in ("switch_tab", "new_tab"),
                sync_foreground=action not in ("switch_tab", "new_tab"),
            )
        overlay_hint: dict[str, Any] | None = None
        auto_dismissed_dialog: dict[str, Any] | None = None

        is_protected_open_pre = (action == "open" and not args.get("new_tab") and require_safe_nav)
        if not is_protected_open_pre and action in ("open", "reload", "back", "forward", "close_tab") and page in self._pending_dialogs:
            auto_dismissed_dialog = await self._dismiss_stale_dialog_for_navigation(page)
        elif not is_protected_open_pre and action not in ("dialog", "tabs", "switch_tab", "new_tab", "url", "title", "cookies") and page in self._pending_dialogs:
            pending_info = self._pending_dialog_payload(page) or {"pending": True}
            raise _PendingDialogError(
                f"A JS {pending_info.get('type', 'alert')} dialog is pending on this page; "
                "call browser(action='dialog', accept=true|false) to handle it first.",
                pending_info,
            )

        track_pages = action in ("click", "press") or (action in ("type", "fill") and args.get("submit"))
        if track_pages:
            before_pages = self._valid_pages()

        if action == "open":
            url = _normalize_url(args.get("url") or args.get("target") or "")
            is_protected_open = not args.get("new_tab") and require_safe_nav
            if args.get("new_tab"):
                page = await self._create_fresh_page()
            wait_until = str(args.get("wait_until") or "domcontentloaded")
            timeout_ms = _normalize_trusted_timeout_ms(int(args.get("timeout_ms") or 30_000)) or 30_000
            if is_protected_open:
                exp_tid = str(args.get("expectedTabId") or "").strip()

                def _assert_protected_open_sync() -> None:
                    self._assert_revision_not_revoked(revision)
                    cur_pages = self._valid_pages()
                    if (
                        not self.connected
                        or self._context is None
                        or (initial_page_ids is not None and tuple(id(pg) for pg in cur_pages) != initial_page_ids)
                        or page not in cur_pages
                        or self._active_page is not page
                        or self._get_page_tab_id(page) != exp_tid
                        or any(pg in self._pending_dialogs for pg in cur_pages)
                    ):
                        raise _StructuredBrowserError(
                            "派发 goto 前同步复核发现标签页变化或出现待处理弹窗，已暂停受保护导航（零导航、零关闭弹窗）。",
                            error_category="cross_tab_guard",
                        )

                # Execute final live focus/page-set/dialog/revision verification INSIDE the task with a
                # strict `goto_dispatched` phase boundary:
                # - Pre-dispatch (`goto_dispatched[0] == False`): any dialog immediately cancels & drains
                #   the verification task cleanly and raises `cross_tab_guard` (never pauses or returns ok=True);
                # - Post-dispatch (`goto_dispatched[0] == True`): only genuinely dispatched `page.goto()` uses
                #   dialog guard, with ZERO await/create_task gap between final target probe and `page.goto()`.
                goto_dispatched = [False]

                async def _protected_goto_coro():
                    await self._verify_protected_open_target(
                        page,
                        exp_tid,
                        baseline_page_ids=initial_page_ids,
                        control_check=control_check,
                        revision=revision,
                    )
                    _assert_protected_open_sync()
                    goto_dispatched[0] = True
                    await page.goto(url, wait_until=wait_until, timeout=timeout_ms)
                    return page, False

                nav_coro = _protected_goto_coro()
                guard_is_dispatched = lambda: goto_dispatched[0]
            else:
                # Raise the target tab visibly before navigation starts so the viewer immediately
                # shows the page loading instead of leaving an older background tab on screen.
                try:
                    await page.bring_to_front()
                except Exception:
                    pass
                nav_coro = self._goto_with_crash_recovery(
                    page,
                    url,
                    wait_until=wait_until,
                    timeout_ms=timeout_ms,
                    action="open",
                    allow_crash_recovery=True,
                )
                guard_is_dispatched = None
            try:
                dialog_triggered, goto_res = await self._await_with_dialog_guard(
                    page,
                    nav_coro,
                    eager=is_protected_open,
                    is_dispatched=guard_is_dispatched,
                    revision=revision if is_protected_open else None,
                )
            except Exception as open_err:
                raw_sens = _is_sensitive_raw_error(open_err)
                if _is_real_timeout_exception(open_err):
                    raise _StructuredBrowserError(
                        str(open_err),
                        timeout_ms=None if raw_sens else timeout_ms,
                        error_sensitive=raw_sens,
                        page_key=self._build_page_key(page),
                    ) from open_err
                raise
            recovered = False
            if not dialog_triggered and isinstance(goto_res, tuple):
                page, recovered = goto_res
            if not is_protected_open:
                try:
                    await page.bring_to_front()
                except Exception:
                    pass
            out = {"ok": True, "action": "open", **(await self._page_meta(page))}
            if recovered:
                out["recoveredFromCrash"] = True

        elif action == "new_tab":
            page = await self._create_fresh_page()
            self._needs_foreground_sync = False
            recovered = False
            if args.get("url"):
                dialog_triggered, goto_res = await self._await_with_dialog_guard(
                    page,
                    self._goto_with_crash_recovery(
                        page,
                        _normalize_url(args["url"]),
                        wait_until="domcontentloaded",
                        timeout_ms=30_000,
                        action="new_tab",
                    ),
                )
                if not dialog_triggered and isinstance(goto_res, tuple):
                    page, recovered = goto_res
            try:
                await page.bring_to_front()
            except Exception:
                pass
            out = {"ok": True, "action": "new_tab", **(await self._page_meta(page))}
            if recovered:
                out["recoveredFromCrash"] = True

        elif action == "snapshot":
            max_items = int(args.get("max_elements") or 220)
            scope = str(args.get("scope") or "full_page").strip().lower()
            collected = await self._collect_page_snapshot(page, max_items=max_items, scope=scope, root=args.get("root"))
            meta = await self._page_meta(page)
            formatted = _format_snapshot_lines(collected, meta["url"], meta["title"])
            out = {
                "ok": True,
                "action": "snapshot",
                "scope": collected.get("scope", scope),
                **meta,
                "epoch": collected.get("epoch"),
                "count": len(collected.get("elements") or []),
                "elements": collected.get("elements") or [],
                "snapshot": formatted,
                "excerpt": collected.get("excerpt", ""),
                "width": self.width,
                "height": self.height,
                "viewport": collected.get("viewport"),
            }
            if collected.get("activeModals"):
                out["activeModals"] = collected["activeModals"]

        elif action == "read":
            max_chars = max(500, min(100_000, int(args.get("max_chars") or 24_000)))
            # Fetch beyond max_chars (up to +4096 chars + +2048 lookahead for boundary URL) so sanitize_urls_in_text
            # ALWAYS runs on complete URLs BEFORE slicing to max_chars; if an ultra-long URL remains unclosed
            # beyond lookahead, drop/replace that unclosed URL fragment with "[url_truncated]" (never pass half-userinfo as host!).
            raw_limit = min(max_chars + 4096, 150_000)
            raw_text = await page.evaluate(
                """(limit) => {
                  const s = ((document.body && document.body.innerText) || '').replace(/\\n{3,}/g, '\\n\\n').trim();
                  if (s.length <= limit) return s;
                  let end = limit;
                  while (end < s.length && end < limit + 2048 && !/\\s/.test(s[end])) end++;
                  if (end < s.length && !/\\s/.test(s[end])) {
                    let tokStart = end;
                    while (tokStart > 0 && !/\\s/.test(s[tokStart - 1])) tokStart--;
                    const tok = s.slice(tokStart, end);
                    if (/(?:https?|wss?|ftp):\\/\\//i.test(tok)) {
                      const urlIdx = tok.search(/(?:https?|wss?|ftp):\\/\\//i);
                      return s.slice(0, tokStart + urlIdx) + '[url_truncated]';
                    }
                  }
                  return s.slice(0, end);
                }""",
                raw_limit,
            )
            raw_str = str(raw_text or "")
            # Python-side defensive guard: if raw_str hit raw_limit with an unclosed trailing URL token, drop it before sanitizing!
            if len(raw_str) >= raw_limit and not raw_str[-1].isspace():
                tok_start = len(raw_str)
                while tok_start > 0 and not raw_str[tok_start - 1].isspace():
                    tok_start -= 1
                trailing_tok = raw_str[tok_start:]
                url_m = re.search(r"(?:https?|wss?|ftp)://", trailing_tok, re.I)
                if url_m is not None:
                    raw_str = raw_str[: tok_start + url_m.start()] + "[url_truncated]"
            clean_text = sanitize_urls_in_text(raw_str)[:max_chars]
            out = {"ok": True, "action": "read", **(await self._page_meta(page)), "text": clean_text}

        elif action == "click":
            self._last_download.pop(page, None)
            click_timeout = _timeout_ms(args, 4000)
            click_deadline = time.monotonic() + (click_timeout / 1000.0)
            button = str(args.get("button") or "left")
            double = bool(args.get("double"))
            dialog_triggered = False
            focus_strategy = ""
            click_strategy = "standard"
            if args.get("ref") is not None or args.get("selector") or args.get("role") or args.get("text"):
                elem, target_desc, elem_frame = await self._resolve_element_handle(
                    page, args, deadline=click_deadline,
                )
                try:
                    scroll_budget_ms = _deadline_remaining_ms(click_deadline, cap_ms=click_timeout)
                    if scroll_budget_ms <= 0:
                        raise _StructuredBrowserError(
                            f"ElementHandle.scroll_into_view_if_needed: Timeout {click_timeout}ms exceeded.",
                            timeout_ms=click_timeout,
                            click_strategy="standard",
                            page_key=self._build_page_key(page),
                        )
                    try:
                        await elem.scroll_into_view_if_needed(timeout=scroll_budget_ms)
                    except Exception as scroll_err:
                        raw_sens = _is_sensitive_raw_error(scroll_err)
                        if _is_real_timeout_exception(scroll_err):
                            raise _StructuredBrowserError(
                                str(scroll_err),
                                timeout_ms=None if raw_sens else scroll_budget_ms,
                                error_sensitive=raw_sens,
                                click_strategy="standard",
                                page_key=self._build_page_key(page),
                            ) from scroll_err
                        raise
                    rem_after_scroll_s = max(0.0, click_deadline - time.monotonic())
                    if rem_after_scroll_s > 0.08:
                        probe_cap = min(OVERLAY_PROBE_TIMEOUT_S, rem_after_scroll_s * 0.25)
                        target_desc = await self._describe_target(elem, target_desc, timeout_s=probe_cap)
                        rem_for_ov = max(0.0, click_deadline - time.monotonic())
                        if rem_for_ov > 0.08:
                            ov_deadline = time.monotonic() + min(OVERLAY_PROBE_TIMEOUT_S, rem_for_ov * 0.25)
                            overlay_hint = await self._compute_element_overlay(
                                elem, page=page, frame=elem_frame, deadline=ov_deadline,
                            )
                    if control_check is not None:
                        ctrl_rem_ms = _deadline_remaining_ms(click_deadline, cap_ms=click_timeout)
                        if ctrl_rem_ms <= 0:
                            raise _StructuredBrowserError(
                                f"ElementHandle.click: Timeout {click_timeout}ms exceeded before control check.",
                                timeout_ms=click_timeout,
                                click_strategy="standard",
                                page_key=self._build_page_key(page),
                            )
                        try:
                            await asyncio.wait_for(control_check(revision), timeout=ctrl_rem_ms / 1000.0)
                        except HandoffInterrupted:
                            raise
                        except Exception as ctrl_err:
                            raw_sens = _is_sensitive_raw_error(ctrl_err)
                            if _is_real_timeout_exception(ctrl_err):
                                raise _StructuredBrowserError(
                                    str(ctrl_err),
                                    timeout_ms=None if raw_sens else ctrl_rem_ms,
                                    error_sensitive=raw_sens,
                                    click_strategy="standard",
                                    page_key=self._build_page_key(page),
                                ) from ctrl_err
                            raise
                    benign_handled = False
                    if not double and button == "left":
                        benign_info = await self._probe_benign_input_overlay(
                            elem,
                            page=page,
                            frame=elem_frame,
                            dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                            deadline=click_deadline,
                        )
                        if benign_info is not None:
                            focus_res = await self._focus_editable_with_benign_overlay(
                                elem,
                                benign_info,
                                page=page,
                                control_check=control_check,
                                revision=revision,
                                deadline=click_deadline,
                            )
                            if focus_res is not None:
                                dialog_triggered, focus_strategy, _ = focus_res
                                benign_handled = True
                    hover_handled = False
                    if not benign_handled:
                        hover_info = await self._probe_hover_reveal_target(
                            elem,
                            page=page,
                            frame=elem_frame,
                            dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                            deadline=click_deadline,
                        )
                        if hover_info is not None:
                            hover_res = await self._attempt_hover_reveal_click(
                                elem,
                                hover_info,
                                page=page,
                                frame=elem_frame,
                                button=button,
                                double=double,
                                control_check=control_check,
                                revision=revision,
                                deadline=click_deadline,
                                click_timeout=click_timeout,
                            )
                            if hover_res is not None:
                                dialog_triggered, hover_handled = hover_res
                                if hover_handled:
                                    click_strategy = "hover_reveal"
                    if not benign_handled and not hover_handled:
                        rem_for_click_ms = _deadline_remaining_ms(click_deadline, cap_ms=click_timeout)
                        if rem_for_click_ms <= 0:
                            raise _StructuredBrowserError(
                                f"ElementHandle.click: Timeout {click_timeout}ms exceeded.",
                                timeout_ms=click_timeout,
                                click_strategy="standard",
                                page_key=self._build_page_key(page),
                            )
                        # Reserve a bounded slice INSIDE click_deadline for read-only interception diagnosis
                        # so total click+diagnosis never overruns the single monotonic deadline.
                        if rem_for_click_ms >= 150:
                            diag_reserve_ms = min(120, rem_for_click_ms - MIN_TRUSTED_TIMEOUT_MS, rem_for_click_ms // 4)
                            click_phase_ms = max(MIN_TRUSTED_TIMEOUT_MS, rem_for_click_ms - diag_reserve_ms)
                        else:
                            click_phase_ms = rem_for_click_ms
                        click_coro = (
                            elem.dblclick(button=button, timeout=click_phase_ms)
                            if double
                            else elem.click(button=button, timeout=click_phase_ms)
                        )
                        try:
                            dialog_triggered, _ = await self._await_with_dialog_guard(page, click_coro)
                        except Exception as click_err:
                            raw_sens = _is_sensitive_raw_error(click_err)
                            is_real_to = _is_real_timeout_exception(click_err)
                            if _is_pointer_intercepted_error(click_err):
                                diag = await self._diagnose_pointer_interception(
                                    elem,
                                    page=page,
                                    frame=elem_frame,
                                    dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                                    deadline=click_deadline,
                                )
                                raise _StructuredBrowserError(
                                    str(click_err),
                                    error_category=diag["category"],
                                    timeout_ms=(click_phase_ms if is_real_to and not raw_sens else None),
                                    error_sensitive=raw_sens,
                                    click_strategy="standard",
                                    blocker_tag=diag.get("blockerTag", ""),
                                    blocker_role=diag.get("blockerRole", ""),
                                    modal_kind=diag.get("modalKind", ""),
                                    modal_closeable=diag.get("modalCloseable"),
                                    page_key=self._build_page_key(page),
                                ) from click_err
                            if is_real_to:
                                raise _StructuredBrowserError(
                                    str(click_err),
                                    timeout_ms=None if raw_sens else click_phase_ms,
                                    error_sensitive=raw_sens,
                                    click_strategy="standard",
                                    page_key=self._build_page_key(page),
                                ) from click_err
                            raise
                finally:
                    await self._safe_dispose_elem(elem, dialog_pending=dialog_triggered or (page in self._pending_dialogs))
            elif args.get("x") is not None and args.get("y") is not None:
                x, y = float(args["x"]), float(args["y"])
                target_desc = f"coord:{int(x)},{int(y)}"
                rem_coord_s = click_deadline - time.monotonic()
                if rem_coord_s > 0.08:
                    desc_cap = min(OVERLAY_PROBE_TIMEOUT_S, rem_coord_s * 0.25)
                    target_desc = await self._describe_target(
                        page,
                        target_desc,
                        f"() => ({TARGET_DESCRIPTION_JS})(document.elementFromPoint({x},{y}))",
                        timeout_s=desc_cap,
                    )
                    rem_ov_s = click_deadline - time.monotonic()
                    if rem_ov_s > 0.08:
                        ov_dl = time.monotonic() + min(OVERLAY_PROBE_TIMEOUT_S, rem_ov_s * 0.25)
                        overlay_hint = await self._compute_viewport_point_overlay(page, x, y, deadline=ov_dl)
                if control_check is not None:
                    ctrl_rem_ms = _deadline_remaining_ms(click_deadline, cap_ms=click_timeout)
                    if ctrl_rem_ms <= 0:
                        raise _StructuredBrowserError(
                            f"Mouse.click: Timeout {click_timeout}ms exceeded before control check.",
                            timeout_ms=click_timeout,
                            click_strategy="standard",
                            page_key=self._build_page_key(page),
                        )
                    try:
                        await asyncio.wait_for(control_check(revision), timeout=ctrl_rem_ms / 1000.0)
                    except HandoffInterrupted:
                        raise
                    except Exception as ctrl_err:
                        raw_sens = _is_sensitive_raw_error(ctrl_err)
                        if _is_real_timeout_exception(ctrl_err):
                            raise _StructuredBrowserError(
                                str(ctrl_err),
                                timeout_ms=None if raw_sens else ctrl_rem_ms,
                                error_sensitive=raw_sens,
                                click_strategy="standard",
                                page_key=self._build_page_key(page),
                            ) from ctrl_err
                        raise
                rem_mouse_ms = _deadline_remaining_ms(click_deadline, cap_ms=click_timeout)
                if rem_mouse_ms <= 0:
                    raise _StructuredBrowserError(
                        f"Mouse.click: Timeout {click_timeout}ms exceeded before dispatch.",
                        timeout_ms=click_timeout,
                        click_strategy="standard",
                        page_key=self._build_page_key(page),
                    )
                mouse_coro = (
                    page.mouse.dblclick(x, y, button=button)
                    if double
                    else page.mouse.click(x, y, button=button)
                )
                try:
                    dialog_triggered, _ = await asyncio.wait_for(
                        self._await_with_dialog_guard(page, mouse_coro),
                        timeout=rem_mouse_ms / 1000.0,
                    )
                except Exception as mouse_err:
                    raw_sens = _is_sensitive_raw_error(mouse_err)
                    if _is_real_timeout_exception(mouse_err):
                        raise _StructuredBrowserError(
                            str(mouse_err),
                            timeout_ms=None if raw_sens else rem_mouse_ms,
                            error_sensitive=raw_sens,
                            click_strategy="standard",
                            page_key=self._build_page_key(page),
                        ) from mouse_err
                    raise
            else:
                raise ValueError("click requires ref, selector, role, text, or x/y coordinates.")

            out = {"ok": True, "action": "click", "target": target_desc, "clickStrategy": click_strategy}
            if focus_strategy:
                out["focusStrategy"] = focus_strategy

        elif action in ("fill", "type"):
            text_val = args.get("value")
            if text_val is None:
                text_val = args.get("content")
            if text_val is None:
                raise ValueError(f"{action} requires a 'value' string.")
            text_val = str(text_val)
            has_target = args.get("ref") is not None or any(args.get(k) for k in ("selector", "role", "text"))
            should_clear = _parse_bool_flag(args.get("clear"), has_target)
            action_timeout = _timeout_ms(args, 4000)
            action_deadline = time.monotonic() + (action_timeout / 1000.0)
            dialog_triggered = False
            focus_strategy = ""
            elem = None
            elem_frame = None
            try:
                if has_target:
                    elem, target_desc, elem_frame = await self._resolve_element_handle(
                        page, args, deadline=action_deadline,
                    )
                    if control_check is not None:
                        ctrl_rem = action_deadline - time.monotonic()
                        if ctrl_rem <= 0:
                            raise _StructuredBrowserError(
                                f"ElementHandle.{action}: Timeout {action_timeout}ms exceeded before control check.",
                                timeout_ms=action_timeout,
                                page_key=self._build_page_key(page),
                            )
                        await asyncio.wait_for(control_check(revision), timeout=ctrl_rem)
                    scroll_budget_ms = _deadline_remaining_ms(action_deadline, cap_ms=action_timeout)
                    if scroll_budget_ms <= 0:
                        raise _StructuredBrowserError(
                            f"ElementHandle.scroll_into_view_if_needed: Timeout {action_timeout}ms exceeded.",
                            timeout_ms=action_timeout,
                            page_key=self._build_page_key(page),
                        )
                    try:
                        await elem.scroll_into_view_if_needed(timeout=scroll_budget_ms)
                    except Exception as scroll_err:
                        raw_sens = _is_sensitive_raw_error(scroll_err)
                        if _is_real_timeout_exception(scroll_err):
                            raise _StructuredBrowserError(
                                str(scroll_err),
                                timeout_ms=None if raw_sens else scroll_budget_ms,
                                error_sensitive=raw_sens,
                                page_key=self._build_page_key(page),
                            ) from scroll_err
                        raise
                    rem_after_scroll_s = max(0.0, action_deadline - time.monotonic())
                    if rem_after_scroll_s > 0.08:
                        probe_cap = min(OVERLAY_PROBE_TIMEOUT_S, rem_after_scroll_s * 0.25)
                        target_desc = await self._describe_target(elem, target_desc, timeout_s=probe_cap)
                        rem_for_ov = max(0.0, action_deadline - time.monotonic())
                        if rem_for_ov > 0.08:
                            ov_deadline = time.monotonic() + min(OVERLAY_PROBE_TIMEOUT_S, rem_for_ov * 0.25)
                            overlay_hint = await self._compute_element_overlay(
                                elem, page=page, frame=elem_frame, deadline=ov_deadline,
                            )
                else:
                    target_desc = await self._describe_target(
                        page, "focused", f"() => ({TARGET_DESCRIPTION_JS})(document.activeElement)",
                    )
                if control_check is not None:
                    ctrl_rem = action_deadline - time.monotonic()
                    if has_target and ctrl_rem <= 0:
                        raise _StructuredBrowserError(
                            f"ElementHandle.{action}: Timeout {action_timeout}ms exceeded before control check.",
                            timeout_ms=action_timeout,
                            page_key=self._build_page_key(page),
                        )
                    await (
                        asyncio.wait_for(control_check(revision), timeout=ctrl_rem)
                        if has_target
                        else control_check(revision)
                    )
                if elem and action == "fill":
                    if hasattr(elem, "get_attribute") and await elem.get_attribute("readonly") is not None:
                        raise ValueError("Input is readonly. Click the calendar or use evaluate to remove readonly first.")
                    benign_handled = False
                    benign_still_covered = False
                    benign_info = await self._probe_benign_input_overlay(
                        elem,
                        page=page,
                        frame=elem_frame,
                        dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                        deadline=action_deadline,
                    )
                    if benign_info is not None:
                        focus_res = await self._focus_editable_with_benign_overlay(
                            elem,
                            benign_info,
                            page=page,
                            control_check=control_check,
                            revision=revision,
                            deadline=action_deadline,
                        )
                        if focus_res is not None:
                            dialog_triggered, focus_strategy, benign_still_covered = focus_res
                            benign_handled = True

                    if benign_handled:
                        if not dialog_triggered and page not in self._pending_dialogs:
                            fill_rem_ms = _deadline_remaining_ms(action_deadline, cap_ms=action_timeout)
                            if fill_rem_ms <= 0:
                                raise _StructuredBrowserError(
                                    f"ElementHandle.fill: Timeout {action_timeout}ms exceeded.",
                                    timeout_ms=action_timeout,
                                    page_key=self._build_page_key(page),
                                )
                            try:
                                if benign_still_covered:
                                    # Target is already verified focused with zero active modals; placeholder only hides on input.
                                    try:
                                        dialog_triggered, _ = await self._await_with_dialog_guard(
                                            page, elem.fill(text_val, timeout=fill_rem_ms, force=True),
                                        )
                                    except TypeError:
                                        if control_check is not None:
                                            await control_check(revision)
                                        await page.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
                                        await page.keyboard.press("Backspace")
                                        if hasattr(page.keyboard, "insert_text"):
                                            dialog_triggered, _ = await self._await_with_dialog_guard(
                                                page, page.keyboard.insert_text(text_val),
                                            )
                                        else:
                                            typing = self._type_keys(page, elem, text_val, True, control_check, revision)
                                            dialog_triggered, _ = await self._await_with_dialog_guard(page, typing)
                                else:
                                    dialog_triggered, _ = await self._await_with_dialog_guard(
                                        page, elem.fill(text_val, timeout=fill_rem_ms),
                                    )
                            except Exception as benign_fill_err:
                                raw_sens = _is_sensitive_raw_error(benign_fill_err)
                                is_real_to = _is_real_timeout_exception(benign_fill_err)
                                if _is_pointer_intercepted_error(benign_fill_err):
                                    diag = await self._diagnose_pointer_interception(
                                        elem,
                                        page=page,
                                        frame=elem_frame,
                                        dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                                        deadline=action_deadline,
                                    )
                                    raise _StructuredBrowserError(
                                        str(benign_fill_err),
                                        error_category=diag["category"],
                                        timeout_ms=(fill_rem_ms if is_real_to and not raw_sens else None),
                                        error_sensitive=raw_sens,
                                        blocker_tag=diag.get("blockerTag", ""),
                                        blocker_role=diag.get("blockerRole", ""),
                                        modal_kind=diag.get("modalKind", ""),
                                        modal_closeable=diag.get("modalCloseable"),
                                        page_key=self._build_page_key(page),
                                    ) from benign_fill_err
                                if is_real_to:
                                    raise _StructuredBrowserError(
                                        str(benign_fill_err),
                                        timeout_ms=None if raw_sens else fill_rem_ms,
                                        error_sensitive=raw_sens,
                                        page_key=self._build_page_key(page),
                                    ) from benign_fill_err
                                raise
                    else:
                        rem_for_fill_ms = _deadline_remaining_ms(action_deadline, cap_ms=action_timeout)
                        if rem_for_fill_ms <= 0:
                            raise _StructuredBrowserError(
                                f"ElementHandle.fill: Timeout {action_timeout}ms exceeded.",
                                timeout_ms=action_timeout,
                                page_key=self._build_page_key(page),
                            )
                        if rem_for_fill_ms >= 150:
                            diag_reserve_ms = min(120, rem_for_fill_ms - MIN_TRUSTED_TIMEOUT_MS, rem_for_fill_ms // 4)
                            fill_phase_ms = max(MIN_TRUSTED_TIMEOUT_MS, rem_for_fill_ms - diag_reserve_ms)
                        else:
                            fill_phase_ms = rem_for_fill_ms
                        try:
                            dialog_triggered, _ = await self._await_with_dialog_guard(
                                page, elem.fill(text_val, timeout=fill_phase_ms),
                            )
                        except Exception as fill_err:
                            raw_sens = _is_sensitive_raw_error(fill_err)
                            is_real_to = _is_real_timeout_exception(fill_err)
                            if _is_pointer_intercepted_error(fill_err):
                                diag = await self._diagnose_pointer_interception(
                                    elem,
                                    page=page,
                                    frame=elem_frame,
                                    dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                                    deadline=action_deadline,
                                )
                                raise _StructuredBrowserError(
                                    str(fill_err),
                                    error_category=diag["category"],
                                    timeout_ms=(fill_phase_ms if is_real_to and not raw_sens else None),
                                    error_sensitive=raw_sens,
                                    blocker_tag=diag.get("blockerTag", ""),
                                    blocker_role=diag.get("blockerRole", ""),
                                    modal_kind=diag.get("modalKind", ""),
                                    modal_closeable=diag.get("modalCloseable"),
                                    page_key=self._build_page_key(page),
                                ) from fill_err
                            if is_real_to:
                                raise _StructuredBrowserError(
                                    str(fill_err),
                                    timeout_ms=None if raw_sens else fill_phase_ms,
                                    error_sensitive=raw_sens,
                                    page_key=self._build_page_key(page),
                                ) from fill_err
                            raise
                else:
                    if elem:
                        benign_focused = False
                        benign_info = await self._probe_benign_input_overlay(
                            elem,
                            page=page,
                            frame=elem_frame,
                            dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                            deadline=action_deadline,
                        )
                        if benign_info is not None:
                            focus_res = await self._focus_editable_with_benign_overlay(
                                elem,
                                benign_info,
                                page=page,
                                control_check=control_check,
                                revision=revision,
                                deadline=action_deadline,
                            )
                            if focus_res is not None:
                                dialog_triggered, focus_strategy, _ = focus_res
                                benign_focused = True
                        if not benign_focused:
                            rem_for_focus_ms = _deadline_remaining_ms(action_deadline, cap_ms=action_timeout)
                            if rem_for_focus_ms <= 0:
                                raise _StructuredBrowserError(
                                    f"ElementHandle.click: Timeout {action_timeout}ms exceeded.",
                                    timeout_ms=action_timeout,
                                    page_key=self._build_page_key(page),
                                )
                            if rem_for_focus_ms >= 150:
                                diag_reserve_ms = min(120, rem_for_focus_ms - MIN_TRUSTED_TIMEOUT_MS, rem_for_focus_ms // 4)
                                focus_phase_ms = max(MIN_TRUSTED_TIMEOUT_MS, rem_for_focus_ms - diag_reserve_ms)
                            else:
                                focus_phase_ms = rem_for_focus_ms
                            try:
                                dialog_triggered, _ = await self._await_with_dialog_guard(
                                    page, elem.click(timeout=focus_phase_ms),
                                )
                            except Exception as focus_err:
                                raw_sens = _is_sensitive_raw_error(focus_err)
                                is_real_to = _is_real_timeout_exception(focus_err)
                                if _is_pointer_intercepted_error(focus_err):
                                    diag = await self._diagnose_pointer_interception(
                                        elem,
                                        page=page,
                                        frame=elem_frame,
                                        dialog_pending=dialog_triggered or (page in self._pending_dialogs),
                                        deadline=action_deadline,
                                    )
                                    raise _StructuredBrowserError(
                                        str(focus_err),
                                        error_category=diag["category"],
                                        timeout_ms=(focus_phase_ms if is_real_to and not raw_sens else None),
                                        error_sensitive=raw_sens,
                                        blocker_tag=diag.get("blockerTag", ""),
                                        blocker_role=diag.get("blockerRole", ""),
                                        modal_kind=diag.get("modalKind", ""),
                                        modal_closeable=diag.get("modalCloseable"),
                                        page_key=self._build_page_key(page),
                                    ) from focus_err
                                if is_real_to:
                                    raise _StructuredBrowserError(
                                        str(focus_err),
                                        timeout_ms=None if raw_sens else focus_phase_ms,
                                        error_sensitive=raw_sens,
                                        page_key=self._build_page_key(page),
                                    ) from focus_err
                                raise
                    if not dialog_triggered:
                        if control_check is not None:
                            await control_check(revision)
                        if should_clear:
                            await page.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
                            await page.keyboard.press("Backspace")
                        typing = self._type_keys(page, elem, text_val, should_clear, control_check, revision)
                        dialog_triggered, _ = await self._await_with_dialog_guard(page, typing)
            finally:
                if elem:
                    await self._safe_dispose_elem(elem, dialog_pending=dialog_triggered or page in self._pending_dialogs)

            if args.get("submit") and not dialog_triggered and page not in self._pending_dialogs:
                await asyncio.sleep(0.15)
                if control_check is not None:
                    await control_check(revision)
                if page not in self._pending_dialogs:
                    await self._await_with_dialog_guard(page, page.keyboard.press("Enter"))
            out = {"ok": True, "action": action, "target": target_desc, "length": len(text_val)}
            if focus_strategy:
                out["focusStrategy"] = focus_strategy

        elif action == "press":
            key = str(args.get("key") or args.get("keys") or "").strip()
            if not key:
                raise ValueError("press requires a key name (e.g. Enter, Escape).")
            if any(args.get(k) is not None for k in ("ref", "selector", "role", "text")):
                elem, target_desc, _ = await self._resolve_element_handle(page, args)
                if elem is None:
                    raise ValueError("press requires a nonempty target when a locator is supplied.")
                try:
                    async def press_target():
                        await elem.focus()
                        if control_check is not None:
                            await control_check(revision)
                        if not await elem.evaluate("(el) => el.isConnected && el.getRootNode().activeElement === el"):
                            raise ValueError(f"Cannot focus {target_desc} on current page.")
                        await page.keyboard.press(key)

                    await self._await_with_dialog_guard(page, press_target())
                finally:
                    await self._safe_dispose_elem(elem, dialog_pending=page in self._pending_dialogs)
            else:
                await self._await_with_dialog_guard(page, page.keyboard.press(key))
            out = {"ok": True, "action": "press", "key": key}

        elif action == "scroll":
            direction = str(args.get("direction") or "down").lower()
            amount = max(10, min(10_000, int(args.get("amount") or 600)))
            dx, dy = 0, 0
            if direction == "down":
                dy = amount
            elif direction == "up":
                dy = -amount
            elif direction == "right":
                dx = amount
            elif direction == "left":
                dx = -amount
            else:
                raise ValueError(f"Invalid scroll direction: {direction}")

            if args.get("ref") is not None or args.get("selector") or args.get("role") or args.get("text"):
                elem, _, elem_frame = await self._resolve_element_handle(page, args)
                try:
                    overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                    await elem.evaluate("(el, d) => el.scrollBy(d.dx, d.dy)", {"dx": dx, "dy": dy})
                finally:
                    await self._safe_dispose_elem(elem)
            else:
                await page.mouse.wheel(dx, dy)
            out = {"ok": True, "action": "scroll", "direction": direction, "amount": amount, **(await self._page_meta(page))}

        elif action == "hover":
            if args.get("ref") is not None or args.get("selector") or args.get("role") or args.get("text"):
                elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
                try:
                    await elem.scroll_into_view_if_needed(timeout=5000)
                    overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                    await elem.hover(timeout=10_000)
                finally:
                    await self._safe_dispose_elem(elem)
            elif args.get("x") is not None and args.get("y") is not None:
                x, y = float(args["x"]), float(args["y"])
                target_desc = f"coord:{int(x)},{int(y)}"
                overlay_hint = await self._compute_viewport_point_overlay(page, x, y)
                await page.mouse.move(x, y)
            else:
                raise ValueError("hover requires ref, selector, role, text, or x/y.")
            out = {"ok": True, "action": "hover", "target": target_desc, **(await self._page_meta(page))}

        elif action == "select":
            elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
            if elem is None:
                raise ValueError("select requires ref, selector, or role.")
            vals = args.get("values")
            if vals is None and args.get("value") is not None:
                vals = [str(args["value"])]
            if not vals:
                await self._safe_dispose_elem(elem)
                raise ValueError("select requires value or values.")
            try:
                overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                selected = await elem.select_option(vals, timeout=10_000)
            finally:
                await self._safe_dispose_elem(elem)
            out = {"ok": True, "action": "select", "target": target_desc, "selected": selected, **(await self._page_meta(page))}

        elif action == "upload":
            if args.get("ref") is None and not any(args.get(k) for k in ("selector", "role", "text")):
                args = {**args, "selector": 'input[type="file"]', "timeout_ms": 10_000}
            elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
            try:
                overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                direct = await elem.evaluate("el => el.tagName === 'INPUT' && el.type === 'file'")
                if control_check is not None:
                    await control_check(revision)
                if direct:
                    paths = _upload_paths(args)
                    await elem.set_input_files(paths)
                else:
                    async with page.expect_file_chooser(timeout=5000) as info:
                        await elem.click(timeout=4000)
                    chooser = await info.value
                    if control_check is not None:
                        await control_check(revision)
                    paths = _upload_paths(args)
                    await chooser.set_files(paths)
            finally:
                await self._safe_dispose_elem(elem)
            out = {"ok": True, "action": "upload", "target": target_desc, "count": len(paths), **(await self._page_meta(page))}

        elif action == "dialog":
            accept = _parse_bool_flag(args.get("accept"), True)
            if _parse_bool_flag(args.get("dismiss"), False):
                accept = False
            prompt_text = args.get("prompt_text")
            if prompt_text is None and args.get("text") is not None:
                prompt_text = args.get("text")

            dlg_page = page if page in self._pending_dialogs else None
            if dlg_page is None:
                for pg in self._valid_pages():
                    if pg in self._pending_dialogs:
                        dlg_page = pg
                        break
            if dlg_page is None and args.get("timeout_seconds"):
                wait_s = max(0.05, min(10.0, float(args["timeout_seconds"])))
                ev = self._dialog_events.setdefault(page, asyncio.Event())
                if page not in self._pending_dialogs:
                    ev.clear()
                    try:
                        await asyncio.wait_for(ev.wait(), timeout=wait_s)
                    except asyncio.TimeoutError:
                        pass
                if page in self._pending_dialogs:
                    dlg_page = page

            if dlg_page is None or dlg_page not in self._pending_dialogs:
                out = {
                    "ok": True,
                    "action": "dialog",
                    "handled": False,
                    "pending": False,
                    "message": "No pending JS dialog.",
                    **(await self._page_meta(page)),
                }
            else:
                entry = self._pending_dialogs.pop(dlg_page)
                ev = self._dialog_events.get(dlg_page)
                if ev is not None:
                    ev.clear()
                dlg = entry["dialog"]
                if accept:
                    if prompt_text is not None:
                        await asyncio.wait_for(dlg.accept(str(prompt_text)), timeout=5.0)
                    else:
                        await asyncio.wait_for(dlg.accept(), timeout=5.0)
                else:
                    await asyncio.wait_for(dlg.dismiss(), timeout=5.0)
                await self._settle_paused_dialog_tasks(dlg_page, timeout=0.5)
                await asyncio.sleep(0.05)
                self._active_page = dlg_page
                page = dlg_page
                out = {
                    "ok": True,
                    "action": "dialog",
                    "handled": True,
                    "accepted": accept,
                    "type": entry["type"],
                    "message": sanitize_urls_in_text(entry["message"]),
                    "defaultValue": sanitize_urls_in_text(entry["defaultValue"]),
                    **(await self._page_meta(page)),
                }
                if accept and prompt_text is not None:
                    out["promptText"] = str(prompt_text)

        elif action == "fetch":
            target_url = _validate_fetch_url(args.get("url") or args.get("target") or "")
            method = str(args.get("method") or "GET").strip().upper()
            if method not in FETCH_ALLOWED_METHODS:
                raise ValueError(f"Unsupported fetch method '{method}'. Allowed: {', '.join(sorted(FETCH_ALLOWED_METHODS))}.")
            raw_headers = args.get("headers")
            headers: dict[str, str] = {}
            if raw_headers is not None:
                if not isinstance(raw_headers, dict):
                    raise ValueError("fetch headers must be a JSON object.")
                for k, v in raw_headers.items():
                    ks = str(k or "").strip()
                    if ks:
                        headers[ks] = str(v if v is not None else "")
            raw_body = args.get("body")
            body_str: str | None = None
            if raw_body is not None and method not in ("GET", "HEAD"):
                if isinstance(raw_body, (dict, list)):
                    body_str = json.dumps(raw_body, ensure_ascii=False)
                    if not any(k.lower() == "content-type" for k in headers):
                        headers["Content-Type"] = "application/json"
                else:
                    body_str = str(raw_body)
            raw_timeout = args.get("timeout_ms")
            timeout_ms = 10_000 if (raw_timeout is None or raw_timeout == "") else max(500, min(30_000, int(raw_timeout)))

            fetched = await asyncio.wait_for(
                page.evaluate(
                    BROWSER_FETCH_JS,
                    {
                        "url": target_url,
                        "method": method,
                        "headers": headers,
                        "body": body_str,
                        "timeoutMs": timeout_ms,
                        "maxChars": FETCH_MAX_BODY_CHARS,
                    },
                ),
                timeout=(timeout_ms / 1000.0) + 2.0,
            )
            if not isinstance(fetched, dict):
                raise RuntimeError("Invalid response from in-page fetch().")
            http_ok = bool(fetched.get("ok"))
            status = int(fetched.get("status") or 0)
            status_text = str(fetched.get("statusText") or "")
            raw_fetch_body = str(fetched.get("body") or "")
            is_fetch_truncated = bool(fetched.get("truncated"))
            # Defensive Python guard: if a raw stub truncated at the 24,000-char boundary without running
            # BROWSER_FETCH_JS URL sanitization, drop any unclosed trailing URL token BEFORE sanitizing!
            if is_fetch_truncated and not fetched.get("urlsSanitized") and raw_fetch_body and not raw_fetch_body[-1].isspace():
                tok_start = len(raw_fetch_body)
                while tok_start > 0 and raw_fetch_body[tok_start - 1] not in " \t\r\n\"<>":
                    tok_start -= 1
                trailing_tok = raw_fetch_body[tok_start:]
                url_m = re.search(r"(?:https?|wss?|ftp)://", trailing_tok, re.I)
                if url_m is not None:
                    raw_fetch_body = raw_fetch_body[: tok_start + url_m.start()] + "[url_truncated]"
            clean_fetch_body = sanitize_urls_in_text(raw_fetch_body)[:FETCH_MAX_BODY_CHARS]
            out = {
                "ok": http_ok,
                "action": "fetch",
                "status": status,
                "statusText": status_text,
                "url": sanitize_sensitive_url(str(fetched.get("url") or target_url)),
                "contentType": str(fetched.get("contentType") or ""),
                "body": clean_fetch_body,
                "truncated": is_fetch_truncated,
                "bytes": int(fetched.get("bytes") or 0),
                **({"binary": True} if fetched.get("binary") else {}),
                **({} if http_ok else {"error": f"HTTP {status} {status_text}".strip()}),
            }

        elif action == "tabs":
            out = {"ok": True, "action": "tabs", **(await self._page_meta(page))}

        elif action == "focus_tab":
            try:
                await page.bring_to_front()
            except Exception:
                pass
            out = {"ok": True, "action": "focus_tab", **(await self._page_meta(page))}

        elif action == "switch_tab":
            pages = self._valid_pages()
            if not pages:
                raise ValueError("No browser tabs open.")
            target_idx = None
            if args.get("index") is not None:
                target_idx = int(args["index"])
                if target_idx < 0 or target_idx >= len(pages):
                    raise ValueError(f"Tab index {target_idx} out of range (0..{len(pages) - 1}).")
            else:
                query = str(args.get("text") or args.get("url") or args.get("title") or "").strip()
                if not query:
                    raise ValueError("switch_tab requires 'index' or 'text' substring.")
                best_score = 0
                for i, pg in enumerate(pages):
                    t_title = ""
                    try:
                        t_title = await asyncio.wait_for(pg.title(), timeout=1.5)
                    except Exception:
                        pass
                    score = _score_tab_match(query, pg.url or "", t_title)
                    if score > best_score:
                        best_score = score
                        target_idx = i
                if target_idx is None:
                    raise ValueError(f"No open tab matched '{query.lower()}'.")
            self._active_page = pages[target_idx]
            self._needs_foreground_sync = False
            page = self._active_page
            try:
                await page.bring_to_front()
            except Exception:
                pass
            out = {"ok": True, "action": "switch_tab", "index": target_idx, **(await self._page_meta(page))}

        elif action == "close_tab":
            pages = self._valid_pages()
            if not pages:
                raise ValueError("No browser tabs to close.")
            if args.get("index") is not None:
                idx = int(args["index"])
                if idx < 0 or idx >= len(pages):
                    raise ValueError(f"Tab index {idx} out of range (0..{len(pages) - 1}).")
                target = pages[idx]
            else:
                target = page
            if len(pages) == 1:
                await self._create_fresh_page()
            await target.close()
            remaining = self._valid_pages()
            if self._active_page not in remaining and remaining:
                self._active_page = remaining[-1]
            page = await self._get_active_page()
            out = {"ok": True, "action": "close_tab", **(await self._page_meta(page))}

        elif action == "evaluate":
            script = args.get("script")
            if observe_current and (script is None or str(script).strip() in ("", "null")):
                val = None
            else:
                if not script:
                    raise ValueError("evaluate requires 'script'.")
                dialog_triggered, eval_res = await self._await_with_dialog_guard(
                    page,
                    self._evaluate_js(page, str(script)),
                )
                val = None if dialog_triggered else _sanitize_value_urls(eval_res)
            out = {"ok": True, "action": "evaluate", "value": val, **(await self._page_meta(page))}

        elif action == "screenshot":
            shot_path = await self._capture_screenshot(
                page,
                full_page=bool(args.get("full_page")),
                custom_path=args.get("path"),
            )
            out = {"ok": True, "action": "screenshot", "screenshot": shot_path, **(await self._page_meta(page))}

        elif action == "pdf":
            self.downloads_dir.mkdir(parents=True, exist_ok=True)
            pdf_path = str(args.get("path") or (self.downloads_dir / f"page-{int(time.time())}.pdf"))
            Path(pdf_path).parent.mkdir(parents=True, exist_ok=True)
            await page.pdf(path=pdf_path)
            out = {"ok": True, "action": "pdf", "path": pdf_path, **(await self._page_meta(page))}

        elif action == "cookies":
            op = str(args.get("op") or "get").lower()
            if op == "get":
                urls = args.get("urls")
                cookies = await self._context.cookies(urls) if urls else await self._context.cookies()
                out = {"ok": True, "action": "cookies", "op": "get", "count": len(cookies), "cookies": cookies}
            elif op == "set":
                items = args.get("cookies") or []
                if not isinstance(items, list) or not items:
                    raise ValueError("cookies set requires a non-empty 'cookies' list.")
                await self._context.add_cookies(items)
                out = {"ok": True, "action": "cookies", "op": "set", "count": len(items)}
            elif op == "clear":
                await self._context.clear_cookies()
                out = {"ok": True, "action": "cookies", "op": "clear"}
            else:
                raise ValueError(f"Unsupported cookies op '{op}'.")

        elif action == "back":
            await page.go_back(wait_until="domcontentloaded", timeout=15_000)
            out = {"ok": True, "action": "back", **(await self._page_meta(page))}

        elif action == "forward":
            await page.go_forward(wait_until="domcontentloaded", timeout=15_000)
            out = {"ok": True, "action": "forward", **(await self._page_meta(page))}

        elif action == "reload":
            await page.reload(wait_until="domcontentloaded", timeout=20_000)
            out = {"ok": True, "action": "reload", **(await self._page_meta(page))}

        elif action == "wait":
            timeout_ms = _timeout_ms(args, 8000)
            state = str(args.get("state") or "visible").strip().lower()
            if state not in WAIT_ALLOWED_STATES:
                raise ValueError(f"Invalid wait state '{state}'. Use 'visible' or 'hidden'.")
            wait_url = str(args.get("url") or "").strip()
            condition = str(args.get("condition") or "").strip()
            deadline = time.monotonic() + timeout_ms / 1000.0
            stage_budget_ms: int | None = None

            def remaining_ms() -> int:
                return _deadline_remaining_ms(deadline, cap_ms=timeout_ms)

            try:
                if wait_url:
                    rem = remaining_ms()
                    if rem <= 0:
                        raise TimeoutError(f"Timeout {timeout_ms}ms exceeded waiting for URL.")
                    stage_budget_ms = rem
                    await self._wait_for_url(page, wait_url, rem / 1000.0, control_check, revision)
                if condition:
                    rem = remaining_ms()
                    if rem <= 0:
                        raise TimeoutError(f"Timeout {timeout_ms}ms exceeded waiting for condition.")
                    stage_budget_ms = rem
                    handle = await _interruptible(
                        page.wait_for_function(condition, timeout=rem), control_check, revision,
                    )
                    if handle is not None:
                        await handle.dispose()
                if args.get("ref") is not None:
                    rem = remaining_ms()
                    if rem <= 0:
                        raise TimeoutError(f"Timeout {timeout_ms}ms exceeded waiting for ref.")
                    stage_budget_ms = rem
                    await self._wait_for_ref_state(page, int(args["ref"]), state, rem / 1000.0, control_check, revision)
                elif args.get("selector") or args.get("role") or args.get("text"):
                    rem = remaining_ms()
                    if rem <= 0:
                        raise TimeoutError(f"Timeout {timeout_ms}ms exceeded waiting for element.")
                    stage_budget_ms = rem
                    make_locator, desc, _ = self._locator_spec(args)
                    await _interruptible(self._wait_for_locator_state(
                        page, make_locator=make_locator, desc=desc, state=state, timeout_ms=rem,
                    ), control_check, revision)
                elif not wait_url and not condition:
                    raw_sec = args.get("seconds")
                    sec = 1.0 if (raw_sec is None or raw_sec == "") else max(0.0, min(30.0, float(raw_sec)))
                    await _interruptible(asyncio.sleep(sec), control_check, revision)
            except HandoffInterrupted:
                raise
            except Exception as wait_err:
                raw_sens = _is_sensitive_raw_error(wait_err)
                if _is_real_timeout_exception(wait_err):
                    actual_ms = stage_budget_ms if stage_budget_ms is not None else timeout_ms
                    raise _StructuredBrowserError(
                        str(wait_err),
                        timeout_ms=None if raw_sens else actual_ms,
                        error_sensitive=raw_sens,
                        page_key=self._build_page_key(page),
                    ) from wait_err
                raise

            out = {"ok": True, "action": "wait", "state": state, **(await self._page_meta(page))}
            if wait_url:
                out["matchedUrl"] = sanitize_sensitive_url(wait_url)

        elif action in ("url", "title"):
            out = {"ok": True, "action": action, **(await self._page_meta(page))}

        else:
            raise ValueError(f"Unknown browser action '{action}'.")

        if action in ("click", "press", "type", "fill"):
            new_pages = []
            if track_pages:
                if page not in self._pending_dialogs:
                    await asyncio.sleep(0.15)
                after_pages = self._valid_pages()
                new_pages = [p for p in after_pages if p not in before_pages]
                for popup in new_pages:
                    self._opened_from[popup] = before_pages.index(page)
                if action == "click":
                    download = self._last_download.pop(page, None)
                    if download:
                        out["download"] = await self._save_download(download)
                if new_pages and (_parse_bool_flag(args.get("follow_popup"), False) or page not in after_pages):
                    if control_check is not None:
                        await control_check(revision)
                    page = self._active_page = new_pages[-1]
                    await page.bring_to_front()
                    if page not in self._pending_dialogs:
                        try:
                            await page.wait_for_load_state("domcontentloaded", timeout=2000)
                        except Exception:
                            pass  # Return available context even during slow navigations.
            out.update(await self._page_meta(page, new_pages=new_pages))

        if auto_dismissed_dialog is not None:
            out["autoDismissedDialog"] = auto_dismissed_dialog

        pending_dlg = self._pending_dialog_payload(page)
        if pending_dlg is not None:
            out["dialog"] = pending_dlg

        raw_include_context = args.get("include_context")
        explicit_true = False
        if raw_include_context is None:
            want_context = action in CONTEXT_ELIGIBLE_ACTIONS
        elif isinstance(raw_include_context, str):
            want_context = raw_include_context.strip().lower() not in ("0", "false", "no", "off")
            explicit_true = want_context
        else:
            want_context = bool(raw_include_context)
            explicit_true = want_context

        if (
            pending_dlg is None
            and want_context
            and (action in CONTEXT_ELIGIBLE_ACTIONS or (explicit_true and action in CONTEXT_EXPLICIT_EXTRA_ACTIONS))
        ):
            ctx = await self._collect_compact_context(page)
            if isinstance(ctx, dict):
                out["excerpt"] = ctx["excerpt"]
                out["elements"] = ctx["elements"]

        if args.get("screenshot") is True and action != "screenshot" and pending_dlg is None:
            out["screenshot"] = await self._capture_screenshot(page, full_page=bool(args.get("full_page")))

        if overlay_hint is not None:
            out["_overlay"] = overlay_hint
        return out
