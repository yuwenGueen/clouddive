#!/usr/bin/env node
// Streaming authenticated encryption (AES-256-GCM + PBKDF2-SHA256) for CloudDive state archives.
// Key is read ONLY from CLOUDDIVE_ARCHIVE_KEY env var (never argv).
// Format:
//   [0..8)      Magic "CLDVGCM1"
//   [8..24)     16-byte random salt
//   [24..36)    12-byte random IV
//   [36..N-16)  AES-256-GCM ciphertext
//   [N-16..N)   16-byte GCM auth tag

import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rename, stat, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

const MAGIC = Buffer.from("CLDVGCM1", "ascii");
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN;
const PBKDF2_ITERS = 200_000;

function deriveKey(passphrase, salt) {
  return pbkdf2Sync(Buffer.from(passphrase, "utf8"), salt, PBKDF2_ITERS, 32, "sha256");
}

export async function encryptFile(inPath, outPath, passphrase) {
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const header = Buffer.concat([MAGIC, salt, iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);

  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}`;
  const out = createWriteStream(tmpPath, { mode: 0o600 });
  try {
    await new Promise((resolve, reject) => {
      out.once("error", reject);
      out.write(header, (err) => (err ? reject(err) : resolve()));
    });
    await pipeline(createReadStream(inPath), cipher, out, { end: false });
    const tag = cipher.getAuthTag();
    await new Promise((resolve, reject) => {
      out.once("error", reject);
      out.end(tag, (err) => (err ? reject(err) : resolve()));
    });
    await rename(tmpPath, outPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function decryptFile(inPath, outPath, passphrase) {
  const info = await stat(inPath);
  if (info.size < HEADER_LEN + TAG_LEN) {
    throw new Error("Encrypted archive is truncated or invalid.");
  }
  const fh = await open(inPath, "r");
  const header = Buffer.alloc(HEADER_LEN);
  const tag = Buffer.alloc(TAG_LEN);
  try {
    const hRead = await fh.read(header, 0, HEADER_LEN, 0);
    if (hRead.bytesRead !== HEADER_LEN) throw new Error("Failed to read archive header.");
    const tRead = await fh.read(tag, 0, TAG_LEN, info.size - TAG_LEN);
    if (tRead.bytesRead !== TAG_LEN) throw new Error("Failed to read archive auth tag.");
  } finally {
    await fh.close();
  }

  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("Invalid archive magic header.");
  }
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = header.subarray(MAGIC.length + SALT_LEN, HEADER_LEN);
  const key = deriveKey(passphrase, salt);

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);

  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}`;
  const cipherEnd = info.size - TAG_LEN - 1;
  try {
    if (cipherEnd >= HEADER_LEN) {
      await pipeline(
        createReadStream(inPath, { start: HEADER_LEN, end: cipherEnd }),
        decipher,
        createWriteStream(tmpPath, { mode: 0o600 }),
      );
    } else {
      const finalChunk = decipher.final();
      const ws = createWriteStream(tmpPath, { mode: 0o600 });
      await new Promise((resolve, reject) => ws.end(finalChunk, (e) => (e ? reject(e) : resolve())));
    }
    await rename(tmpPath, outPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function main() {
  const [mode, inPath, outPath] = process.argv.slice(2);
  const passphrase = process.env.CLOUDDIVE_ARCHIVE_KEY || "";
  if (!passphrase || passphrase.length < 16) {
    console.error("CLOUDDIVE_ARCHIVE_KEY must be set (min 16 chars).");
    process.exit(2);
  }
  if (!inPath || !outPath || (mode !== "encrypt" && mode !== "decrypt")) {
    console.error("Usage: crypto-stream.mjs <encrypt|decrypt> <inPath> <outPath>");
    process.exit(2);
  }
  if (mode === "encrypt") {
    await encryptFile(inPath, outPath, passphrase);
  } else {
    await decryptFile(inPath, outPath, passphrase);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("crypto-stream error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
