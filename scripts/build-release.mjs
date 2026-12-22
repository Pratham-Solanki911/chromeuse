#!/usr/bin/env node
// Builds a zero-dependency, source-free, 1-click installer bundle for non-technical users (Windows x64 + Linux x64):
// - Generates/reuses RSA-2048 keypair (.keys/chromeuse.pem) to lock a permanent 32-char Chrome Extension ID everywhere
// - Minifies extension JS/CSS and embeds the public key into manifest.json + packs signed chromeuse.crx
// - Compiles standalone chromeuse.exe (Windows) and chromeuse-linux (Linux ELF) via Node 25 --build-sea (LIEF)
// - Emits 1-click Install-Windows.bat, Install-Linux.sh, HOW-TO-INSTALL.txt, and ChromeUse-For-Friend.zip to Desktop

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import https from "node:https";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const KEYS_DIR = path.join(ROOT, ".keys");
const PEM_PATH = path.join(KEYS_DIR, "chromeuse.pem");
const BUILD_TMP = path.join(os.tmpdir(), "chromeuse-sea-build");

const DESKTOP_DIR = path.join(os.homedir(), "Desktop");
const OUT_DIR = path.join(DESKTOP_DIR, "ChromeUse-For-Friend");
const OUT_BIN = path.join(OUT_DIR, "bin");
const OUT_EXT = path.join(OUT_BIN, "extension");
const OUT_ZIP = path.join(DESKTOP_DIR, "ChromeUse-For-Friend.zip");

function ensureCleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

// 1. Deterministic RSA-2048 Extension Key & ID (matches Chromium crx_file::id_util::GenerateId)
function getOrCreateExtensionKey() {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  let privateKey;
  if (fs.existsSync(PEM_PATH)) {
    privateKey = crypto.createPrivateKey(fs.readFileSync(PEM_PATH, "utf8"));
  } else {
    const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    privateKey = pair.privateKey;
    fs.writeFileSync(
      PEM_PATH,
      privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 }
    );
  }
  const pubDer = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const manifestKeyBase64 = pubDer.toString("base64");
  const shaHex = crypto.createHash("sha256").update(pubDer).digest("hex").slice(0, 32);
  let extId = "";
  for (let i = 0; i < 32; i++) {
    extId += String.fromCharCode(97 + parseInt(shaHex[i], 16));
  }
  return { manifestKeyBase64, extId, pemPath: PEM_PATH };
}

import vm from "node:vm";

// Safe comment/blank-line stripper + V8 syntax check (never corrupts URLs or regex literals containing '//')
function compactJsSafe(src, label = "bundle.js", isModule = false) {
  const cleaned = src
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"))
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  if (!isModule && !label.endsWith(".css")) {
    new vm.Script(cleaned, { filename: label });
  }
  return cleaned;
}

function packExtension(manifestKeyBase64) {
  fs.mkdirSync(path.join(OUT_EXT, "icons"), { recursive: true });
  fs.mkdirSync(path.join(OUT_EXT, "sidepanel"), { recursive: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
  manifest.key = manifestKeyBase64;
  fs.writeFileSync(path.join(OUT_EXT, "manifest.json"), JSON.stringify(manifest));

  for (const jsRel of ["background.js", "dom-agent.js", "offscreen.js", "sidepanel/app.js"]) {
    const raw = fs.readFileSync(path.join(ROOT, "extension", jsRel), "utf8");
    const min = compactJsSafe(raw, jsRel, true);
    fs.writeFileSync(path.join(OUT_EXT, jsRel), min);
  }

  for (const copyRel of ["offscreen.html", "sidepanel/index.html", "sidepanel/tokens.css"]) {
    const raw = fs.readFileSync(path.join(ROOT, "extension", copyRel), "utf8");
    const min = copyRel.endsWith(".css") ? compactJsSafe(raw, copyRel, true) : raw.replace(/\r?\n\s*/g, "");
    fs.writeFileSync(path.join(OUT_EXT, copyRel), min);
  }

  for (const icon of ["icon16.png", "icon48.png", "icon128.png"]) {
    fs.copyFileSync(path.join(ROOT, "extension", "icons", icon), path.join(OUT_EXT, "icons", icon));
  }

  // Build signed CRX3 archive for Linux Chrome/Chromium drag-and-drop install!
  const chromeExe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  if (fs.existsSync(chromeExe)) {
    const crxStage = path.join(BUILD_TMP, "ext-stage");
    fs.cpSync(OUT_EXT, crxStage, { recursive: true });
    // Note: Chrome --pack-extension forbids pre-existing "key" in manifest while packing with --pack-extension-key
    const stageManifest = JSON.parse(fs.readFileSync(path.join(crxStage, "manifest.json"), "utf8"));
    delete stageManifest.key;
    fs.writeFileSync(path.join(crxStage, "manifest.json"), JSON.stringify(stageManifest));

    execFileSync(chromeExe, [
      `--pack-extension=${crxStage}`,
      `--pack-extension-key=${PEM_PATH}`,
      "--no-message-box"
    ]);
    const builtCrx = `${crxStage}.crx`;
    if (fs.existsSync(builtCrx)) {
      fs.copyFileSync(builtCrx, path.join(OUT_BIN, "chromeuse.crx"));
    }
  }
}

// 2. Transform mcp-server.mjs into a self-contained CommonJS SEA entrypoint with 1-click --easy-install
function buildSeaEntryCjs(lockedExtId) {
  let src = fs.readFileSync(path.join(ROOT, "mcp-server.mjs"), "utf8");

  // Strip shebang and replace ESM imports/exports with CJS built-ins (required by Node SEA)
  src = src.replace(/^#!.*\r?\n/, "");
  src = src.replace(/import\s+(\w+)\s+from\s+"(node:[^"]+)";/g, 'const $1 = require("$2");');
  src = src.replace(/export\s+class\s+/g, "class ");
  src = src.replace(/export\s+const\s+/g, "const ");
  src = src.replace(/export\s+async\s+function\s+/g, "async function ");
  src = src.replace(/export\s+function\s+/g, "function ");
  src = src.replace(/await\s+import\("(node:[^"]+)"\)/g, 'require("$1")');
  src = src.replace(/import\.meta\.dirname/g, "path.dirname(process.execPath)");

  // Cut the bottom CLI dispatch block so we replace it with full SEA + Native Messaging + --easy-install routing
  const cutMarker = 'if (process.argv.includes("--self-test"))';
  const idx = src.indexOf(cutMarker);
  if (idx === -1) throw new Error("Could not locate CLI entry block in mcp-server.mjs");
  src = src.slice(0, idx);

  const easyInstallerCode = `
const LOCKED_EXT_ID = "${lockedExtId}";

function mergeMcpJsonConfig(configPath, binaryPath) {
  let obj = {};
  if (fs.existsSync(configPath)) {
    try { obj = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch { obj = {}; }
  }
  if (!obj || typeof obj !== "object") obj = {};
  if (!obj.mcpServers || typeof obj.mcpServers !== "object") obj.mcpServers = {};
  delete obj.mcpServers["chrome-devtools"];
  delete obj.mcpServers["controlext"];
  obj.mcpServers["chrome-use"] = {
    command: binaryPath,
    args: []
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(obj, null, 2) + "\\n");
}

async function runEasyInstall() {
  const { execFileSync, spawn } = require("node:child_process");
  const srcBinDir = path.dirname(process.execPath);
  const srcExtDir = path.join(srcBinDir, "extension");
  const isWin = process.platform === "win32";

  const installHome = isWin
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ChromeUse")
    : path.join(os.homedir(), ".local", "share", "chromeuse");

  const destBin = path.join(installHome, isWin ? "chromeuse.exe" : "chromeuse-linux");
  const destExt = path.join(installHome, "extension");

  fs.mkdirSync(installHome, { recursive: true });
  if (path.resolve(process.execPath) !== path.resolve(destBin)) {
    fs.copyFileSync(process.execPath, destBin);
    if (!isWin) fs.chmodSync(destBin, 0o755);
  }
  if (fs.existsSync(srcExtDir) && path.resolve(srcExtDir) !== path.resolve(destExt)) {
    fs.rmSync(destExt, { recursive: true, force: true });
    fs.cpSync(srcExtDir, destExt, { recursive: true });
  }
  const srcCrx = path.join(srcBinDir, "chromeuse.crx");
  if (fs.existsSync(srcCrx)) {
    fs.copyFileSync(srcCrx, path.join(installHome, "chromeuse.crx"));
  }

  // Discover any additional unpacked IDs if already loaded, always including LOCKED_EXT_ID
  const allowedIds = new Set([LOCKED_EXT_ID]);
  const nativeManifest = {
    name: "com.chromeuse.bridge",
    description: "ChromeUse Universal MCP Native Messaging Bridge",
    path: destBin,
    type: "stdio",
    allowed_origins: [...allowedIds].map((id) => \`chrome-extension://\${id}/\`)
  };

  if (isWin) {
    const manifestPath = path.join(installHome, "native-host.json");
    fs.writeFileSync(manifestPath, JSON.stringify(nativeManifest, null, 2) + "\\n");
    const regRoots = [
      "HKCU\\\\Software\\\\Google\\\\Chrome\\\\NativeMessagingHosts\\\\com.chromeuse.bridge",
      "HKCU\\\\Software\\\\BraveSoftware\\\\Brave-Browser\\\\NativeMessagingHosts\\\\com.chromeuse.bridge",
      "HKCU\\\\Software\\\\Microsoft\\\\Edge\\\\NativeMessagingHosts\\\\com.chromeuse.bridge"
    ];
    for (const key of regRoots) {
      try {
        execFileSync("reg.exe", ["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"], { stdio: "ignore" });
      } catch {}
    }
  } else {
    const linuxHostDirs = [
      path.join(os.homedir(), ".config", "google-chrome", "NativeMessagingHosts"),
      path.join(os.homedir(), ".config", "chromium", "NativeMessagingHosts"),
      path.join(os.homedir(), "snap", "chromium", "common", "chromium", "NativeMessagingHosts"),
      path.join(os.homedir(), ".config", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts")
    ];
    for (const dir of linuxHostDirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "com.chromeuse.bridge.json"), JSON.stringify(nativeManifest, null, 2) + "\\n");
      } catch {}
    }
  }

  // Auto-wire Antigravity, Claude Desktop, Cursor, and Windsurf MCP configs
  const home = os.homedir();
  const configuredApps = [];

  // Always configure Antigravity (~/.gemini/config/mcp_config.json)
  const agyConfig = path.join(home, ".gemini", "config", "mcp_config.json");
  mergeMcpJsonConfig(agyConfig, destBin);
  configuredApps.push("Google Antigravity");

  const optionalConfigs = [
    {
      name: "Claude Desktop",
      dirCheck: isWin ? path.join(process.env.APPDATA || "", "Claude") : path.join(home, ".config", "Claude"),
      file: isWin ? path.join(process.env.APPDATA || "", "Claude", "claude_desktop_config.json") : path.join(home, ".config", "Claude", "claude_desktop_config.json")
    },
    {
      name: "Cursor",
      dirCheck: path.join(home, ".cursor"),
      file: path.join(home, ".cursor", "mcp.json")
    },
    {
      name: "Windsurf",
      dirCheck: path.join(home, ".codeium", "windsurf"),
      file: path.join(home, ".codeium", "windsurf", "mcp_config.json")
    }
  ];

  for (const app of optionalConfigs) {
    if (app.dirCheck && fs.existsSync(app.dirCheck)) {
      mergeMcpJsonConfig(app.file, destBin);
      configuredApps.push(app.name);
    }
  }

  // Copy extension folder path to clipboard & open Chrome Extensions + folder for effortless drag/paste!
  if (isWin && !process.argv.includes("--headless")) {
    try {
      execFileSync("cmd.exe", ["/c", \`echo|set /p="\${destExt}"|clip\`], { stdio: "ignore" });
    } catch {}
    try {
      spawn("explorer.exe", ["/select,", destExt], { detached: true, stdio: "ignore" }).unref();
    } catch {}
    const chromeCandidates = [
      path.join(process.env["ProgramFiles"] || "C:\\\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe")
    ];
    const chromeBin = chromeCandidates.find((p) => fs.existsSync(p));
    if (chromeBin) {
      try {
        spawn(chromeBin, ["chrome://extensions"], { detached: true, stdio: "ignore" }).unref();
      } catch {}
    }
  } else if (!isWin && !process.argv.includes("--headless")) {
    for (const browserCmd of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
      try {
        spawn(browserCmd, ["chrome://extensions"], { detached: true, stdio: "ignore" }).unref();
        break;
      } catch {}
    }
  }

  console.log("========================================================");
  console.log("  ChromeUse Installed Successfully!");
  console.log("========================================================");
  console.log("  Installed folder : " + installHome);
  console.log("  Extension folder : " + destExt + (isWin ? "  (Copied to clipboard!)" : ""));
  console.log("  AI apps wired    : " + configuredApps.join(", "));
  console.log("--------------------------------------------------------");
  console.log("  FINAL STEP IN CHROME (takes 5 seconds):");
  console.log("  1. In Chrome's Extensions tab, turn ON 'Developer mode' (top-right).");
  if (isWin) {
    console.log("  2. Click 'Load unpacked', press Ctrl+V, and hit Enter -> Select Folder!");
    console.log("     (Or drag the highlighted 'extension' folder straight into Chrome.)");
  } else {
    console.log("  2. Drag 'chromeuse.crx' (or click 'Load unpacked' and pick:");
    console.log("     " + destExt + ") into Chrome!");
  }
  console.log("========================================================");
}

const isChromeNativeLaunch = process.argv.some(
  (a) => a === "--native-host" || a.startsWith("chrome-extension://")
);

if (process.argv.includes("--self-test")) {
  runSelfTest().catch((err) => {
    console.error("self-test FAILED:", err);
    process.exit(1);
  });
} else if (process.argv.includes("--easy-install") || process.argv.includes("--install")) {
  runEasyInstall().catch((err) => {
    console.error("Setup failed:", err.message || err);
    process.exit(1);
  });
} else if (isChromeNativeLaunch) {
  runNativeHost();
} else {
  runStdioServer();
}
`;

  const entryPath = path.join(BUILD_TMP, "sea-entry.cjs");
  fs.writeFileSync(entryPath, compactJsSafe(src + "\n" + easyInstallerCode, "sea-entry.cjs", false));
  return entryPath;
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = (u) => {
      https.get(u, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          get(res.headers.location);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode} fetching ${u}`));
          return;
        }
        res.pipe(file);
        file.on("finish", () => file.close(resolve));
      }).on("error", reject);
    };
    get(url);
  });
}

async function fetchLinuxNodeBaseBinary() {
  const cacheDir = path.join(os.tmpdir(), "chromeuse-node-linux-cache");
  const cachedNode = path.join(cacheDir, "node");
  if (fs.existsSync(cachedNode) && fs.statSync(cachedNode).size > 20 * 1024 * 1024) {
    return cachedNode;
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const ver = process.version; // e.g. v25.6.0 — exact match with host V8 for SEA!
  const tarUrl = `https://nodejs.org/dist/${ver}/node-${ver}-linux-x64.tar.gz`;
  const tarPath = path.join(cacheDir, "node-linux.tar.gz");
  console.log(`Downloading matching Linux base runtime (${tarUrl}) for cross-compilation...`);
  await downloadFile(tarUrl, tarPath);
  execFileSync("tar.exe", ["-xzf", tarPath, "-C", cacheDir, "--strip-components=2", `node-${ver}-linux-x64/bin/node`]);
  return cachedNode;
}

async function main() {
  ensureCleanDir(BUILD_TMP);
  ensureCleanDir(OUT_DIR);
  fs.mkdirSync(OUT_BIN, { recursive: true });

  const { manifestKeyBase64, extId } = getOrCreateExtensionKey();
  console.log("Locked Extension ID:", extId);

  packExtension(manifestKeyBase64);
  const entryCjs = buildSeaEntryCjs(extId);

  // 1. Compile Windows x64 standalone binary (chromeuse.exe)
  const winSeaJson = path.join(BUILD_TMP, "sea-win.json");
  const winOutExe = path.join(OUT_BIN, "chromeuse.exe");
  fs.writeFileSync(
    winSeaJson,
    JSON.stringify({
      main: entryCjs,
      output: winOutExe,
      disableExperimentalSEAWarning: true,
      useCodeCache: true
    })
  );
  execFileSync(process.execPath, [`--build-sea=${winSeaJson}`], { stdio: "inherit" });

  // 2. Cross-compile Linux x64 standalone ELF binary (chromeuse-linux) using LIEF!
  const linuxBaseNode = await fetchLinuxNodeBaseBinary();
  const linuxSeaJson = path.join(BUILD_TMP, "sea-linux.json");
  const linuxOutBin = path.join(OUT_BIN, "chromeuse-linux");
  fs.writeFileSync(
    linuxSeaJson,
    JSON.stringify({
      main: entryCjs,
      executable: linuxBaseNode,
      output: linuxOutBin,
      disableExperimentalSEAWarning: true,
      useCodeCache: false // Cross-OS binary: omit host-OS V8 code cache so Linux V8 compiles cleanly
    })
  );
  execFileSync(process.execPath, [`--build-sea=${linuxSeaJson}`], { stdio: "inherit" });

  // 3. Write 1-Click Non-Tech Launchers & Plain-English Guide
  fs.writeFileSync(
    path.join(OUT_DIR, "Install-Windows.bat"),
    [
      "@echo off",
      "title ChromeUse 1-Click Installer",
      "\"%~dp0bin\\chromeuse.exe\" --easy-install",
      "echo.",
      "pause"
    ].join("\r\n") + "\r\n"
  );

  fs.writeFileSync(
    path.join(OUT_DIR, "Install-Linux.sh"),
    [
      "#!/usr/bin/env bash",
      "set -e",
      "DIR=\"$(cd \"$(dirname \"$0\")\" && pwd)\"",
      "chmod +x \"$DIR/bin/chromeuse-linux\"",
      "\"$DIR/bin/chromeuse-linux\" --easy-install",
      "read -r -p \"Press Enter to close...\" _"
    ].join("\n") + "\n",
    { mode: 0o755 }
  );

  fs.writeFileSync(
    path.join(OUT_DIR, "HOW-TO-INSTALL.txt"),
    [
      "ChromeUse — 1-Click Setup (No Coding or Node.js Required!)",
      "==========================================================",
      "",
      "ON WINDOWS:",
      "  1. Double-click 'Install-Windows.bat'.",
      "     (It automatically sets up Antigravity / Claude / Cursor, opens Chrome,",
      "      and copies the extension path to your clipboard!)",
      "  2. In the Chrome tab that opens (chrome://extensions):",
      "     - Switch ON 'Developer mode' in the top-right corner.",
      "     - Click 'Load unpacked' (top-left), press Ctrl+V, hit Enter, and click 'Select Folder'.",
      "  Done forever! Restart Antigravity/Claude/Cursor and ask it to control Chrome.",
      "",
      "ON LINUX (Ubuntu / Debian / Fedora / Arch):",
      "  1. Run './Install-Linux.sh' (or right-click -> Run as Program).",
      "  2. In Chrome/Chromium at chrome://extensions, turn ON 'Developer mode'",
      "     and drag 'chromeuse.crx' (or Load unpacked -> ~/.local/share/chromeuse/extension) into Chrome.",
      "  Done forever!"
    ].join("\r\n") + "\r\n"
  );

  // 4. Create ready-to-share ZIP on Desktop
  fs.rmSync(OUT_ZIP, { force: true });
  execFileSync("tar.exe", ["-a", "-c", "-f", OUT_ZIP, "-C", DESKTOP_DIR, "ChromeUse-For-Friend"]);

  fs.rmSync(BUILD_TMP, { recursive: true, force: true });
  console.log("Desktop folder ready :", OUT_DIR);
  console.log("Desktop ZIP ready    :", OUT_ZIP);
}

main().catch((err) => {
  console.error("Release build failed:", err);
  process.exit(1);
});
