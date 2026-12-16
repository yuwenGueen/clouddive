import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function resolveCliPath(configuredPath) {
  const trimmed = String(configuredPath || "").trim();
  if (trimmed) {
    return trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
  }
  const localBin = join(homedir(), ".local", "bin", "clouddive");
  if (existsSync(localBin)) return localBin;
  return "clouddive";
}

function buildExecEnv() {
  const localBinDir = join(homedir(), ".local", "bin");
  const extraPaths = [localBinDir, "/opt/homebrew/bin", "/usr/local/bin"];
  const cur = process.env.PATH || "";
  return {
    ...process.env,
    PATH: [...extraPaths, cur].filter(Boolean).join(":"),
  };
}

async function runCliJson(cliPath, args, timeoutMs = 120_000) {
  const { stdout } = await execFileAsync(cliPath, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: buildExecEnv(),
  });
  const text = stdout.trim();
  return text ? JSON.parse(text) : { ok: true };
}

export default function activate(orca) {
  async function getSettings() {
    try {
      const res = await orca.settings.get();
      return res?.settings || {};
    } catch {
      return {};
    }
  }

  async function getCli() {
    const s = await getSettings();
    return resolveCliPath(s.cliPath);
  }

  async function updateStatusBar(statusData) {
    try {
      const count = Number(statusData?.runningCount || 0);
      if (count <= 0) {
        await orca.host.call("statusBar.update", {
          id: "clouddive-status",
          text: "CloudDive: Off",
          tone: "neutral",
          tooltip: "CloudDive cloud desktop is stopped",
        });
        return;
      }
      const ws = statusData.workspaces?.[0] || {};
      const gs = ws.gatewayStatus || {};
      const userCtrl = Boolean(gs.control?.userControl);
      const waiting = Number(gs.waitingCount || 0);
      const text = userCtrl
        ? (waiting > 0 ? "CloudDive: Human (Bot waiting)" : "CloudDive: Human")
        : "CloudDive: Ready";
      await orca.host.call("statusBar.update", {
        id: "clouddive-status",
        text,
        tone: userCtrl ? "warning" : "success",
        tooltip: `SN: ${ws.sn || "running"} | Repo: ${statusData.repo || ""}`,
      });
    } catch (err) {
      orca.log(`statusBar update skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function notify(title, body) {
    try {
      await orca.host.call("notifications.show", { title, body });
    } catch {}
  }

  async function fetchStatus() {
    const cli = await getCli();
    const data = await runCliJson(cli, ["status", "--json"], 25_000);
    await updateStatusBar(data);
    return data;
  }

  orca.panels.handle("clouddive.status", async () => {
    const settings = await getSettings();
    const status = await fetchStatus();
    return { status, previewIntervalSec: Number(settings.previewIntervalSec ?? 3) };
  });

  orca.panels.handle("clouddive.up", async () => {
    const cli = await getCli();
    const res = await runCliJson(cli, ["up", "--wait", "300", "--json"], 330_000);
    await fetchStatus().catch(() => {});
    await notify("CloudDive Ready", `Cloud desktop ${res.sn || ""} is online.`);
    return res;
  });

  orca.panels.handle("clouddive.save", async () => {
    const cli = await getCli();
    const res = await runCliJson(cli, ["save", "--json"], 360_000);
    await notify("CloudDive Saved", `Encrypted archive ${res.archive || "uploaded"}.`);
    return res;
  });

  orca.panels.handle("clouddive.down", async () => {
    const cli = await getCli();
    const res = await runCliJson(cli, ["down", "--json"], 360_000);
    await updateStatusBar({ runningCount: 0 });
    await notify("CloudDive Stopped", "Encrypted state saved and workspace destroyed.");
    return res;
  });

  orca.panels.handle("clouddive.control", async (input) => {
    const owner = input?.owner === "user" ? "user" : "agent";
    const cli = await getCli();
    const res = await runCliJson(cli, ["control", owner], 30_000);
    await fetchStatus().catch(() => {});
    return res;
  });

  orca.panels.handle("clouddive.clearOverlay", async () => {
    const cli = await getCli();
    return runCliJson(cli, ["overlay", "clear"], 20_000);
  });

  orca.panels.handle("clouddive.openOrcaTab", async (input) => {
    const cli = await getCli();
    const split = input?.split || "right";
    const res = await runCliJson(cli, ["viewer", "--orca-tab", "--split", split, "--json"], 30_000);
    return res;
  });

  orca.panels.handle("clouddive.openWindow", async () => {
    const cli = await getCli();
    return runCliJson(cli, ["viewer", "--window", "--json"], 30_000);
  });

  orca.panels.handle("clouddive.preview", async () => {
    const cli = await getCli();
    const shotPath = join(tmpdir(), `clouddive-panel-preview-${process.pid}-${Date.now()}.jpg`);
    try {
      await runCliJson(cli, ["desktop", "screenshot", "--out", shotPath], 25_000);
      const buf = await readFile(shotPath);
      return { ok: true, dataUrl: `data:image/jpeg;base64,${buf.toString("base64")}`, bytes: buf.length };
    } finally {
      await unlink(shotPath).catch(() => {});
    }
  });

  orca.commands.register("clouddive.up", async () => {
    const cli = await getCli();
    const res = await runCliJson(cli, ["up", "--wait", "300", "--json"], 330_000);
    await fetchStatus().catch(() => {});
    return `CloudDive ready: ${res.sn || ""}`;
  });

  orca.commands.register("clouddive.openTab", async () => {
    const cli = await getCli();
    await runCliJson(cli, ["viewer", "--orca-tab", "--split", "right", "--json"], 30_000);
    return "Opened CloudDive Live Stream in Orca tab.";
  });

  orca.commands.register("clouddive.openWindow", async () => {
    const cli = await getCli();
    await runCliJson(cli, ["viewer", "--window", "--json"], 30_000);
    return "Opened CloudDive Live Window.";
  });

  orca.commands.register("clouddive.down", async () => {
    const cli = await getCli();
    await runCliJson(cli, ["down", "--json"], 360_000);
    await updateStatusBar({ runningCount: 0 });
    return "CloudDive saved and destroyed.";
  });

  // Initial status bar refresh (best-effort)
  void fetchStatus().catch(() => {});
  const timer = setInterval(() => {
    void fetchStatus().catch(() => {});
  }, 30_000);
  timer.unref?.();
}
