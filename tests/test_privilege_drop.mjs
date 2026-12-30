#!/usr/bin/env node
// Unit & integration tests for Wave 2 Feature 2: Optional Non-Root Desktop Privilege Drop Hardening:
//   1. runtime/desktop-env.mjs: validateDesktopUser, lookupPasswdUser, resolvePrivilegeSpec,
//      buildPrivilegeDropCommand (default disabled, root+clouddive+no-new-privs, allowSudo=1,
//      non-root passthrough, missing/root target rejection, invalid username rejection)
//   2. Subprocess privilege-drop wrapping across shell-runner.mjs, x11-input.mjs, viewer-tools.mjs (xclip),
//      and resolution.mjs (xrandr) via mock setpriv, verifying env-policy.mjs secret stripping remains intact
//   3. server.mjs /health, /status, /viewer/state expose dropPrivileges (boolean) & desktopUser (string)
//   4. Dockerfile, boot.sh, desktop-session.sh, docker-compose.yml & viewer-drawer.mjs structural audits

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_DESKTOP_USER,
  buildPrivilegeDropCommand,
  lookupPasswdUser,
  parseAllowSudoFlag,
  parseDropPrivilegesFlag,
  resolvePrivilegeSpec,
  validateDesktopUser,
} from "../runtime/desktop-env.mjs";
import { buildSanitizedEnv } from "../runtime/env-policy.mjs";
import { applyXrandrResolution } from "../runtime/resolution.mjs";
import { executeShellCommand } from "../runtime/shell-runner.mjs";
import { readX11Clipboard, writeX11Clipboard } from "../runtime/viewer-tools.mjs";
import { createX11InputBridge } from "../runtime/x11-input.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const DESKTOP_ENV_SCRIPT = join(ROOT, "runtime", "desktop-env.mjs");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-privdrop-"));

try {
  // -------------------------------------------------------------------------
  // 1. Pure validation, passwd lookup, privilege spec & setpriv command assembly
  // -------------------------------------------------------------------------
  assert.equal(DEFAULT_DESKTOP_USER, "clouddive");
  assert.equal(parseDropPrivilegesFlag(undefined), false);
  assert.equal(parseDropPrivilegesFlag("0"), false);
  assert.equal(parseDropPrivilegesFlag("1"), true);
  assert.equal(parseAllowSudoFlag(undefined), false);
  assert.equal(parseAllowSudoFlag("1"), true);

  assert.deepEqual(validateDesktopUser(""), { user: "clouddive", valid: true, warning: null });
  assert.deepEqual(validateDesktopUser("clouddive"), { user: "clouddive", valid: true, warning: null });
  assert.deepEqual(validateDesktopUser("_worker-01"), { user: "_worker-01", valid: true, warning: null });
  for (const bad of ["RootUser", "123start", "user;id", "../etc", "a b", "user:0:0", "a".repeat(40)]) {
    const r = validateDesktopUser(bad);
    assert.equal(r.valid, false, `Should reject username: ${bad}`);
    assert.equal(r.user, "clouddive");
    assert.ok(r.warning);
  }

  const fakePasswd = join(tmpRoot, "passwd");
  writeFileSync(
    fakePasswd,
    [
      "root:x:0:0:root:/root:/bin/bash",
      "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin",
      "clouddive:x:1000:1000::/home/clouddive:/bin/bash",
      "worker:x:1001:1001::/home/worker:/bin/bash",
    ].join("\n") + "\n",
    "utf8",
  );
  const lookup = (u) => lookupPasswdUser(u, fakePasswd);
  assert.deepEqual(lookup("clouddive"), {
    user: "clouddive",
    uid: 1000,
    gid: 1000,
    home: "/home/clouddive",
    shell: "/bin/bash",
  });
  assert.equal(lookup("missinguser"), null);

  // (a) Default disabled (compatible with CNB / Codespaces / DinD)
  const specDefault = resolvePrivilegeSpec({}, { currentUid: 0, currentUsername: "root", lookupUser: lookup });
  assert.equal(specDefault.requested, false);
  assert.equal(specDefault.active, false);
  assert.equal(specDefault.desktopUser, "root");
  assert.equal(specDefault.error, null);
  assert.deepEqual(buildPrivilegeDropCommand("/bin/bash", ["-c", "id"], specDefault), {
    command: "/bin/bash",
    args: ["-c", "id"],
    envOverrides: {},
  });

  // (b) Enabled as root with default CLOUDDIVE_ALLOW_SUDO=0 -> --no-new-privs enforced
  const specDropped = resolvePrivilegeSpec(
    { CLOUDDIVE_DROP_PRIVILEGES: "1" },
    { currentUid: 0, currentUsername: "root", lookupUser: lookup, setprivBin: "/usr/bin/setpriv" },
  );
  assert.equal(specDropped.requested, true);
  assert.equal(specDropped.active, true);
  assert.equal(specDropped.desktopUser, "clouddive");
  assert.equal(specDropped.uid, 1000);
  assert.equal(specDropped.gid, 1000);
  assert.equal(specDropped.noNewPrivs, true);
  assert.equal(specDropped.error, null);
  assert.deepEqual(buildPrivilegeDropCommand("/bin/bash", ["-c", "whoami"], specDropped), {
    command: "/usr/bin/setpriv",
    args: ["--reuid=1000", "--regid=1000", "--init-groups", "--no-new-privs", "--", "/bin/bash", "-c", "whoami"],
    envOverrides: { HOME: "/home/clouddive", USER: "clouddive", LOGNAME: "clouddive" },
  });

  // (c) Enabled as root with CLOUDDIVE_ALLOW_SUDO=1 -> omits --no-new-privs
  const specSudo = resolvePrivilegeSpec(
    { CLOUDDIVE_DROP_PRIVILEGES: "1", CLOUDDIVE_DESKTOP_USER: "worker", CLOUDDIVE_ALLOW_SUDO: "1" },
    { currentUid: 0, currentUsername: "root", lookupUser: lookup, setprivBin: "/usr/bin/setpriv" },
  );
  assert.equal(specSudo.active, true);
  assert.equal(specSudo.noNewPrivs, false);
  assert.equal(specSudo.desktopUser, "worker");
  assert.deepEqual(buildPrivilegeDropCommand("xclip", ["-o"], specSudo), {
    command: "/usr/bin/setpriv",
    args: ["--reuid=1001", "--regid=1001", "--init-groups", "--", "xclip", "-o"],
    envOverrides: { HOME: "/home/worker", USER: "worker", LOGNAME: "worker" },
  });

  // (d) Already non-root (e.g. Codespaces vscode user) -> inactive passthrough, reports current user
  const specNonRoot = resolvePrivilegeSpec(
    { CLOUDDIVE_DROP_PRIVILEGES: "1" },
    { currentUid: 1000, currentUsername: "vscode", lookupUser: lookup },
  );
  assert.equal(specNonRoot.active, false);
  assert.equal(specNonRoot.desktopUser, "vscode");
  assert.equal(specNonRoot.error, null);

  // (e) Requested as root with nonexistent user or root target -> explicit error (no silent fail-open)
  const specMissing = resolvePrivilegeSpec(
    { CLOUDDIVE_DROP_PRIVILEGES: "1", CLOUDDIVE_DESKTOP_USER: "ghostuser" },
    { currentUid: 0, currentUsername: "root", lookupUser: lookup },
  );
  assert.equal(specMissing.active, false);
  assert.ok(specMissing.error && specMissing.error.includes("ghostuser"));

  const specRootTarget = resolvePrivilegeSpec(
    { CLOUDDIVE_DROP_PRIVILEGES: "1", CLOUDDIVE_DESKTOP_USER: "root" },
    { currentUid: 0, currentUsername: "root", lookupUser: lookup },
  );
  assert.equal(specRootTarget.active, false);
  assert.ok(specRootTarget.error && specRootTarget.error.includes("root"));

  // CLI --session-env emits DESK_DROP_PRIVILEGES, DESK_USER, DESK_ALLOW_SUDO
  const cliEnv = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--session-env"], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_DROP_PRIVILEGES: "1",
      CLOUDDIVE_DESKTOP_USER: "worker",
      CLOUDDIVE_ALLOW_SUDO: "0",
    },
    encoding: "utf8",
  });
  assert.equal(cliEnv.status, 0, cliEnv.stderr);
  const parts = cliEnv.stdout.split("\0");
  const envMap = {};
  for (let i = 0; i + 1 < parts.length; i += 2) envMap[parts[i]] = parts[i + 1];
  assert.equal(envMap.DESK_DROP_PRIVILEGES, "1");
  assert.equal(envMap.DESK_USER, "worker");
  assert.equal(envMap.DESK_ALLOW_SUDO, "0");

  // -------------------------------------------------------------------------
  // 2. Real subprocess execution via mock setpriv (shell-runner, xclip, x11-input, xrandr) + secret strip
  // -------------------------------------------------------------------------
  const binDir = join(tmpRoot, "bin");
  mkdirSync(binDir, { recursive: true });
  const setprivLog = join(tmpRoot, "setpriv-calls.log");
  const mockSetpriv = join(binDir, "mock-setpriv.sh");
  writeFileSync(
    mockSetpriv,
    `#!/usr/bin/env bash
set -euo pipefail
printf "ARGS=%s|HOME=%s|USER=%s|API=%s|CNB=%s|OAI=%s\\n" \
  "$*" "\${HOME:-}" "\${USER:-}" "\${CLOUDDIVE_API_TOKEN:-}" "\${CNB_TOKEN:-}" "\${OPENAI_API_KEY:-}" >> "${setprivLog}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    break
  fi
  shift
done
exec "$@"
`,
    "utf8",
  );
  chmodSync(mockSetpriv, 0o755);

  const mockClipStore = join(tmpRoot, "clip.txt");
  const mockXclip = join(binDir, "mock-xclip.sh");
  writeFileSync(
    mockXclip,
    `#!/usr/bin/env bash
set -euo pipefail
for a in "$@"; do
  if [ "$a" = "-i" ]; then cat > "${mockClipStore}"; exit 0; fi
  if [ "$a" = "-o" ]; then cat "${mockClipStore}"; exit 0; fi
done
exit 1
`,
    "utf8",
  );
  chmodSync(mockXclip, 0o755);

  const mockPrivSpec = resolvePrivilegeSpec(
    { CLOUDDIVE_DROP_PRIVILEGES: "1", CLOUDDIVE_ALLOW_SUDO: "0" },
    { currentUid: 0, currentUsername: "root", lookupUser: lookup, setprivBin: mockSetpriv },
  );

  const scrubbedEnv = buildSanitizedEnv(
    {
      PATH: process.env.PATH,
      HOME: "/root",
      CLOUDDIVE_API_TOKEN: "must-strip-api-token-0123456789",
      CNB_TOKEN: "must-strip-cnb-token",
      OPENAI_API_KEY: "must-strip-oai-key",
    },
    { workspaceDir: tmpRoot, display: ":99" },
  );

  // (a) shell-runner.mjs executes through setpriv --no-new-privs with scrubbed env
  const shOut = await executeShellCommand({
    command: 'printf "OK:%s:%s" "$USER" "${CLOUDDIVE_API_TOKEN:-}"',
    cwd: tmpRoot,
    env: scrubbedEnv,
    timeoutMs: 5000,
    privilegeDrop: mockPrivSpec,
  });
  assert.equal(shOut.exitCode, 0, shOut.stderr);
  assert.equal(shOut.stdout, "OK:clouddive:");

  // (b) viewer-tools.mjs clipboard read/write execute through setpriv --no-new-privs
  const cw = await writeX11Clipboard("dropped-clip-你好", {
    env: scrubbedEnv,
    display: ":99",
    xclipBin: mockXclip,
    privilegeDrop: mockPrivSpec,
  });
  assert.equal(cw.ok, true);
  const cr = await readX11Clipboard({
    env: scrubbedEnv,
    display: ":99",
    xclipBin: mockXclip,
    privilegeDrop: mockPrivSpec,
  });
  assert.equal(cr.text, "dropped-clip-你好");

  // (c) x11-input.mjs & resolution.mjs wrap commands via setpriv --no-new-privs
  const xCalls = [];
  const bridge = createX11InputBridge({
    display: ":99",
    env: scrubbedEnv,
    privilegeDrop: mockPrivSpec,
    execRunner: async (cmd, args, opts) => {
      xCalls.push({ cmd, args, env: opts.env });
      return "";
    },
  });
  await bridge.performAction({ action: "click", x: 100, y: 100 });
  assert.equal(xCalls[0].cmd, mockSetpriv);
  assert.ok(xCalls[0].args.includes("--reuid=1000") && xCalls[0].args.includes("--no-new-privs"));
  assert.equal(xCalls[0].env.HOME, "/home/clouddive");
  assert.equal(xCalls[0].env.CLOUDDIVE_API_TOKEN, undefined);

  const xrCalls = [];
  await applyXrandrResolution({
    width: 1920,
    height: 1080,
    display: ":99",
    env: scrubbedEnv,
    privilegeDrop: mockPrivSpec,
    execRunner: async (cmd, args, opts) => {
      xrCalls.push({ cmd, args, env: opts.env });
      if (args.includes("--query")) {
        return { stdout: "Screen 0: current 1280 x 800\nVNC-0 connected primary\n   1280x800 60*\n   1920x1080 60\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(xrCalls[0].cmd, mockSetpriv);
  assert.ok(xrCalls[0].args.includes("--no-new-privs"));
  assert.equal(xrCalls[0].env.USER, "clouddive");

  // Audit every real setpriv invocation log line: zero secret leakage & strict flags
  const spLines = readFileSync(setprivLog, "utf8").trim().split("\n");
  assert.ok(spLines.length >= 3, spLines.join("\n"));
  for (const line of spLines) {
    assert.ok(line.includes("--reuid=1000 --regid=1000 --init-groups --no-new-privs --"), line);
    assert.ok(line.includes("|HOME=/home/clouddive|USER=clouddive|API=|CNB=|OAI="), `Env/secret mismatch: ${line}`);
  }

  // -------------------------------------------------------------------------
  // 3. server.mjs exposes dropPrivileges & desktopUser on /health, /status, /viewer/state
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

  const apiToken = "privdrop-api-token-0123456789abcdef";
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
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${apiToken}` };
  try {
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`${base}/health`)).status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }
    const [h, s, vs] = await Promise.all([
      fetch(`${base}/health`).then((r) => r.json()),
      fetch(`${base}/status`, { headers: auth }).then((r) => r.json()),
      fetch(`${base}/viewer/state`, { headers: auth }).then((r) => r.json()),
    ]);
    for (const [name, obj] of [["/health", h], ["/status", s], ["/viewer/state", vs]]) {
      assert.equal(obj.dropPrivileges, false, `${name} default dropPrivileges must be false`);
      assert.equal(typeof obj.desktopUser, "string", `${name} desktopUser must be a string`);
      assert.ok(obj.desktopUser.length > 0, `${name} desktopUser must be non-empty`);
    }
  } finally {
    child.kill("SIGKILL");
  }

  // -------------------------------------------------------------------------
  // 4. Static structural audit of Dockerfile, boot.sh, desktop-session.sh, compose, drawer
  // -------------------------------------------------------------------------
  const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  assert.ok(dockerfile.includes("useradd -m -u 1000 -g 1000 -s /bin/bash clouddive"));
  assert.ok(dockerfile.includes("chmod 644 /opt/clouddive/runtime/build-info.json"));
  assert.ok(dockerfile.includes("id -u clouddive | grep -qx 1000"));
  assert.ok(dockerfile.includes("command -v setpriv runuser"));

  const bootSh = readFileSync(join(ROOT, "runtime", "boot.sh"), "utf8");
  assert.ok(bootSh.includes("DESK_DROP_PRIVILEGES"));
  assert.ok(bootSh.includes("link_user_desktop_config"));
  assert.ok(bootSh.includes("/etc/sudoers.d/${DESK_USER}"));

  const sessSh = readFileSync(join(ROOT, "runtime", "desktop-session.sh"), "utf8");
  assert.ok(sessSh.includes("launch_bg_desktop"));
  assert.ok(sessSh.includes("--no-new-privs"));
  assert.ok(sessSh.includes("chmod 1777 /tmp/.X11-unix"));
  assert.equal(sessSh.includes("setsid run_as_desktop"), false, "setsid must never invoke bash function run_as_desktop");

  const compose = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");
  assert.ok(compose.includes("CLOUDDIVE_DROP_PRIVILEGES"));

  const drawer = readFileSync(join(ROOT, "runtime", "viewer-drawer.mjs"), "utf8");
  const viewerI18n = readFileSync(join(ROOT, "runtime", "viewer-i18n.mjs"), "utf8");
  assert.ok(
    drawer.includes('t("settings.stateSecurity")') &&
      viewerI18n.includes("安全模式") &&
      drawer.includes("s.dropPrivileges") &&
      drawer.includes("s.desktopUser"),
  );

  console.log("PASS test_privilege_drop.mjs (username validation, passwd lookup, setpriv --no-new-privs wrapping, env-policy secret stripping, /health+/status+/viewer/state metadata, shell/Dockerfile audit)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
