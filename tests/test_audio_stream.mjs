#!/usr/bin/env node
// Unit & integration tests for Wave 2 Feature 3: On-Demand Remote Audio Streaming:
//   1. runtime/audio-stream.mjs: buildPulseAudioArgs, createPcmFrameChunker, encodeAudioPacket,
//      on-demand producer start (0 processes before 1st viewer, 1 shared producer across multiple viewers),
//      JSON hello + binary PCM16 frames, backpressure frame dropping, idle teardown after last disconnect,
//      and clean shutdown()
//   2. runtime/viewer-audio.mjs: decodeAudioPacket, deinterleavePcm16, createAudioJitterScheduler
//   3. env-policy.mjs preserves PULSE_SERVER & PULSE_SINK while stripping secrets
//   4. server.mjs integration: WS /viewer/audio requires viewerAuthorized (401 unauth), /health+/status+/viewer/state
//      expose audioEnabled & audioAvailable (CLOUDDIVE_AUDIO=1 vs 0), CLIENT_VIEWER_MODULES whitelist serves
//      /viewer/viewer-audio.mjs and NEVER exposes server modules (/viewer/audio-stream.mjs, /viewer/server.mjs, etc.)
//   5. Structural audit of Dockerfile, boot.sh, desktop-session.sh, CI workflows, viewer.html & viewer-drawer.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AUDIO_CHANNELS,
  AUDIO_FORMAT,
  AUDIO_FRAGMENT_MS,
  AUDIO_FRAME_PCM16,
  AUDIO_HEADER_BYTES,
  AUDIO_SAMPLE_RATE,
  MAX_AUDIO_FRAGMENT_MS,
  MIN_AUDIO_FRAGMENT_MS,
  buildPulseAudioArgs,
  computePulseFragmentSize,
  createAudioStreamHub,
  createPcmFrameChunker,
  encodeAudioPacket,
  resolveAudioFragmentMs,
} from "../runtime/audio-stream.mjs";
import { buildSanitizedEnv, isSensitiveEnvKey } from "../runtime/env-policy.mjs";
import { decodeWsFrames } from "../runtime/stream.mjs";
import {
  createAudioJitterScheduler,
  decodeAudioPacket,
  deinterleavePcm16,
} from "../runtime/viewer-audio.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-audio-"));

try {
  // -------------------------------------------------------------------------
  // 1. Pure audio-stream.mjs & viewer-audio.mjs protocol/PCM/jitter math
  // -------------------------------------------------------------------------
  const ffArgs = buildPulseAudioArgs({ source: "clouddive_sink.monitor", sampleRate: 24000, channels: 2, env: {} });
  assert.ok(ffArgs.includes("pulse") && ffArgs.includes("clouddive_sink.monitor"));
  assert.ok(ffArgs.includes("pcm_s16le") && ffArgs.includes("s16le") && ffArgs.includes("24000"));
  // Verify -fragment_size (plus -sample_rate/-channels) sits strictly AFTER `-f pulse` and BEFORE `-i`
  const pulseFormatIdx = ffArgs.indexOf("pulse");
  const inputIdx = ffArgs.indexOf("-i");
  const fragFlagIdx = ffArgs.indexOf("-fragment_size");
  const sampleRateFlagIdx = ffArgs.indexOf("-sample_rate");
  const channelsFlagIdx = ffArgs.indexOf("-channels");
  assert.ok(pulseFormatIdx > 0 && ffArgs[pulseFormatIdx - 1] === "-f", `Expected -f pulse: ${ffArgs.join(" ")}`);
  assert.ok(
    fragFlagIdx > pulseFormatIdx && fragFlagIdx < inputIdx,
    `-fragment_size must be placed after -f pulse and before -i: ${ffArgs.join(" ")}`,
  );
  assert.ok(
    sampleRateFlagIdx > pulseFormatIdx && sampleRateFlagIdx < inputIdx,
    `-sample_rate must be placed after -f pulse and before -i: ${ffArgs.join(" ")}`,
  );
  assert.ok(
    channelsFlagIdx > pulseFormatIdx && channelsFlagIdx < inputIdx,
    `-channels must be placed after -f pulse and before -i: ${ffArgs.join(" ")}`,
  );
  assert.equal(AUDIO_FRAGMENT_MS, 40);
  assert.equal(ffArgs[fragFlagIdx + 1], "3840", "Default 40ms @ 24kHz/2ch/s16le must compute 3840 bytes");
  assert.equal(ffArgs[sampleRateFlagIdx + 1], "24000");
  assert.equal(ffArgs[channelsFlagIdx + 1], "2");
  const flushIdx = ffArgs.indexOf("-flush_packets");
  assert.ok(flushIdx > inputIdx && ffArgs[flushIdx + 1] === "1", "Output must flush packets immediately");

  // Custom fragmentMs, sampleRate/channels math, env override, and min/max clamping
  assert.equal(computePulseFragmentSize({ sampleRate: 24000, channels: 2, fragmentMs: 20, env: {} }), 1920);
  assert.equal(computePulseFragmentSize({ sampleRate: 48000, channels: 1, fragmentMs: 50, env: {} }), 4800);
  assert.equal(resolveAudioFragmentMs(2, {}), MIN_AUDIO_FRAGMENT_MS);
  assert.equal(resolveAudioFragmentMs(5000, {}), MAX_AUDIO_FRAGMENT_MS);
  assert.equal(computePulseFragmentSize({ sampleRate: 24000, channels: 2, fragmentMs: 2, env: {} }), 960);
  assert.equal(computePulseFragmentSize({ sampleRate: 24000, channels: 2, fragmentMs: 5000, env: {} }), 48000);
  assert.equal(resolveAudioFragmentMs(undefined, { CLOUDDIVE_AUDIO_FRAGMENT_MS: "25" }), 25);
  assert.equal(resolveAudioFragmentMs(undefined, { CLOUDDIVE_AUDIO_FRAGMENT_MS: "not-a-number" }), AUDIO_FRAGMENT_MS);
  assert.equal(resolveAudioFragmentMs(-10, { CLOUDDIVE_AUDIO_FRAGMENT_MS: "25" }), AUDIO_FRAGMENT_MS);
  const envArgs = buildPulseAudioArgs({
    source: "clouddive_sink.monitor",
    sampleRate: 24000,
    channels: 2,
    env: { CLOUDDIVE_AUDIO_FRAGMENT_MS: "25" },
  });
  assert.equal(envArgs[envArgs.indexOf("-fragment_size") + 1], "2400");

  // PCM chunker aligns arbitrary incoming pieces cleanly into exact frameBytes
  const chunks = [];
  const chunker = createPcmFrameChunker({ frameBytes: 16, onChunk: (c) => chunks.push(c) });
  chunker.push(Buffer.alloc(10, 1));
  assert.equal(chunks.length, 0);
  chunker.push(Buffer.alloc(12, 2)); // 22 bytes -> 1 chunk of 16, 6 remaining
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].length, 16);
  chunker.push(Buffer.alloc(10, 3)); // 16 bytes -> 2nd chunk
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1].length, 16);

  // Encode/decode binary audio packet + stereo PCM16 deinterleave
  const pcmSample = Buffer.alloc(8); // 2 stereo frames (L0, R0, L1, R1)
  pcmSample.writeInt16LE(32767, 0);
  pcmSample.writeInt16LE(-32768, 2);
  pcmSample.writeInt16LE(0, 4);
  pcmSample.writeInt16LE(16384, 6);
  const pktBuf = encodeAudioPacket(AUDIO_FRAME_PCM16, 7, 1700000000123, pcmSample);
  assert.equal(pktBuf.length, AUDIO_HEADER_BYTES + 8);
  const decoded = decodeAudioPacket(pktBuf);
  assert.equal(decoded.frameType, AUDIO_FRAME_PCM16);
  assert.equal(decoded.seq, 7);
  assert.equal(decoded.ts, 1700000000123);
  const [chL, chR] = deinterleavePcm16(decoded.pcmBytes, 2);
  assert.equal(chL.length, 2);
  assert.equal(chR.length, 2);
  assert.ok(Math.abs(chL[0] - 1) < 1e-4);
  assert.ok(Math.abs(chR[0] - -1) < 1e-4);
  assert.equal(chL[1], 0);
  assert.ok(Math.abs(chR[1] - 0.5) < 1e-3);

  // Jitter buffer scheduler: steady playout, underrun adaptation, high-lead catchup drop
  const sched = createAudioJitterScheduler({ targetBufferSec: 0.08, maxLeadSec: 0.25 });
  const s1 = sched.schedule(1.0, 0.02);
  assert.equal(s1.dropped, false);
  assert.ok(Math.abs(s1.startAt - 1.08) < 1e-6);
  const s2 = sched.schedule(1.01, 0.02);
  assert.ok(Math.abs(s2.startAt - 1.1) < 1e-6);
  // Simulate large queue buildup -> must drop instead of accumulating latency
  const sDrop = sched.schedule(0.8, 0.02);
  assert.equal(sDrop.dropped, true);
  // Simulate underrun -> adapts target upward
  const sUnder = sched.schedule(1.2, 0.02);
  assert.equal(sUnder.underrun, true);
  assert.ok(sUnder.target > 0.08);

  // env-policy.mjs MUST preserve PULSE_SERVER and PULSE_SINK while stripping secrets
  assert.equal(isSensitiveEnvKey("PULSE_SERVER"), false);
  assert.equal(isSensitiveEnvKey("PULSE_SINK"), false);
  const scrubbed = buildSanitizedEnv({
    PATH: "/usr/bin:/bin",
    PULSE_SERVER: "unix:/tmp/clouddive-run/pulse/native",
    PULSE_SINK: "clouddive_sink",
    CLOUDDIVE_API_TOKEN: "secret-api-token-0123456789",
    CNB_TOKEN: "secret-cnb",
    OPENAI_API_KEY: "secret-oai",
  });
  assert.equal(scrubbed.PULSE_SERVER, "unix:/tmp/clouddive-run/pulse/native");
  assert.equal(scrubbed.PULSE_SINK, "clouddive_sink");
  assert.equal(scrubbed.CLOUDDIVE_API_TOKEN, undefined);
  assert.equal(scrubbed.CNB_TOKEN, undefined);
  assert.equal(scrubbed.OPENAI_API_KEY, undefined);

  // -------------------------------------------------------------------------
  // 2. AudioStreamHub: 0-viewer 0-process, shared producer, backpressure drop, idle stop
  // -------------------------------------------------------------------------
  {
    let startCount = 0;
    let killCount = 0;
    let emitPcm = null;
    const hub = createAudioStreamHub({
      enabled: true,
      idleStopMs: 120,
      maxSocketBacklog: 4096,
      customProducerFactory: {
        startAudio: ({ onPcm }) => {
          startCount += 1;
          emitPcm = onPcm;
          return {
            kill() {
              killCount += 1;
            },
          };
        },
      },
    });
    assert.equal(startCount, 0, "Audio producer must NOT start before first client connects");
    assert.equal(hub.stats().running, false);

    const wsSrv = createServer();
    wsSrv.on("upgrade", (req, sock, head) => void hub.handleUpgrade(req, sock, head));
    await new Promise((r) => wsSrv.listen(0, "127.0.0.1", r));
    const wsPort = wsSrv.address().port;

    const connectAudio = async (tag) => {
      const msgs = [];
      const bins = [];
      const sock = createConnection({ host: "127.0.0.1", port: wsPort });
      let buf = Buffer.alloc(0);
      let up = false;
      await new Promise((resolve, reject) => {
        sock.on("error", reject);
        sock.on("connect", () => {
          const key = Buffer.from(`audio-test-${tag}`).toString("base64");
          sock.write(
            `GET /viewer/audio HTTP/1.1\r\nHost: 127.0.0.1:${wsPort}\r\n` +
              `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        sock.on("data", (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (!up) {
            const idx = buf.indexOf("\r\n\r\n");
            if (idx < 0) return;
            const hdr = buf.subarray(0, idx).toString("ascii");
            assert.ok(hdr.includes("101 Switching Protocols"), hdr);
            buf = buf.subarray(idx + 4);
            up = true;
            resolve();
          }
          const { frames, remaining } = decodeWsFrames(buf);
          buf = remaining;
          for (const f of frames) {
            if (f.opcode === 0x01) msgs.push(JSON.parse(f.payload.toString("utf8")));
            if (f.opcode === 0x02) bins.push(f.payload);
          }
        });
      });
      return { sock, msgs, bins };
    };

    try {
      const c1 = await connectAudio("c1");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(startCount, 1, "First client must start shared audio producer");
      assert.equal(hub.stats().running, true);
      assert.equal(hub.stats().clients, 1);
      const h1 = c1.msgs.find((m) => m.type === "hello");
      assert.equal(h1?.format, AUDIO_FORMAT);
      assert.equal(h1?.sampleRate, AUDIO_SAMPLE_RATE);
      assert.equal(h1?.channels, AUDIO_CHANNELS);
      assert.equal(h1?.frameType, AUDIO_FRAME_PCM16);

      // Second client shares the SAME single producer (startCount stays 1!)
      const c2 = await connectAudio("c2");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(startCount, 1, "Second client must share existing audio producer");
      assert.equal(hub.stats().clients, 2);

      // Push 1920 bytes (= 20ms stereo @ 24kHz) -> both clients receive decoded PCM packet
      const frame20ms = Buffer.alloc(1920, 0x2a);
      emitPcm(frame20ms);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(c1.bins.length, 1);
      assert.equal(c2.bins.length, 1);
      assert.equal(c1.bins[0][0], AUDIO_FRAME_PCM16);
      assert.equal(c1.bins[0].length, AUDIO_HEADER_BYTES + 1920);

      // Disconnect c1 -> producer stays running for c2
      c1.sock.destroy();
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(killCount, 0, "Producer must stay alive while c2 is still connected");
      assert.equal(hub.stats().running, true);

      // Disconnect last client c2 -> producer stops cleanly after idleStopMs (120ms)
      c2.sock.destroy();
      await new Promise((r) => setTimeout(r, 240));
      assert.equal(killCount, 1, "Producer must stop after last client disconnects");
      assert.equal(hub.stats().running, false);
    } finally {
      hub.shutdown();
      wsSrv.close();
    }
  }

  // 2b. Verify backpressure frame dropping when client socket writableLength exceeds cap
  {
    let emitPcm = null;
    const hubBp = createAudioStreamHub({
      enabled: true,
      maxSocketBacklog: 4096,
      customProducerFactory: {
        startAudio: ({ onPcm }) => {
          emitPcm = onPcm;
          return { kill() {} };
        },
      },
    });
    const fakeSock = {
      destroyed: false,
      writableLength: 999999,
      writes: [],
      setNoDelay() {},
      write(data) {
        this.writes.push(data);
      },
      on() {},
      destroy() {
        this.destroyed = true;
      },
    };
    await hubBp.handleUpgrade(
      { url: "/viewer/audio", headers: { "sec-websocket-key": Buffer.from("bp-key-123456789").toString("base64") } },
      fakeSock,
      Buffer.alloc(0),
    );
    const writesAfterHello = fakeSock.writes.length;
    emitPcm(Buffer.alloc(1920, 0x11));
    assert.equal(fakeSock.writes.length, writesAfterHello, "Backpressured client must drop audio frame");
    assert.equal(hubBp.stats().droppedFrames, 1);
    hubBp.shutdown();
  }

  // -------------------------------------------------------------------------
  // 3. server.mjs integration: WS /viewer/audio auth, metadata, whitelist security
  // -------------------------------------------------------------------------
  const stateDir = join(tmpRoot, "state");
  const runDir = join(tmpRoot, "run");
  const workDir = join(tmpRoot, "work");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const apiToken = "audio-test-api-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_SESSION_SCRIPT: join(tmpRoot, "no-session.sh"),
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_AUDIO: "0",
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${apiToken}` };

  const wsUpgradeStatus = (path, headers = {}) =>
    new Promise((resolveStatus, reject) => {
      const s = createConnection({ host: "127.0.0.1", port });
      let buf = "";
      s.on("error", reject);
      s.on("connect", () => {
        const key = Buffer.from("upgrade-probe-key").toString("base64");
        const extra = Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join("");
        s.write(
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
            `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
        );
      });
      s.on("data", (d) => {
        buf += d.toString("ascii");
        const nl = buf.indexOf("\r\n");
        if (nl >= 0) {
          const code = Number(buf.slice(0, nl).split(" ")[1]);
          s.destroy();
          resolveStatus(code);
        }
      });
    });

  try {
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`${base}/health`)).status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    // (a) Unauthenticated WS /viewer/audio MUST be rejected with 401
    assert.equal(await wsUpgradeStatus("/viewer/audio"), 401);

    // (b) Authenticated WS /viewer/audio when CLOUDDIVE_AUDIO=0 returns 503 cleanly
    assert.equal(await wsUpgradeStatus("/viewer/audio", { Authorization: `Bearer ${apiToken}` }), 503);

    // (c) /health, /status, /viewer/state expose audioEnabled: false & audioAvailable: false
    const [h, s, vs] = await Promise.all([
      fetch(`${base}/health`).then((r) => r.json()),
      fetch(`${base}/status`, { headers: auth }).then((r) => r.json()),
      fetch(`${base}/viewer/state`, { headers: auth }).then((r) => r.json()),
    ]);
    for (const [name, obj] of [["/health", h], ["/status", s], ["/viewer/state", vs]]) {
      assert.equal(obj.audioEnabled, false, `${name} audioEnabled`);
      assert.equal(obj.audioAvailable, false, `${name} audioAvailable`);
    }

    // (d) CLIENT_VIEWER_MODULES whitelist serves /viewer/viewer-audio.mjs and NEVER exposes server modules
    const okMod = await fetch(`${base}/viewer/viewer-audio.mjs`);
    assert.equal(okMod.status, 200);
    assert.ok((await okMod.text()).includes("createDesktopAudioPlayer"));

    for (const forbidden of [
      "/viewer/audio-stream.mjs",
      "/viewer/server.mjs",
      "/viewer/desktop-env.mjs",
      "/viewer/env-policy.mjs",
      "/viewer/viewer-tools.mjs",
      "/viewer/stream.mjs",
    ]) {
      const r1 = await fetch(`${base}${forbidden}`);
      assert.notEqual(r1.status, 200, `Unauth must NOT expose ${forbidden}`);
      const r2 = await fetch(`${base}${forbidden}`, { headers: auth });
      assert.notEqual(r2.status, 200, `Server module must NEVER be exposed under /viewer/: ${forbidden}`);
    }
  } finally {
    child.kill("SIGKILL");
  }

  // -------------------------------------------------------------------------
  // 4. Structural audit across Dockerfile, CI, boot.sh, desktop-session.sh & Viewer
  // -------------------------------------------------------------------------
  const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  assert.ok(dockerfile.includes("pulseaudio"), "Dockerfile must install pulseaudio");
  assert.ok(dockerfile.includes("viewer-audio.mjs") && dockerfile.includes("audio-stream.mjs"));
  assert.ok(dockerfile.includes("ffmpeg -hide_banner -formats | grep pulse"));

  const bootSh = readFileSync(join(ROOT, "runtime", "boot.sh"), "utf8");
  assert.ok(bootSh.includes("viewer-audio.mjs"));

  const sessSh = readFileSync(join(ROOT, "runtime", "desktop-session.sh"), "utf8");
  assert.ok(sessSh.includes("ensure_pulseaudio") && sessSh.includes("clouddive_sink") && sessSh.includes("module-null-sink"));
  assert.ok(sessSh.includes("PULSE_SERVER") && sessSh.includes("PULSE_SINK"));

  for (const ciFile of [join(ROOT, ".cnb.yml"), join(ROOT, ".github", "workflows", "build-image.yml")]) {
    const src = readFileSync(ciFile, "utf8");
    assert.ok(src.includes("viewer-audio.mjs") && src.includes("audio-stream.mjs") && src.includes("pulseaudio"), ciFile);
  }

  const viewerHtml = readFileSync(join(ROOT, "runtime", "viewer.html"), "utf8");
  assert.ok(viewerHtml.includes("./viewer-audio.mjs"));
  assert.ok(viewerHtml.includes('id="audioBtn"') && viewerHtml.includes('id="drawerAudioToggle"'));
  assert.ok(viewerHtml.includes("desktopAudio.setVoiceCopilotActive(true)"), "Voice Copilot must mute desktop audio to prevent echo");
  assert.ok(viewerHtml.includes('<input id="drawerAudioToggle" type="checkbox">'), "Audio toggle must default unchecked/muted");
  const bootstrapBlock = viewerHtml.slice(viewerHtml.indexOf("// Initial bootstrap"));
  assert.equal(bootstrapBlock.includes("desktopAudio.enable("), false, "Desktop audio must stay muted by default (never auto-enable on load)");

  console.log("PASS test_audio_stream.mjs (PCM16 chunker/deinterleave, jitter scheduler, on-demand 0-viewer/shared/backpressure/idle-stop hub, /viewer/audio auth, CLIENT_VIEWER_MODULES whitelist, Dockerfile/CI/Viewer audit)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
