"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const {
  createProxyMiddleware,
  responseInterceptor,
} = require("http-proxy-middleware");

const execFileAsync = promisify(execFile);
const sessionPattern = /^[A-Za-z0-9_.-]+$/;
const isValidSessionName = (session) =>
  sessionPattern.test(session) && session !== "." && session !== "..";
const logo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="12" fill="#1559a6"/>
  <path d="m15 20 13 12-13 12" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M34 45h16" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round"/>
</svg>`;
const terminalFontFamily = `"Long Run Nerd Font", "CaskaydiaCove NFM", "CaskaydiaCove NF", "Cascadia Mono", Consolas, monospace`;
const terminalLifecycleMarkup = (initialSessionId) => {
  const serializedSessionId = JSON.stringify(initialSessionId || null).replaceAll(
    "<",
    "\\u003c",
  );
  return `<style>
#long-run-session-state{box-sizing:border-box;position:fixed;inset:0;z-index:2147483647;display:grid;place-content:center;gap:1rem;padding:2rem;background:hsl(220 18% 10% / 96%);color:hsl(210 20% 92%);font:1rem/1.5 system-ui,sans-serif;text-align:center}
#long-run-session-state h1,#long-run-session-state p{margin:0}
#long-run-session-state a{justify-self:center;padding:.55rem .9rem;border-radius:.4rem;background:hsl(211 75% 45%);color:white;text-decoration:none}
#long-run-session-state a:hover{background:hsl(211 75% 52%)}
</style>
<script>
(() => {
  const match = /^\\/tmux\\/session\\/([^/]+)\\//.exec(location.pathname);
  if (!match) return;
  const session = decodeURIComponent(match[1]);
  const sessionsUrl = "/tmux/api/sessions/" + encodeURIComponent(session);
  const replacementGraceMs = 15000;
  let sessionId = ${serializedSessionId};
  let missingSince = null;
  let checking = false;
  let stopped = false;
  let timer = null;
  let status = null;
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
  const schedule = (delay) => {
    if (!stopped) timer = setTimeout(checkSession, delay);
  };
  const showState = (title, detail, closed = false) => {
    if (!status) {
      status = document.createElement("main");
      status.id = "long-run-session-state";
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      status.setAttribute("aria-atomic", "true");
      document.body.append(status);
    }
    status.replaceChildren();
    const heading = document.createElement("h1");
    heading.textContent = title;
    const message = document.createElement("p");
    message.textContent = detail;
    status.append(heading, message);
    if (closed) {
      const link = document.createElement("a");
      link.href = "/tmux/";
      link.textContent = "Back to sessions";
      status.append(link);
      heading.tabIndex = -1;
      document.body.replaceChildren(status);
      heading.focus();
    }
  };
  const hideState = () => {
    if (status) {
      status.remove();
      status = null;
    }
  };
  const reloadForReplacement = () => {
    stop();
    document.title = session + " completed";
    showState("Command completed", "Opening the retained command output\u2026");
    location.reload();
  };
  const showClosed = () => {
    stop();
    document.title = session + " closed";
    showState(
      "Session closed",
      "The psmux session '" + session + "' is no longer available.",
      true,
    );
  };
  async function checkSession() {
    if (checking || stopped) return;
    checking = true;
    let nextDelay = missingSince === null ? 1000 : 250;
    try {
      const response = await fetch(sessionsUrl, {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (response.ok) {
        const current = await response.json();
        if (sessionId && current.id && current.id !== sessionId) {
          reloadForReplacement();
          return;
        }
        sessionId ||= current.id || null;
        if (missingSince !== null) {
          missingSince = null;
          hideState();
        }
      } else if (response.status === 404) {
        missingSince ??= Date.now();
        if (Date.now() - missingSince >= replacementGraceMs) {
          showClosed();
          return;
        }
        document.title = session + " completed";
        showState("Command completed", "Preparing the retained command output\u2026");
        nextDelay = 250;
      }
    } catch (error) {
      console.debug("Could not check the psmux session lifecycle.", error);
    } finally {
      checking = false;
      schedule(nextDelay);
    }
  }
  schedule(1000);
  addEventListener("pagehide", stop, { once: true });
})();
</script>`;
};
const nestedPsmuxVariables = new Set([
  "ci",
  "clicolor",
  "clicolor_force",
  "force_color",
  "gh_prompt_disabled",
  "git_askpass",
  "git_terminal_prompt",
  "no_color",
  "pwsh_profile_minimal",
  "ssh_askpass",
  "psmux_claude_teammate_mode",
  "psmux_pipe_vt",
  "psmux_session",
  "psmux_target_session",
  "tmux",
  "tmux_pane",
  "wt_profile_id",
  "wt_session",
]);

function commandSpec(value) {
  return typeof value === "string" ? { file: value, args: [] } : value;
}

function runCommand(command, args, options = {}) {
  const spec = commandSpec(command);
  return execFileAsync(spec.file, [...(spec.args || []), ...args], {
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    ...options,
  });
}

function spawnCommand(command, args, options = {}) {
  const spec = commandSpec(command);
  return spawn(spec.file, [...(spec.args || []), ...args], {
    windowsHide: true,
    ...options,
  });
}

function withoutPsmuxSessionEnvironment(environment) {
  return Object.fromEntries(Object.entries(environment).filter(
    ([name]) => {
      const lowerName = name.toLowerCase();
      return !nestedPsmuxVariables.has(lowerName) &&
        !lowerName.startsWith("copilot_") &&
        !lowerName.startsWith("dragon_") &&
        lowerName !== "dragon-server" &&
        !lowerName.startsWith("git_config_");
    },
  ));
}

function psmuxAttachEnvironment(environment) {
  // ttyd gives psmux a console/PTY. Pipe mode drops non-character console
  // input such as arrows and function keys on Windows.
  return withoutPsmuxSessionEnvironment(environment);
}

function isExpectedProxyDisconnect(error) {
  return new Set([
    "ECONNABORTED",
    "ECONNRESET",
    "EPIPE",
    "ERR_STREAM_PREMATURE_CLOSE",
  ]).has(error?.code);
}

function html(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function asDate(epochSeconds) {
  const seconds = Number(epochSeconds);
  return Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000)
    : null;
}

function asInteger(value) {
  if (value === "" || value === null || value === undefined) {
    return null;
  }
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function formatDate(date) {
  if (!date) {
    return '<span class="muted">Unknown</span>';
  }
  const elapsedSeconds = Math.round((date.getTime() - Date.now()) / 1000);
  const ranges = [
    ["year", 365 * 24 * 60 * 60],
    ["month", 30 * 24 * 60 * 60],
    ["week", 7 * 24 * 60 * 60],
    ["day", 24 * 60 * 60],
    ["hour", 60 * 60],
    ["minute", 60],
  ];
  let relative = "just now";
  for (const [unit, seconds] of ranges) {
    if (Math.abs(elapsedSeconds) >= seconds) {
      relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })
        .format(Math.round(elapsedSeconds / seconds), unit);
      break;
    }
  }
  const datetime = date.toISOString().replace(/\.\d{3}Z$/, "Z");
  return `<time datetime="${html(datetime)}" title="${html(
    new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "long",
    }).format(date),
  )}">${html(relative)}</time>`;
}

function parseSessionPath(pathname) {
  const match = /^\/tmux\/session\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match) {
    return null;
  }
  let session;
  try {
    session = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!isValidSessionName(session)) {
    return null;
  }
  return { session, suffix: match[2] || "" };
}

function readBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    req.on("data", (chunk) => {
      length += chunk.length;
      if (length > maxBytes) {
        reject(new Error("Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  if (!String(req.headers["content-type"] || "").toLowerCase()
    .startsWith("application/json")) {
    const error = new Error("Content-Type must be application/json.");
    error.statusCode = 415;
    throw error;
  }
  try {
    return JSON.parse(await readBody(req));
  } catch (error) {
    if (error.statusCode) throw error;
    const invalid = new Error("The request body is not valid JSON.");
    invalid.statusCode = 400;
    throw invalid;
  }
}

async function getFreePort(host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve(address.port);
        }
      });
    });
  });
}

async function waitForPort(host, port, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`ttyd exited before listening on port ${port}.`);
    }
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host, port });
      socket.setTimeout(200);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
    });
    if (connected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  throw new Error(`Timed out waiting for ttyd on port ${port}.`);
}

function normalizedHttpOrigin(value) {
  if (!value || value === "null") return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== value) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function frameContentSecurityPolicy(frameOrigin = null) {
  return "default-src 'none'; img-src 'self'; connect-src 'self'; " +
    "script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; " +
    `base-uri 'none'; frame-ancestors ${frameOrigin || "'none'"}`;
}

function securityHeaders(res) {
  const frameOrigin = res.longRunFrameOrigin || null;
  res.setHeader("Content-Security-Policy",
    frameContentSecurityPolicy(frameOrigin));
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (frameOrigin) {
    res.removeHeader("X-Frame-Options");
  } else {
    res.setHeader("X-Frame-Options", "DENY");
  }
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res, status, value, headers = {}) {
  securityHeaders(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(value));
}

function sendText(res, status, text) {
  securityHeaders(res);
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

function sendHtml(res, status, content) {
  securityHeaders(res);
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(content);
}

function sendFile(res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  fs.createReadStream(filePath).pipe(res);
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function embedAuthorizationPage(csrfToken, target) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="csrf-token" content="${html(csrfToken)}">
  <meta name="embed-target" content="${html(target)}">
  <link rel="icon" href="/tmux/assets/logo.svg" type="image/svg+xml">
  <title>Authorize terminal embedding | psmux sessions</title>
  <style>
    :root {
      color-scheme: light dark;
      --background: hsl(220 18% 97%);
      --foreground: hsl(220 28% 15%);
      --surface: hsl(0 0% 100%);
      --border: hsl(220 12% 82%);
      --accent: hsl(215 75% 46%);
      --muted: hsl(220 10% 42%);
      font-family: system-ui, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --background: hsl(220 22% 11%);
        --foreground: hsl(220 16% 90%);
        --surface: hsl(220 20% 16%);
        --border: hsl(220 13% 30%);
        --accent: hsl(210 90% 67%);
        --muted: hsl(220 11% 68%);
      }
    }
    * { box-sizing: border-box; }
    body {
      min-block-size: 100vh;
      margin: 0;
      display: grid;
      place-items: center;
      padding: 1rem;
      color: var(--foreground);
      background: var(--background);
    }
    main {
      inline-size: min(36rem, 100%);
      padding: 2rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: .5rem;
    }
    h1 { margin-block: 0 .75rem; }
    p { line-height: 1.5; }
    output {
      display: block;
      min-block-size: 2.75rem;
      margin-block: 1rem;
      padding: .75rem;
      overflow-wrap: anywhere;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: .35rem;
    }
    button {
      min-block-size: 2.5rem;
      padding: .5rem .85rem;
      color: white;
      background: var(--accent);
      border: 1px solid var(--accent);
      border-radius: .35rem;
      font: inherit;
      cursor: pointer;
    }
    button:disabled { opacity: .55; cursor: not-allowed; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  </style>
  <script src="/tmux/assets/embed-authorize.js" defer></script>
</head>
<body>
  <main>
    <h1>Authorize terminal embedding</h1>
    <p>${target === "/tmux/" ? "Allow the requesting application to embed all terminals on this gateway." : `Allow the requesting application to embed <code>${html(target)}</code>.`} Only the exact origin shown below will be permitted.</p>
    <output id="requesting-origin" aria-live="polite">Waiting for the requesting application...</output>
    <button id="authorize" type="button" disabled>Allow embedding</button>
    <p id="status" aria-live="polite"></p>
  </main>
</body>
</html>`;
}

function sortableHeader(label, key, direction = "none") {
  const nextDirection = direction === "ascending" ? "descending" : "ascending";
  const indicatorDirection = direction === "ascending"
    ? "asc"
    : direction === "descending"
      ? "desc"
      : "none";
  return `<th scope="col" aria-sort="${direction}"><button class="sort-link" type="button" data-sort="${key}" data-label="${label}" data-direction="${indicatorDirection}" aria-label="Sort by ${label} ${nextDirection}"><span class="sort-label">${label}</span><span class="sort-indicator" aria-hidden="true"><span class="sort-triangle sort-up"></span><span class="sort-triangle sort-down"></span></span></button></th>`;
}

function missingSessionPage(message) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="/tmux/assets/logo.svg" type="image/svg+xml">
  <title>Session unavailable | psmux sessions</title>
  <style>
    :root {
      color-scheme: light dark;
      --background: hsl(220 18% 97%);
      --foreground: hsl(220 28% 15%);
      --surface: hsl(0 0% 100%);
      --border: hsl(220 12% 82%);
      --accent: hsl(215 75% 46%);
      --muted: hsl(220 10% 42%);
      font-family: system-ui, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --background: hsl(220 22% 11%);
        --foreground: hsl(220 16% 90%);
        --surface: hsl(220 20% 16%);
        --border: hsl(220 13% 30%);
        --accent: hsl(210 90% 67%);
        --muted: hsl(220 11% 68%);
      }
    }
    * { box-sizing: border-box; }
    body {
      min-block-size: 100vh;
      margin: 0;
      display: grid;
      place-items: center;
      padding: 1rem;
      color: var(--foreground);
      background: var(--background);
    }
    main {
      inline-size: min(34rem, 100%);
      padding: 2rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: .5rem;
    }
    h1 { margin-block: 0 .5rem; }
    p { margin-block: 0 1.5rem; color: var(--muted); line-height: 1.5; }
    a {
      display: inline-flex;
      min-block-size: 2.5rem;
      align-items: center;
      padding: .5rem .75rem;
      color: var(--foreground);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: .35rem;
      text-decoration: none;
    }
    a:hover { border-color: var(--accent); }
    a:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  </style>
</head>
<body>
  <main>
    <h1>Session unavailable</h1>
    <p>${html(message)}</p>
    <a href="/tmux/">Back to sessions</a>
  </main>
</body>
</html>`;
}

function page(defaultWorkingDirectory, csrfToken, version) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="csrf-token" content="${html(csrfToken)}">
  <link rel="icon" href="/tmux/assets/logo.svg" type="image/svg+xml">
  <title>Session inventory | psmux sessions</title>
  <style>
    :root {
      color-scheme: light dark;
      --background: hsl(220 18% 97%);
      --foreground: hsl(220 28% 15%);
      --surface: hsl(0 0% 100%);
      --border: hsl(220 12% 82%);
      --accent: hsl(215 75% 46%);
      --danger: hsl(3 72% 44%);
      --muted: hsl(220 10% 42%);
      font-family: system-ui, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --background: hsl(220 22% 11%);
        --foreground: hsl(220 16% 90%);
        --surface: hsl(220 20% 16%);
        --border: hsl(220 13% 30%);
        --accent: hsl(210 90% 67%);
        --danger: hsl(4 82% 68%);
        --muted: hsl(220 11% 68%);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--background);
      color: var(--foreground);
    }
    main {
      inline-size: min(72rem, calc(100% - 2rem));
      margin-inline: auto;
      padding-block: 2rem 4rem;
    }
    header, .toolbar, .actions {
      display: flex;
      align-items: center;
      gap: .75rem;
      flex-wrap: wrap;
    }
    header { justify-content: space-between; }
    h1 { margin-block: 0 .25rem; }
    p { line-height: 1.5; }
    a { color: var(--accent); }
    table {
      inline-size: 100%;
      margin-block-start: 1.5rem;
      table-layout: fixed;
      border-collapse: collapse;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    th, td {
      padding: .8rem;
      border-block-end: 1px solid var(--border);
      text-align: start;
      vertical-align: middle;
    }
    th:nth-child(1) { inline-size: 20%; }
    th:nth-child(2) { inline-size: 9rem; }
    th:nth-child(3) { inline-size: 24%; }
    th:nth-child(5) { inline-size: 4.5rem; }
    th[aria-label="Actions"], td[data-label="Actions"] { text-align: end; }
    th { font-size: .875rem; }
    .sort-link {
      display: inline-flex;
      align-items: center;
      gap: .35rem;
      min-block-size: auto;
      padding: 0;
      color: var(--accent);
      background: transparent;
      border: 0;
      border-radius: .2rem;
      white-space: nowrap;
    }
    .sort-link:hover .sort-label { text-decoration: underline; }
    .sort-link:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 3px;
    }
    .sort-indicator {
      display: inline-flex;
      flex-direction: column;
      gap: 1px;
      inline-size: .55rem;
      flex: none;
    }
    .sort-triangle {
      inline-size: 0;
      block-size: 0;
      border-inline: .275rem solid transparent;
      opacity: .32;
    }
    .sort-up { border-block-end: .35rem solid currentColor; }
    .sort-down { border-block-start: .35rem solid currentColor; }
    .sort-link[data-direction="asc"] .sort-up,
    .sort-link[data-direction="desc"] .sort-down {
      opacity: 1;
    }
    .sort-link[data-direction="asc"] .sort-down,
    .sort-link[data-direction="desc"] .sort-up {
      opacity: .12;
    }
    code { overflow-wrap: anywhere; }
    button, input, .button {
      min-block-size: 2.5rem;
      padding: .5rem .75rem;
      color: var(--foreground);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: .35rem;
      font: inherit;
    }
    button, .button { cursor: pointer; }
    .button { display: inline-flex; align-items: center; text-decoration: none; }
    .action-menu {
      inline-size: 2.5rem;
      min-inline-size: 2.5rem;
      padding-inline: .65rem;
      font-weight: 700;
      letter-spacing: .08em;
    }
    .copyable-value {
      display: inline-flex;
      align-items: center;
      gap: .4rem;
      max-inline-size: 100%;
    }
    .copyable-value code { min-inline-size: 0; }
    td[data-label="Command"] .copyable-value {
      inline-size: 100%;
      min-inline-size: 0;
    }
    td[data-label="Command"] .copyable-value code {
      display: block;
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .copy-button {
      min-block-size: 1.75rem;
      padding: .15rem .4rem;
      flex: none;
      font-size: .75rem;
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition: opacity 120ms ease;
    }
    .copy-button svg {
      display: block;
      inline-size: 1rem;
      block-size: 1rem;
      fill: none;
      stroke: currentColor;
      stroke-linecap: round;
      stroke-linejoin: round;
      stroke-width: 2;
    }
    .copyable-value:hover .copy-button,
    .copyable-value:focus-within .copy-button,
    .copyable-value.has-selection .copy-button {
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
    }
    .primary { color: white; background: var(--accent); border-color: var(--accent); }
    .danger { color: white; background: var(--danger); border-color: var(--danger); }
    button:disabled { cursor: wait; opacity: .65; }
    .muted { color: var(--muted); }
    .error { color: var(--danger); }
    .status { font-size: .875rem; font-weight: 650; }
    .filter {
      display: grid;
      gap: .35rem;
      inline-size: min(32rem, 100%);
      margin-block-start: 1.5rem;
    }
    .filter label { font-weight: 650; }
    .filter input { inline-size: 100%; }
    .field { display: grid; gap: .35rem; margin-block: 1rem; }
    .field input { inline-size: min(36rem, 100%); }
    dialog {
      inline-size: min(42rem, calc(100% - 2rem));
      color: var(--foreground);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: .5rem;
    }
    dialog::backdrop { background: hsl(220 20% 10% / .55); }
    dialog form { margin: 0; }
    dialog h2 { margin-block-start: 0; }
    .warning {
      padding: .75rem 1rem;
      background: var(--background);
      border-inline-start: .25rem solid var(--danger);
      border-radius: .25rem;
    }
    #manage-session-details {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1rem 1.5rem;
    }
    .session-detail { min-inline-size: 0; }
    dt { color: var(--muted); }
    dd { margin-inline-start: 0; }
    .empty {
      padding: 2rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: .5rem;
    }
    @media (max-width: 45rem) {
      table, tbody, tr, th, td { display: block; }
      thead { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
      tr {
        position: relative;
        padding: .75rem 4rem .75rem .75rem;
        border-block-end: 1px solid var(--border);
      }
      td {
        display: grid;
        grid-template-columns: 5.5rem minmax(0, 1fr);
        gap: .75rem;
        padding: .35rem 0;
        border: 0;
      }
      td::before { content: attr(data-label) ":"; font-weight: 650; }
      td[data-label="Actions"] {
        position: static;
        padding: 0;
      }
      td[data-label="Actions"]::before { content: none; }
      td[data-label="Actions"] .action-menu {
        position: absolute;
        inset-block-start: .75rem;
        inset-inline-end: .75rem;
      }
      td .copyable-value { justify-self: start; }
    }
    @media (max-width: 35rem) {
      #manage-session-details { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>psmux sessions</h1>
        <p class="muted">Long-run version ${html(version)}</p>
      </div>
      <div class="actions">
        <button id="refresh" type="button">Refresh</button>
        <button id="start-session" class="primary" type="button">Start session</button>
      </div>
    </header>
    <form id="session-filter-form" class="filter" role="search">
      <label for="session-filter">Filter sessions</label>
      <input id="session-filter" name="filter" type="search" autocomplete="off" placeholder="Session, path, or command">
    </form>
    <p id="status" class="muted" role="status" aria-live="polite">Loading sessions...</p>
    <h2>Sessions</h2>
    <p id="sessions-empty" class="empty" hidden>No user psmux sessions are running.</p>
    <table hidden>
      <thead><tr>
        ${sortableHeader("Session", "name")}
        ${sortableHeader("Activity", "startedAt", "descending")}
        ${sortableHeader("Path", "cwd")}
        ${sortableHeader("Command", "command")}
        <th scope="col" aria-label="Actions"></th>
      </tr></thead>
      <tbody id="session-rows"></tbody>
    </table>
    <h2>Completed sessions</h2>
    <p id="completed-sessions-empty" class="empty" hidden>No completed command output is retained.</p>
    <table hidden>
      <thead><tr>
        ${sortableHeader("Session", "name")}
        ${sortableHeader("Activity", "startedAt", "descending")}
        ${sortableHeader("Path", "cwd")}
        ${sortableHeader("Command", "command")}
        <th scope="col" aria-label="Actions"></th>
      </tr></thead>
      <tbody id="completed-session-rows"></tbody>
    </table>
    <h2>Long-run utilities</h2>
    <p id="utilities-empty" class="empty" hidden>No long-run utility sessions are running.</p>
    <table hidden>
      <thead><tr>
        ${sortableHeader("Session", "name")}
        ${sortableHeader("Activity", "startedAt", "descending")}
        ${sortableHeader("Path", "cwd")}
        ${sortableHeader("Command", "command")}
        <th scope="col" aria-label="Actions"></th>
      </tr></thead>
      <tbody id="utility-rows"></tbody>
    </table>
    <noscript><p class="error">This session inventory requires JavaScript.</p></noscript>
  </main>
  <dialog id="create-session-dialog" closedby="any" aria-labelledby="create-session-title">
    <form id="create-session-form" method="post" action="/tmux/api/sessions">
      <h2 id="create-session-title">Start session</h2>
      <label class="field">Name
        <input name="name" pattern="(?!\\.{1,2}$)[A-Za-z0-9_.-]+" maxlength="80" autocomplete="off" required>
      </label>
      <label class="field">Working directory
        <input name="cwd" value="${html(defaultWorkingDirectory)}" maxlength="1024" required>
      </label>
      <label class="field">Command (optional)
        <input name="command" maxlength="4096" autocomplete="off" placeholder="Start an interactive shell">
      </label>
      <div class="actions">
        <button class="primary" type="submit">Start session</button>
      </div>
    </form>
  </dialog>
  <dialog id="manage-session-dialog" closedby="any" aria-labelledby="manage-session-title">
    <h2 id="manage-session-title">Manage <code id="manage-session-name"></code></h2>
    <dl id="manage-session-details"></dl>
    <p>The psmux session continues running when its temporary web terminal is stopped.</p>
    <div class="actions">
      <button id="open-terminal" class="primary" type="button">Open web terminal</button>
      <button id="stop-terminal" type="button">Stop web terminal</button>
      <button id="kill-session" class="danger" type="button">Kill psmux session</button>
    </div>
  </dialog>
  <dialog id="kill-session-dialog" closedby="closerequest"
      aria-labelledby="kill-session-title" aria-describedby="kill-session-warning">
    <h2 id="kill-session-title">Kill psmux session?</h2>
    <p id="kill-session-warning" class="warning">
      This immediately stops <code id="kill-session-name"></code> and everything
      running inside it. This action cannot be undone.
    </p>
    <p id="kill-session-error" class="error" role="status" aria-live="polite" hidden></p>
    <div class="actions">
      <button id="cancel-kill-session" type="button" autofocus>Cancel</button>
      <button id="confirm-kill-session" class="danger" type="button">Kill session</button>
    </div>
  </dialog>
  <script src="/tmux/assets/app.js" defer></script>
</body>
</html>`;
}

function createGateway(config) {
  const bindHost = config.bindHost || "127.0.0.1";
  const gatewaySession = config.gatewaySession ||
    config.environment?.PSMUX_SESSION ||
    process.env.PSMUX_SESSION ||
    null;
  const terminals = new Map();
  const starting = new Map();
  const embedAuthorizations = new Map();
  const serverSockets = new Set();
  const csrfToken = crypto.randomBytes(24).toString("base64url");
  const terminalCapability = config.terminalCapability ||
    crypto.randomBytes(24).toString("base64url");
  const logPath = config.logPath || null;
  const completedArchiveRoot = config.completedArchiveRoot || null;
  let rejectedWebSockets = 0;
  let lastWebSocketRejectionLog = 0;

  function sessionHash(session) {
    return session
      ? crypto.createHash("sha256").update(session).digest("hex").slice(0, 16)
      : null;
  }

  function logEvent(event, details = {}, level = "info") {
    if (!logPath) return;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      component: "gateway",
      event,
      pid: process.pid,
    };
    for (const [name, value] of Object.entries(details)) {
      if (!/(token|capability|secret|password|command|environment|session)/i.test(name)) {
        entry[name] = value;
      }
    }
    if (details.session) {
      entry.sessionHash = sessionHash(details.session);
    }
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      if (fs.existsSync(logPath) && fs.statSync(logPath).size >= 5 * 1024 * 1024) {
        const archive = `${logPath}.1`;
        fs.rmSync(archive, { force: true });
        fs.renameSync(logPath, archive);
      }
      fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // Diagnostics must never affect gateway behavior.
    }
  }

  function logWebSocketRejection(reason, session) {
    rejectedWebSockets += 1;
    const now = Date.now();
    if (now - lastWebSocketRejectionLog < 10000) return false;
    logEvent("websocket-rejected", {
      reason,
      session,
      rejectionCount: rejectedWebSockets,
    }, "warning");
    rejectedWebSockets = 0;
    lastWebSocketRejectionLog = now;
    return true;
  }

  function terminalUrl(session) {
    return `/tmux/session/${encodeURIComponent(session)}/`;
  }

  function pruneEmbedAuthorizations() {
    const now = Date.now();
    for (const [token, authorization] of embedAuthorizations) {
      if (authorization.expiresAt <= now) {
        embedAuthorizations.delete(token);
      }
    }
    const maximum = config.maximumEmbedAuthorizations || 100;
    while (embedAuthorizations.size > maximum) {
      embedAuthorizations.delete(embedAuthorizations.keys().next().value);
    }
  }

  function cookieValue(req, name) {
    const prefix = `${name}=`;
    const value = String(req.headers.cookie || "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(prefix));
    return value ? value.slice(prefix.length) : null;
  }

  function embedAuthorization(req, url) {
    pruneEmbedAuthorizations();
    const token = url.searchParams.get("longRunFrame") ||
      cookieValue(req, "long_run_frame");
    if (!token) return null;
    const authorization = embedAuthorizations.get(token);
    if (!authorization ||
        !embedAuthorizationAllows(req, url, authorization)) {
      return null;
    }
    return { token, ...authorization };
  }

  function validateEmbedTarget(value) {
    const target = String(value || "/tmux/");
    let url;
    try {
      url = new URL(target, "http://long-run.invalid");
    } catch {
      return null;
    }
    if (url.origin !== "http://long-run.invalid" ||
        url.search || url.hash ||
        (url.pathname !== "/tmux/" && !parseSessionPath(url.pathname))) {
      return null;
    }
    return url.pathname;
  }

  function embedAuthorizationAllows(req, url, authorization) {
    if (url.pathname.startsWith("/tmux/assets/")) {
      return req.method === "GET" || req.method === "HEAD";
    }
    if (authorization.target === "/tmux/") {
      return url.pathname === "/tmux" || url.pathname.startsWith("/tmux/");
    }
    const targetRoute = parseSessionPath(authorization.target);
    const requestRoute = parseSessionPath(url.pathname);
    if (targetRoute && requestRoute &&
        targetRoute.session === requestRoute.session) {
      return true;
    }
    const encodedSession = encodeURIComponent(targetRoute?.session || "");
    return url.pathname === `/tmux/api/sessions/${encodedSession}` &&
      (req.method === "GET" || req.method === "HEAD");
  }

  function capabilityMatches(value) {
    const actual = Buffer.from(String(value || ""));
    const expected = Buffer.from(terminalCapability);
    return actual.length === expected.length &&
      crypto.timingSafeEqual(actual, expected);
  }

  function hasRootGatewayCapability(req, url) {
    if (capabilityMatches(url.searchParams.get("longRunCapability")) ||
        capabilityMatches(url.searchParams.get("accessToken")) ||
        capabilityMatches(req.headers["x-long-run-capability"])) {
      return true;
    }
    return String(req.headers.cookie || "")
      .split(";")
      .map((value) => value.trim())
      .some((value) => {
        const [name, capability] = value.split("=", 2);
        return name === "long_run_gateway" && capabilityMatches(capability);
      });
  }

  function hasGatewayCapability(req, url) {
    return Boolean(embedAuthorization(req, url)) ||
      hasRootGatewayCapability(req, url);
  }

  function trustedWebSocketOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) {
      return true;
    }
    const forwardedHost = String(req.headers["x-forwarded-host"] || "")
      .split(",")[0]
      .trim();
    const host = forwardedHost || req.headers.host;
    const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim();
    const forwardedOriginProtocol = forwardedProto === "wss"
      ? "https"
      : forwardedProto === "ws"
        ? "http"
        : forwardedProto;
    const protocol = forwardedOriginProtocol ||
      (req.socket.encrypted ? "https" : "http");
    if (origin === `${protocol}://${host}`) {
      return true;
    }
    try {
      const metadata = JSON.parse(fs.readFileSync(
        path.join(config.stateDirectory, "gateway.json"),
        "utf8",
      ));
      return Boolean(metadata.url) && origin === new URL(metadata.url).origin;
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error(`Could not read the gateway public URL: ${error.message}`);
      }
      return false;
    }
  }

  function redirectLegacyCapability(res, url) {
    const cleanUrl = new URL(url);
    const capability = cleanUrl.searchParams.get("accessToken");
    cleanUrl.searchParams.delete("accessToken");
    cleanUrl.searchParams.set("longRunCapability", capability);
    res.writeHead(302, {
      Location: `${cleanUrl.pathname}${cleanUrl.search}`,
      "Cache-Control": "no-store",
    });
    res.end();
  }

  function setGatewayCookie(req, res, url) {
    const secure = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim() === "https";
    const cleanUrl = new URL(url);
    cleanUrl.searchParams.delete("longRunCapability");
    res.writeHead(302, {
      Location: `${cleanUrl.pathname}${cleanUrl.search}`,
      "Cache-Control": "no-store",
      "Set-Cookie": `long_run_gateway=${terminalCapability}; Path=/tmux/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`,
    });
    res.end();
  }

  function setEmbedCookie(req, res, url, authorization) {
    const secure = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim() === "https";
    const cleanUrl = new URL(url);
    cleanUrl.searchParams.delete("longRunFrame");
    const cookieAttributes = secure
      ? "SameSite=None; Secure; Partitioned"
      : "SameSite=Lax";
    res.writeHead(302, {
      Location: `${cleanUrl.pathname}${cleanUrl.search}`,
      "Cache-Control": "no-store",
      "Set-Cookie": `long_run_frame=${authorization.token}; Path=/tmux/; HttpOnly; Max-Age=${Math.max(0, Math.ceil((authorization.expiresAt - Date.now()) / 1000))}; ${cookieAttributes}`,
    });
    res.end();
  }

  function scheduleTerminalStop(terminal) {
    clearTimeout(terminal.disconnectTimer);
    terminal.disconnectTimer = setTimeout(() => {
      if (terminal.connections.size === 0) {
        stopTerminal(terminal.session, terminal);
      }
    }, (config.terminalDisconnectIdleSeconds || 2) * 1000);
    terminal.disconnectTimer.unref();
  }

  function createTerminalProxy() {
    return createProxyMiddleware({
      target: `http://${bindHost}:1`,
      router(req) {
        return `http://${bindHost}:${req.longRunTerminalPort}`;
      },
      // WebSocket upgrades are dispatched by the gateway's single upgrade
      // handler. Enabling HPM's automatic subscription would leave each
      // per-terminal proxy registered on the server after ttyd exits.
      ws: false,
      changeOrigin: true,
      xfwd: true,
      selfHandleResponse: true,
      logger: {
        info() {},
        warn() {},
        // The explicit proxy error handler below logs a sanitized classification.
        error() {},
      },
      on: {
        proxyRes: responseInterceptor(async (responseBuffer, proxyRes, req, res) => {
          const frameOrigin = req.longRunFrameOrigin || null;
          const policy = String(proxyRes.headers["content-security-policy"] || "")
            .split(";")
            .map((directive) => directive.trim())
            .filter((directive) => directive &&
              !directive.toLowerCase().startsWith("frame-ancestors "))
            .join("; ");
          proxyRes.headers["content-security-policy"] =
            `${policy}${policy ? "; " : ""}frame-ancestors ${frameOrigin || "'none'"}`;
          if (frameOrigin) {
            delete proxyRes.headers["x-frame-options"];
          } else {
            proxyRes.headers["x-frame-options"] = "DENY";
          }
          proxyRes.headers["referrer-policy"] = "no-referrer";
          if (!String(proxyRes.headers["content-type"] || "").includes("text/html")) {
            return responseBuffer;
          }
          res.setHeader("Cache-Control", "no-store");
          const fontMarkup = config.terminalFontPath
            ? `<link rel="preload" href="/tmux/assets/terminal-font.ttf" as="font" type="font/ttf" crossorigin>
<style>@font-face{font-family:"Long Run Nerd Font";src:url("/tmux/assets/terminal-font.ttf") format("truetype");font-display:block}</style>`
            : "";
          const terminalPage = responseBuffer.toString("utf8").replace(
            /<link\b[^>]*\brel=["'][^"']*\bicon\b[^"']*["'][^>]*>/gi,
            "",
          );
          return terminalPage.replace(
            "</head>",
            `<link rel="icon" href="/tmux/assets/logo.svg" type="image/svg+xml"><style>#terminal-container .xterm .xterm-viewport{overflow-y:auto}</style>${fontMarkup}${terminalLifecycleMarkup(req.longRunSessionId)}</head>`,
          );
        }),
        error(error, req, res) {
          const expectedDisconnect = isExpectedProxyDisconnect(error);
          const errorCode = error?.code || error?.name || "UNKNOWN";
          const session = parseSessionPath(req?.url || "")?.session || null;
          logEvent(
            expectedDisconnect
              ? "terminal-proxy-disconnected"
              : "terminal-proxy-error",
            { session, errorCode },
            expectedDisconnect ? "debug" : "error",
          );
          if (!expectedDisconnect) {
            console.error(`Terminal proxy error (${errorCode}).`);
          }
          if (expectedDisconnect) {
            if (res && typeof res.destroy === "function") {
              res.destroy();
            }
          } else if (res && typeof res.setHeader === "function" && !res.headersSent) {
            sendText(res, 502, "The web terminal proxy failed.");
          } else if (res && typeof res.destroy === "function") {
            res.destroy();
          }
        },
      },
    });
  }
  const terminalProxy = createTerminalProxy();

  function completedArchives() {
    if (!completedArchiveRoot) return [];
    let directories;
    try {
      directories = fs.readdirSync(completedArchiveRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return directories.flatMap((directory) => {
      if (!directory.isDirectory() || !/^[a-f0-9]{32}$/i.test(directory.name)) return [];
      try {
        const manifest = JSON.parse(fs.readFileSync(
          path.join(completedArchiveRoot, directory.name, "manifest.json"), "utf8",
        ));
        if (manifest.archiveId !== directory.name ||
            !isValidSessionName(manifest.session) ||
            !(Date.parse(manifest.expiresAt) > Date.now()) ||
            !fs.statSync(path.join(completedArchiveRoot, directory.name, "transcript.log")).isFile()) {
          return [];
        }
        return [manifest];
      } catch {
        // Archives can expire or be replaced while the inventory is read.
        return [];
      }
    });
  }

  function completedCommand(manifest) {
    if (!Array.isArray(manifest.commands)) return "Completed command output";
    const commands = manifest.commands.filter((command) => typeof command === "string");
    if (commands.length === 0) return "Completed command output";
    if (commands.length === 1) return commands[0];
    return commands
      .map((command, index) => `Pane ${index + 1}:\n${command}`)
      .join("\n\n");
  }

  async function completedSessionAction(action, sessionInfo, expectedPsmuxId = null) {
    const args = [
      "-Action", action,
      "-ArchiveRoot", completedArchiveRoot,
      "-ArchiveId", sessionInfo.archiveId,
      "-PsmuxPath", commandSpec(config.psmux).file,
    ];
    if (expectedPsmuxId) args.push("-ExpectedPsmuxId", expectedPsmuxId);
    const { stdout } = await runCommand(config.completedSessionCommand, args, {
      env: withoutPsmuxSessionEnvironment(config.environment || process.env),
      timeout: 60000,
    });
    return stdout.trim() ? JSON.parse(stdout) : null;
  }

  async function listSessions() {
    let stdout;
    try {
      ({ stdout } = await runCommand(config.psmux, [
        "list-sessions",
        "-F",
        [
          "#{session_name}",
          "#{session_created}",
          "#{session_attached}",
          "#{session_id}",
          "#{@long-run-state}",
          "#{@long-run-completed-at}",
          "#{@long-run-expires-at}",
          "#{@long-run-exit-code}",
        ].join("|"),
      ]));
    } catch (error) {
      if (error.code !== 1) throw error;
      stdout = "";
    }
    let paneOutput = "";
    try {
      ({ stdout: paneOutput } = await runCommand(config.psmux, [
        "list-panes",
        "-a",
        "-F",
        "#{session_name}|#{pane_current_path}|#{pane_current_command}|#{pane_pid}|#{pane_width}|#{pane_height}|#{history_size}|#{history_limit}|#{pane_dead}|#{pane_dead_status}",
      ]));
    } catch (error) {
      if (error.code !== 1) throw error;
    }
    const panes = new Map();
    for (const line of paneOutput.split(/\r?\n/).filter(Boolean)) {
      const [
        name,
        cwd,
        command,
        pid,
        width,
        height,
        historySize,
        historyLimit,
        dead,
        deadStatus,
      ] = line.split("|");
      if (!panes.has(name)) {
        const paneDead = dead === "1";
        panes.set(name, {
          cwd: cwd || null,
          command: command || null,
          panePid: asInteger(pid),
          paneWidth: asInteger(width),
          paneHeight: asInteger(height),
          historySize: asInteger(historySize),
          historyLimit: asInteger(historyLimit),
          paneDead,
          paneExitStatus: paneDead ? asInteger(deadStatus) : null,
        });
      }
    }
    const sessions = stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [
          name,
          created,
          attached,
          id,
          state,
          completedAt,
          expiresAt,
          retainedExitCode,
        ] = line.split("|");
        const pane = panes.get(name) || {};
        const encoded = encodeURIComponent(name);
        const completed = state === "completed";
        return {
          name,
          id: id || null,
          startedAt: completed && completedAt
            ? completedAt
            : asDate(created)?.toISOString() || null,
          attachedClients: Number(attached) || 0,
          webTerminalActive: terminals.has(name),
          utility: name.startsWith("long-run-util-"),
          killable: name !== gatewaySession,
          state: completed ? "completed" : "running",
          completed,
          completedAt: completedAt || null,
          expiresAt: expiresAt || null,
          exitCode: completed && retainedExitCode !== ""
            ? Number(retainedExitCode)
            : null,
          cwd: pane.cwd || null,
          command: completed
            ? "Completed command output"
            : pane.command || null,
          panePid: pane.panePid ?? null,
          paneWidth: pane.paneWidth ?? null,
          paneHeight: pane.paneHeight ?? null,
          historySize: pane.historySize ?? null,
          historyLimit: pane.historyLimit ?? null,
          paneDead: pane.paneDead ?? null,
          paneExitStatus: pane.paneExitStatus ?? null,
          links: {
            self: `/tmux/api/sessions/${encoded}`,
            terminalApi: `/tmux/api/sessions/${encoded}/terminal`,
            terminal: terminalUrl(name),
          },
        };
      });
    for (const archive of completedArchives()) {
      const index = sessions.findIndex((session) => session.name === archive.session);
      const live = index >= 0 ? sessions[index] : null;
      if (live && (!archive.psmuxId || live.id !== archive.psmuxId ||
          !live.completed)) continue;
      const encoded = encodeURIComponent(archive.session);
      const session = {
        ...live,
        name: archive.session,
        id: `archive-${archive.archiveId}`,
        archiveId: archive.archiveId,
        psmuxId: live?.id || null,
        startedAt: archive.completedAt,
        attachedClients: live?.attachedClients || 0,
        webTerminalActive: terminals.has(archive.session),
        utility: false,
        killable: true,
        state: "completed",
        completed: true,
        completedAt: archive.completedAt,
        expiresAt: archive.expiresAt,
        exitCode: archive.exitCode,
        cwd: archive.workingDirectory || live?.cwd || null,
        command: completedCommand(archive),
        links: {
          self: `/tmux/api/sessions/${encoded}`,
          terminalApi: `/tmux/api/sessions/${encoded}/terminal`,
          terminal: terminalUrl(archive.session),
        },
      };
      if (index >= 0) sessions[index] = session;
      else sessions.push(session);
    }
    return sessions;
  }

  async function getSession(session) {
    return (await listSessions()).find((item) => item.name === session) || null;
  }

  function stopTerminal(session, expectedTerminal = null) {
    const terminal = terminals.get(session);
    if (!terminal || (expectedTerminal && terminal !== expectedTerminal)) {
      return false;
    }
    if (terminal.stopping) {
      return true;
    }
    terminal.stopping = true;
    logEvent("terminal-stop-requested", { session, terminalPid: terminal.process.pid });
    clearTimeout(terminal.startupTimer);
    clearTimeout(terminal.disconnectTimer);
    if (terminal.process.exitCode === null) {
      terminal.process.kill();
    }
    return true;
  }

  async function startTerminal(session, knownSessionInfo = null) {
    const sessionInfo = knownSessionInfo || await getSession(session);
    if (!sessionInfo) {
      const error = new Error(`The psmux session '${session}' does not exist.`);
      error.statusCode = 404;
      throw error;
    }
    const port = await getFreePort(bindHost);
    const basePath = `/tmux/session/${session}`;
    const logPath = path.join(config.stateDirectory, "terminals");
    fs.mkdirSync(logPath, { recursive: true });
    let stdoutFd;
    let stderrFd;
    let child;
    let viewerPsmuxId = null;
    try {
      if (sessionInfo.archiveId) {
        ({ psmuxId: viewerPsmuxId } = await completedSessionAction("Open", sessionInfo));
      }
      stdoutFd = fs.openSync(path.join(logPath, `${session}.out.log`), "a");
      stderrFd = fs.openSync(path.join(logPath, `${session}.err.log`), "a");
      child = spawnCommand(config.ttyd, [
        "-W",
        "-t",
        "disableLeaveAlert=true",
        "-t",
        `fontFamily=${config.terminalFontFamily || terminalFontFamily}`,
        "-i",
        bindHost,
        "-p",
        String(port),
        "-b",
        basePath,
        commandSpec(config.psmux).file,
        ...(commandSpec(config.psmux).args || []),
        "attach-session",
        ...(sessionInfo.completed ? ["-r"] : []),
        "-t",
        viewerPsmuxId || sessionInfo.id,
      ], {
        env: psmuxAttachEnvironment(config.environment || process.env),
        stdio: ["ignore", stdoutFd, stderrFd],
      });
    } catch (error) {
      if (viewerPsmuxId) {
        await completedSessionAction("Release", sessionInfo, viewerPsmuxId);
      }
      throw error;
    } finally {
      if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
      if (stderrFd !== undefined) fs.closeSync(stderrFd);
    }
    logEvent("terminal-starting", {
      session,
      terminalPid: child.pid,
      port,
      terminalLogDirectory: logPath,
    });

    const terminal = {
      session,
      sessionId: sessionInfo.id,
      port,
      process: child,
      connections: new Set(),
      lastUsedAt: new Date(),
      startupTimer: null,
      disconnectTimer: null,
      stopping: false,
      exitPromise: null,
      finishExit: null,
    };
    terminal.exitPromise = new Promise((resolve) => {
      terminal.finishExit = resolve;
    });
    terminals.set(session, terminal);
    let finishing = false;
    async function finishTerminal() {
      if (finishing) return;
      finishing = true;
      terminal.stopping = true;
      clearTimeout(terminal.startupTimer);
      clearTimeout(terminal.disconnectTimer);
      try {
        if (viewerPsmuxId) {
          await completedSessionAction("Release", sessionInfo, viewerPsmuxId);
        }
      } catch (error) {
        logEvent("completed-viewer-release-failed", { session, errorType: error.name }, "warning");
      }
      if (terminals.get(session) === terminal) {
        terminals.delete(session);
      }
      terminal.finishExit();
    }
    child.once("exit", (code, signal) => {
      logEvent("terminal-exited", { session, exitCode: code, signal });
      void finishTerminal();
    });
    child.once("error", (error) => {
      logEvent("terminal-error", {
        session,
        errorType: error.name,
        errorCode: error.code || null,
      }, "error");
      void finishTerminal();
    });

    try {
      await waitForPort(bindHost, port, child, config.ttydStartupTimeoutMs || 10000);
    } catch (error) {
      stopTerminal(session);
      throw error;
    }

    terminal.startupTimer = setTimeout(() => {
      if (terminal.connections.size === 0) {
        stopTerminal(session, terminal);
      }
    }, (config.terminalStartupIdleSeconds || 120) * 1000);
    terminal.startupTimer.unref();
    return terminal;
  }

  async function ensureTerminal(session) {
    while (true) {
      const sessionInfo = await getSession(session);
      if (!sessionInfo) {
        const error = new Error(`The psmux session '${session}' does not exist.`);
        error.statusCode = 404;
        throw error;
      }
      const pending = starting.get(session);
      if (pending) {
        if (pending.sessionId === sessionInfo.id) {
          return pending.promise;
        }
        try {
          await pending.promise;
        } catch {
          // The replacement session still needs its own terminal.
        }
        continue;
      }
      const existing = terminals.get(session);
      if (existing) {
        if (existing.stopping) {
          await existing.exitPromise;
          continue;
        }
        if (
          existing.sessionId === sessionInfo.id
          && existing.process.exitCode === null
        ) {
          existing.lastUsedAt = new Date();
          return existing;
        }
        stopTerminal(session, existing);
        await existing.exitPromise;
        continue;
      }
      const entry = {
        sessionId: sessionInfo.id,
        promise: null,
      };
      entry.promise = startTerminal(session, sessionInfo).finally(() => {
        if (starting.get(session) === entry) {
          starting.delete(session);
        }
      });
      starting.set(session, entry);
      return entry.promise;
    }
  }

  function requireCsrf(req) {
    if (req.headers["x-long-run-csrf"] !== csrfToken) {
      const error = new Error("The management request was rejected.");
      error.statusCode = 403;
      throw error;
    }
  }

  function decodeSession(value) {
    let session;
    try {
      session = decodeURIComponent(value);
    } catch {
      session = "";
    }
    if (!isValidSessionName(session)) {
      const error = new Error("Invalid session name.");
      error.statusCode = 400;
      throw error;
    }
    return session;
  }

  async function createSession(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      const error = new Error("The request body must be a JSON object.");
      error.statusCode = 400;
      throw error;
    }
    const requestedName = String(body.name || "").trim();
    const cwd = String(body.cwd || config.defaultWorkingDirectory || "").trim();
    const command = String(body.command || "").trim();
    if (!requestedName) {
      const error = new Error("A session name is required.");
      error.statusCode = 400;
      throw error;
    }
    if (requestedName.length > 80 || !isValidSessionName(requestedName)) {
      const error = new Error("Session names may contain only letters, numbers, dots, underscores, and dashes, and may not be '.' or '..'.");
      error.statusCode = 400;
      throw error;
    }
    if (!cwd || cwd.length > 1024) {
      const error = new Error("A valid working directory is required.");
      error.statusCode = 400;
      throw error;
    }
    let directory;
    try {
      directory = fs.statSync(cwd);
    } catch {
      directory = null;
    }
    if (!directory?.isDirectory()) {
      const error = new Error(`The working directory '${cwd}' does not exist.`);
      error.statusCode = 400;
      throw error;
    }
    if (command.length > 4096 || command.includes("\0")) {
      const error = new Error("The command is invalid or too long.");
      error.statusCode = 400;
      throw error;
    }
    const existing = await listSessions();
    const name = requestedName;
    if (existing.some((session) => session.name === name)) {
      const error = new Error(`The psmux session '${name}' already exists.`);
      error.statusCode = 409;
      throw error;
    }

    const shell = commandSpec(config.shell);
    const shellName = path.basename(shell.file, path.extname(shell.file)).toLowerCase();
    const shellArgs = [...(shell.args || [])];
    if (shellName === "cmd") {
      shellArgs.push("/d", "/k");
      if (command) shellArgs.push(command);
    } else {
      shellArgs.push("-NoLogo", "-NoExit");
      if (command) shellArgs.push("-Command", command);
    }
    try {
      await runCommand(config.psmux, [
        "new-session",
        "-d",
        "-s",
        name,
        "-c",
        cwd,
        "--",
        shell.file,
        ...shellArgs,
      ], {
        env: withoutPsmuxSessionEnvironment(config.environment || process.env),
      });
    } catch (error) {
      if (error.code === 1) {
        const conflict = new Error(`The psmux session '${name}' already exists.`);
        conflict.statusCode = 409;
        throw conflict;
      }
      throw error;
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      const created = await getSession(name);
      if (created) {
        logEvent("session-created", { session: name, sessionId: created.id });
        return created;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`The psmux session '${name}' was created but could not be read.`);
  }

  async function handleApi(req, res, url) {
    if (url.pathname === "/tmux/api/embed-authorizations") {
      if (!hasRootGatewayCapability(req, url)) {
        sendJson(res, 403, {
          error: "The full gateway capability is required to authorize embedding.",
        });
        return true;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed." }, { Allow: "POST" });
        return true;
      }
      requireCsrf(req);
      const request = await readJson(req);
      const origin = normalizedHttpOrigin(request.origin);
      if (!origin) {
        const error = new Error("A normalized HTTP or HTTPS origin is required.");
        error.statusCode = 400;
        throw error;
      }
      const target = validateEmbedTarget(request.target);
      if (!target) {
        const error = new Error("The embed target must be a long-run inventory or session path.");
        error.statusCode = 400;
        throw error;
      }
      const token = crypto.randomBytes(32).toString("base64url");
      const expiresAt = Date.now() +
        (config.embedAuthorizationSeconds || 30 * 24 * 60 * 60) * 1000;
      embedAuthorizations.set(token, { origin, target, expiresAt });
      pruneEmbedAuthorizations();
      const frameUrl = new URL(target, "http://long-run.invalid");
      frameUrl.searchParams.set("longRunFrame", token);
      sendJson(res, 201, {
        url: `${frameUrl.pathname}${frameUrl.search}`,
        expiresAt: new Date(expiresAt).toISOString(),
      });
      return true;
    }
    if (url.pathname === "/tmux/api/sessions") {
      if (req.method === "GET" || req.method === "HEAD") {
        sendJson(res, 200, { sessions: await listSessions() });
        return true;
      }
      if (req.method === "POST") {
        requireCsrf(req);
        const session = await createSession(await readJson(req));
        sendJson(res, 201, session, { Location: session.links.self });
        return true;
      }
      sendJson(res, 405, { error: "Method not allowed." }, {
        Allow: "GET, HEAD, POST",
      });
      return true;
    }
    const match = /^\/tmux\/api\/sessions\/([^/]+)(\/terminal)?$/.exec(url.pathname);
    if (!match) return false;
    const session = decodeSession(match[1]);
    if (match[2]) {
      if (!["POST", "DELETE"].includes(req.method)) {
        sendJson(res, 405, { error: "Method not allowed." }, {
          Allow: "POST, DELETE",
        });
        return true;
      }
      requireCsrf(req);
      if (!(await getSession(session))) {
        const error = new Error(`The psmux session '${session}' does not exist.`);
        error.statusCode = 404;
        throw error;
      }
      if (req.method === "POST") {
        await ensureTerminal(session);
        sendJson(res, 200, {
          url: terminalUrl(session),
        });
        return true;
      }
      stopTerminal(session);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const item = await getSession(session);
      if (!item) {
        sendJson(res, 404, { error: `The psmux session '${session}' does not exist.` });
      } else {
        sendJson(res, 200, item);
      }
      return true;
    }
    if (req.method === "DELETE") {
      requireCsrf(req);
      if (session === gatewaySession) {
        const error = new Error("The gateway cannot kill its own psmux session.");
        error.statusCode = 409;
        throw error;
      }
      const expectedId = url.searchParams.get("sessionId");
      if (!expectedId) {
        const error = new Error("The session ID is required.");
        error.statusCode = 428;
        throw error;
      }
      const current = await getSession(session);
      if (!current) {
        const error = new Error(`The psmux session '${session}' does not exist.`);
        error.statusCode = 404;
        throw error;
      }
      if (current.id !== expectedId) {
        const error = new Error(
          `The psmux session '${session}' was replaced; refresh before retrying.`,
        );
        error.statusCode = 409;
        throw error;
      }
      stopTerminal(session);
      if (current.archiveId) {
        await completedSessionAction("Delete", current);
      } else {
        try {
          await runCommand(config.psmux, ["kill-session", "-t", current.id]);
        } catch (error) {
          if (error.code !== 1) throw error;
        }
      }
      logEvent("session-killed", { session, sessionId: current.id });
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    sendJson(res, 405, { error: "Method not allowed." }, {
      Allow: "GET, HEAD, DELETE",
    });
    return true;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      if (url.pathname === "/healthz") {
        if (!hasGatewayCapability(req, url)) {
          sendText(res, 403, "A valid gateway capability is required.");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ status: "ok", terminals: terminals.size }));
        return;
      }
      if (url.pathname === "/") {
        redirect(res, "/tmux/");
        return;
      }
      if (url.pathname === "/tmux/embed/status" && req.method === "GET") {
        const origin = req.headers.origin;
        const approval = !url.search && embedAuthorization(req, url);
        const expiresAt = approval && approval.target === "/tmux/" && approval.origin === origin
          ? approval.expiresAt
          : null;
        if (!expiresAt) {
          sendText(res, 403, "Embedding approval is required.");
          return;
        }
        res.writeHead(200, {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Credentials": "true",
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
          Vary: "Origin",
        });
        res.end(JSON.stringify({ expiresAt }));
        return;
      }
      if (url.pathname === "/tmux" || url.pathname.startsWith("/tmux/")) {
        const frameAuthorization = embedAuthorization(req, url);
        res.longRunFrameOrigin = frameAuthorization?.origin || null;
        if (!hasGatewayCapability(req, url)) {
          sendText(res, 403, "A valid gateway capability is required.");
          return;
        }
        if (url.searchParams.has("accessToken")) {
          redirectLegacyCapability(res, url);
          return;
        }
        if (url.searchParams.has("longRunCapability")) {
          setGatewayCookie(req, res, url);
          return;
        }
        if (url.searchParams.has("longRunFrame")) {
          setEmbedCookie(req, res, url, frameAuthorization);
          return;
        }
      }
      if (url.pathname === "/tmux/assets/logo.svg") {
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(logo);
        return;
      }
      if (url.pathname === "/tmux/assets/app.js") {
        sendFile(res, path.join(__dirname, "app.js"), "text/javascript; charset=utf-8");
        return;
      }
      if (url.pathname === "/tmux/assets/embed-authorize.js") {
        sendFile(
          res,
          path.join(__dirname, "embed-authorize.js"),
          "text/javascript; charset=utf-8",
        );
        return;
      }
      if (url.pathname === "/tmux/assets/terminal-font.ttf") {
        if (!config.terminalFontPath) {
          sendText(res, 404, "No terminal web font is configured.");
          return;
        }
        sendFile(res, config.terminalFontPath, "font/ttf");
        return;
      }
      if (await handleApi(req, res, url)) {
        return;
      }
      if (url.pathname === "/tmux/embed/authorize") {
        res.longRunFrameOrigin = null;
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendText(res, 405, "Method not allowed.");
          return;
        }
        const target = validateEmbedTarget(url.searchParams.get("target"));
        if (!target) {
          sendText(res, 400, "The embed target is invalid.");
          return;
        }
        sendHtml(res, 200, embedAuthorizationPage(csrfToken, target));
        return;
      }
      if (url.pathname === "/tmux" || url.pathname === "/tmux/") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendText(res, 405, "Method not allowed.");
          return;
        }
        sendHtml(res, 200, page(
          config.defaultWorkingDirectory || process.cwd(),
          csrfToken,
          config.version || "unknown",
        ));
        return;
      }
      const route = parseSessionPath(url.pathname);
      if (!route) {
        sendText(res, 404, "Not found.");
        return;
      }
      if (route.suffix === "") {
        redirect(
          res,
          `/tmux/session/${encodeURIComponent(route.session)}/${url.search}`,
        );
        return;
      }
      const terminal = await ensureTerminal(route.session);
      terminal.lastUsedAt = new Date();
      req.longRunTerminalPort = terminal.port;
      req.longRunSessionId = terminal.sessionId;
      req.longRunFrameOrigin = res.longRunFrameOrigin;
      res.setHeader(
        "Content-Security-Policy",
        `frame-ancestors ${res.longRunFrameOrigin || "'none'"}`,
      );
      res.setHeader("Referrer-Policy", "no-referrer");
      if (res.longRunFrameOrigin) {
        res.removeHeader("X-Frame-Options");
      } else {
        res.setHeader("X-Frame-Options", "DENY");
      }
      terminalProxy(req, res, (error) => {
        if (error) {
          sendText(res, 502, "The web terminal proxy failed.");
        }
      });
    } catch (error) {
      if (!error.statusCode || error.statusCode >= 500) {
        console.error(error);
      }
      if (String(req.url || "").startsWith("/tmux/api/")) {
        sendJson(res, error.statusCode || 500, {
          error: error.message || "Internal server error.",
        });
      } else if (
        error.statusCode === 404
        && String(req.url || "").startsWith("/tmux/session/")
      ) {
        sendHtml(res, 404, missingSessionPage(
          error.message || "The psmux session no longer exists.",
        ));
      } else {
        sendText(res, error.statusCode || 500, error.message || "Internal server error.");
      }
    }
  });

  server.on("connection", (socket) => {
    serverSockets.add(socket);
    socket.once("close", () => serverSockets.delete(socket));
  });

  server.on("upgrade", async (req, socket, head) => {
    let terminal = null;
    let clientClosed = false;
    let embedExpiryTimer = null;
    socket.once("close", () => {
      clientClosed = true;
      clearTimeout(embedExpiryTimer);
      if (!terminal) {
        return;
      }
      terminal.connections.delete(socket);
      if (terminal.connections.size === 0) {
        scheduleTerminalStop(terminal);
      }
    });
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const route = parseSessionPath(url.pathname);
      const frameAuthorization = embedAuthorization(req, url);
      const rejection = !route
        ? "invalid route"
        : route.suffix === ""
          ? "missing terminal path suffix"
          : !trustedWebSocketOrigin(req)
            ? "untrusted origin"
            : !hasGatewayCapability(req, url)
              ? "missing capability"
              : null;
      if (rejection) {
        if (logWebSocketRejection(rejection, route?.session || null)) {
          console.error(`Rejected WebSocket upgrade: ${rejection}.`);
        }
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      terminal = await ensureTerminal(route.session);
      terminal.lastUsedAt = new Date();
      if (clientClosed || socket.destroyed) {
        scheduleTerminalStop(terminal);
        return;
      }
      terminal.connections.add(socket);
      if (frameAuthorization) {
        const expire = () => {
          const remaining = frameAuthorization.expiresAt - Date.now();
          if (remaining <= 0) {
            socket.destroy();
            return;
          }
          embedExpiryTimer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
          embedExpiryTimer.unref();
        };
        expire();
      }
      logEvent("websocket-accepted", {
        session: route.session,
        connections: terminal.connections.size,
      });
      clearTimeout(terminal.startupTimer);
      clearTimeout(terminal.disconnectTimer);
      req.longRunTerminalPort = terminal.port;
      req.longRunFrameOrigin = frameAuthorization?.origin || null;
      terminalProxy.upgrade(req, socket, head);
    } catch (error) {
      logEvent("websocket-failed", {
        errorType: error.name,
        errorCode: error.code || null,
      }, "error");
      console.error(`WebSocket upgrade failed: ${error.message}`);
      socket.destroy();
    }
  });

  async function close() {
    if (rejectedWebSockets > 0) {
      logEvent("websocket-rejected", {
        rejectionCount: rejectedWebSockets,
      }, "warning");
      rejectedWebSockets = 0;
    }
    logEvent("stopping", { activeTerminals: terminals.size });
    const exiting = [...terminals.values()].map((terminal) => terminal.exitPromise);
    for (const session of [...terminals.keys()]) {
      stopTerminal(session);
    }
    await Promise.all(exiting);
    for (const socket of serverSockets) {
      socket.destroy();
    }
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    logEvent("stopped");
  }

  return {
    server,
    terminals,
    csrfToken,
    terminalCapability,
    close,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, bindHost, () => {
          server.off("error", reject);
          logEvent("started", { port: server.address().port });
          resolve(server.address());
        });
      });
    },
  };
}

async function main() {
  const configPath = process.argv[2];
  if (!configPath) {
    throw new Error("Usage: node server.js <config.json>");
  }
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const gateway = createGateway(config);
  const address = await gateway.listen();
  console.log(`Long-run mux gateway listening on http://${address.address}:${address.port}/tmux/`);
  const shutdown = async () => {
    await gateway.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

module.exports = {
  createGateway,
  isExpectedProxyDisconnect,
  parseSessionPath,
  psmuxAttachEnvironment,
  withoutPsmuxSessionEnvironment,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
