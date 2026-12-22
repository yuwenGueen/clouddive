#!/usr/bin/env node
// Unified secret-environment isolation policy for CloudDive.
// Governs environment scrubbing across /exec, headed Chrome, X11 desktop apps,
// automation daemons, and declarative package operations.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const LLM_SECRET_CATEGORIES = Object.freeze({
  google: Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_REALTIME_URL"]),
  dashscope: Object.freeze(["DASHSCOPE_API_KEY", "DASHSCOPE_REALTIME_URL"]),
  zhipu: Object.freeze(["ZHIPU_API_KEY", "GLM_REALTIME_URL"]),
  openai: Object.freeze(["OPENAI_API_KEY", "OPENAI_REALTIME_URL", "AZURE_OPENAI_API_KEY"]),
  anthropic: Object.freeze(["ANTHROPIC_API_KEY"]),
  volcano: Object.freeze(["ARK_API_KEY", "VOLC_API_KEY", "VOLCENGINE_API_KEY", "DOUBAO_API_KEY"]),
  openModels: Object.freeze([
    "DEEPSEEK_API_KEY",
    "MOONSHOT_API_KEY",
    "MINIMAX_API_KEY",
    "OPENROUTER_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
  ]),
  customLive: Object.freeze([
    "CLOUDDIVE_LIVE_API_KEY",
    "CLOUDDIVE_LIVE_WS_URL",
    "CLOUDDIVE_LIVE_MODEL",
    "CLOUDDIVE_LIVE_PROVIDER",
    "CLOUDDIVE_LIVE_VOICE",
    "CLOUDDIVE_LIVE_LANG",
    "CLOUDDIVE_LIVE_QWEN_MODEL",
    "CLOUDDIVE_LIVE_GLM_MODEL",
    "CLOUDDIVE_LIVE_GEMINI_MODEL",
    "CLOUDDIVE_LIVE_OPENAI_MODEL",
  ]),
  chatConfig: Object.freeze([
    "CLOUDDIVE_CHAT_PROVIDER",
    "CLOUDDIVE_CHAT_API_KEY",
    "CLOUDDIVE_CHAT_BASE_URL",
    "CLOUDDIVE_CHAT_MODEL",
    "CLOUDDIVE_CHAT_VISION_MODEL",
    "CLOUDDIVE_CHAT_SECRETS_REPO",
    "CLOUDDIVE_CHAT_SECRETS_FILE",
  ]),
});

export const EXPLICIT_SECRET_KEYS = Object.freeze([
  ...new Set([
    "CNB_TOKEN",
    "CLOUDDIVE_API_TOKEN",
    "CLOUDDIVE_ARCHIVE_KEY",
    "CLOUDDIVE_CNB_TOKEN",
    "CLOUDDIVE_GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_GRAPHQL_TOKEN",
    "GITHUB_API_TOKEN",
    "CODESPACE_TOKEN",
    "CODESPACES_TOKEN",
    "ACTIONS_RUNTIME_TOKEN",
    "GITHUB_ACTIONS_RUNTIME_TOKEN",
    "VSCODE_GIT_ASKPASS_EXTRA_ARGS",
    "GIT_ASKPASS",
    "TAVILY_API_KEY",
    "ACC_PRODUCT_CONFIG",
    "ACC_PRODUCT_CONFIG_V2",
    "ACC_PRODUCT_CONFIG_V3",
    "ACC_PRODUCT_CONFIG_PATH",
    "CODEBUDDY_TOKEN",
    ...Object.values(LLM_SECRET_CATEGORIES).flat(),
  ]),
]);

const EXPLICIT_SECRET_SET = new Set(EXPLICIT_SECRET_KEYS);
const RESTRICTED_PREFIXES = Object.freeze([
  "CNB_TOKEN",
  "CLOUDDIVE_",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "CODESPACE_TOKEN",
  "CODESPACES_TOKEN",
  "CODESPACES_AUTH",
  "CODESPACES_SECRET",
  "CODESPACES_CREDENTIAL",
  "ACC_PRODUCT_CONFIG",
  "CODEBUDDY_TOKEN",
]);
const RESTRICTED_CREDENTIAL_RE = /^(?:GITHUB|GH|CODESPACES?)_.*(?:TOKEN|SECRET|KEY|AUTH|CREDENTIAL|COOKIE)/i;

export function isSensitiveEnvKey(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  if (EXPLICIT_SECRET_SET.has(name)) return true;
  for (const prefix of RESTRICTED_PREFIXES) {
    if (name.startsWith(prefix)) return true;
  }
  if (RESTRICTED_CREDENTIAL_RE.test(name)) return true;
  return false;
}

export function listKeysToStrip(sourceEnv = process.env) {
  const keys = [];
  for (const key of Object.keys(sourceEnv || {})) {
    if (isSensitiveEnvKey(key)) keys.push(key);
  }
  return keys.sort();
}

export function buildSanitizedEnv(
  sourceEnv = process.env,
  { workspaceDir = "/workspace", display = ":99", extra = {} } = {},
) {
  const cleaned = {};
  for (const [key, value] of Object.entries(sourceEnv || {})) {
    if (value === undefined || isSensitiveEnvKey(key)) continue;
    cleaned[key] = value;
  }

  const localBin = join(workspaceDir, ".clouddive", "local", "bin");
  const basePath = cleaned.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const pathParts = basePath.split(":").filter(Boolean);
  if (!pathParts.includes(localBin)) {
    cleaned.PATH = `${localBin}:${basePath}`;
  }

  cleaned.DISPLAY = cleaned.DISPLAY || display;
  cleaned.XDG_CONFIG_HOME = cleaned.XDG_CONFIG_HOME || join(workspaceDir, ".clouddive", "config");
  cleaned.GTK_IM_MODULE = cleaned.GTK_IM_MODULE || "fcitx";
  cleaned.QT_IM_MODULE = cleaned.QT_IM_MODULE || "fcitx";
  cleaned.XMODIFIERS = cleaned.XMODIFIERS || "@im=fcitx";
  cleaned.SDL_IM_MODULE = cleaned.SDL_IM_MODULE || "fcitx";

  for (const [k, v] of Object.entries(extra || {})) {
    if (v === undefined || v === null) delete cleaned[k];
    else cleaned[k] = String(v);
  }
  return cleaned;
}

function runCli(argv) {
  if (argv[0] === "--print-unset") {
    const keys = listKeysToStrip(process.env);
    if (keys.length > 0) process.stdout.write(`${keys.join("\n")}\n`);
    return;
  }
  if (argv[0] === "--exec") {
    const sep = argv.indexOf("--");
    const cmdArgs = sep >= 0 ? argv.slice(sep + 1) : argv.slice(1);
    if (cmdArgs.length === 0) {
      console.error("Usage: env-policy.mjs --exec -- <command> [args...]");
      process.exit(2);
    }
    const workspaceDir = process.env.CLOUDDIVE_WORKSPACE || process.env.CLOUDDIVE_CWD || "/workspace";
    const env = buildSanitizedEnv(process.env, { workspaceDir });
    const child = spawn(cmdArgs[0], cmdArgs.slice(1), {
      env,
      stdio: "inherit",
    });
    child.on("exit", (code, sig) => {
      if (sig) process.kill(process.pid, sig);
      process.exit(code ?? 1);
    });
    child.on("error", (err) => {
      console.error(`env-policy exec error: ${err.message}`);
      process.exit(127);
    });
    return;
  }
  console.error("Usage: env-policy.mjs [--print-unset | --exec -- <cmd> [args...]]");
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli(process.argv.slice(2));
}
