#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CRYPTO_SCRIPT = fileURLToPath(new URL("../runtime/crypto-stream.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "clouddive-crypto-test-"));

function runCrypto(args, key) {
  return spawnSync(process.execPath, [CRYPTO_SCRIPT, ...args], {
    env: { ...process.env, CLOUDDIVE_ARCHIVE_KEY: key },
    encoding: "utf8",
  });
}

try {
  const key = "0123456789abcdef0123456789abcdef";
  const wrongKey = "fedcba9876543210fedcba9876543210";

  // 1. Roundtrip encrypt -> decrypt on binary + UTF-8 payload
  const plainPath = join(dir, "plain.bin");
  const encPath = join(dir, "archive.enc");
  const decPath = join(dir, "restored.bin");
  const payload = Buffer.concat([
    Buffer.from("CloudDive state test — 中文测试 🚀\n", "utf8"),
    Buffer.alloc(128 * 1024, 0x5a),
  ]);
  writeFileSync(plainPath, payload);

  const encRes = runCrypto(["encrypt", plainPath, encPath], key);
  assert.equal(encRes.status, 0, `encrypt failed: ${encRes.stderr}`);

  const encBytes = readFileSync(encPath);
  assert.equal(encBytes.subarray(0, 8).toString("ascii"), "CLDVGCM1", "unexpected magic header");
  assert.ok(!encBytes.includes(Buffer.from("CloudDive state test")), "plaintext leaked in ciphertext");

  const decRes = runCrypto(["decrypt", encPath, decPath], key);
  assert.equal(decRes.status, 0, `decrypt failed: ${decRes.stderr}`);
  assert.deepEqual(readFileSync(decPath), payload, "roundtrip payload mismatch");

  // 2. Empty file roundtrip
  const emptyIn = join(dir, "empty.bin");
  const emptyEnc = join(dir, "empty.enc");
  const emptyOut = join(dir, "empty.out");
  writeFileSync(emptyIn, Buffer.alloc(0));
  assert.equal(runCrypto(["encrypt", emptyIn, emptyEnc], key).status, 0);
  assert.equal(runCrypto(["decrypt", emptyEnc, emptyOut], key).status, 0);
  assert.equal(readFileSync(emptyOut).length, 0);

  // 3. Wrong key must fail authentication
  const wrongOut = join(dir, "wrong.out");
  const wrongRes = runCrypto(["decrypt", encPath, wrongOut], wrongKey);
  assert.notEqual(wrongRes.status, 0, "wrong key should fail decryption");

  // 4. Ciphertext tampering must fail GCM auth
  const tamperBodyPath = join(dir, "tamper-body.enc");
  const tamperedBody = Buffer.from(encBytes);
  tamperedBody[40] ^= 0xff;
  writeFileSync(tamperBodyPath, tamperedBody);
  assert.notEqual(runCrypto(["decrypt", tamperBodyPath, join(dir, "tb.out")], key).status, 0, "tampered ciphertext must fail");

  // 5. Header (AAD) tampering must fail GCM auth
  const tamperHdrPath = join(dir, "tamper-hdr.enc");
  const tamperedHdr = Buffer.from(encBytes);
  tamperedHdr[10] ^= 0x01; // flip bit inside salt (bound to AAD)
  writeFileSync(tamperHdrPath, tamperedHdr);
  assert.notEqual(runCrypto(["decrypt", tamperHdrPath, join(dir, "th.out")], key).status, 0, "tampered header must fail");

  // 6. Auth tag tampering must fail
  const tamperTagPath = join(dir, "tamper-tag.enc");
  const tamperedTag = Buffer.from(encBytes);
  tamperedTag[tamperedTag.length - 1] ^= 0x80;
  writeFileSync(tamperTagPath, tamperedTag);
  assert.notEqual(runCrypto(["decrypt", tamperTagPath, join(dir, "tt.out")], key).status, 0, "tampered tag must fail");

  // 7. Truncated file must fail
  const truncPath = join(dir, "trunc.enc");
  writeFileSync(truncPath, encBytes.subarray(0, 20));
  assert.notEqual(runCrypto(["decrypt", truncPath, join(dir, "tr.out")], key).status, 0, "truncated archive must fail");

  // 8. Short key rejected
  assert.equal(runCrypto(["encrypt", plainPath, join(dir, "short.enc")], "too-short").status, 2);

  console.log("PASS test_crypto_stream.mjs (8/8 checks)");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
