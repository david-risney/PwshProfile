---
name: long-run
description: "Route synchronous Copilot PowerShell calls transparently through attached psmux sessions, or start persistent named shells in the chat cwd. A shared authenticated dev tunnel provides an on-demand ttyd proxy and inventory for all named psmux sessions. Use when asked to run a long command, open a persistent shell, or provide remote terminal access."
---

# Long Run

The plugin contributes a `preToolUse` hook for the Copilot `powershell` tool.
Eligible synchronous commands are rewritten to:

1. Save the original command verbatim in a temporary `.ps1` file.
2. Start a named psmux session **without `-d`**.
3. Keep Copilot attached to that client until the command exits.
4. Preserve the hook payload's working directory and the caller's complete
   process environment.
5. Return the real child exit code to the PowerShell tool.
6. Forward terminal input and attempt to forward `Ctrl+C` through the attached
   psmux client.
7. Remove the original psmux session, wrapper scripts, environment snapshot,
   result file, and hook-created command file afterward.

Command-only sessions disable their psmux status line so terminal chrome is not
included in Copilot's captured tool output. Persistent interactive shells keep
the user's normal psmux status configuration.

psmux 3.3.8 has a known Ctrl+C delivery defect: both a real browser client and
`psmux send-keys C-c` can deliver the key without interrupting the pane process.
Use a psmux build containing the later Ctrl+C fixes before relying on that path.
Command panes install `pipe-pane` before releasing the original command and
stream that complete pane transcript to Copilot. This avoids losing output to
full-screen viewport redraws. The transcript remains a terminal stream with
merged stdout/stderr and ANSI control sequences, so exact-output commands must
remain excluded.

psmux supports multiple simultaneous clients. Hook-driven commands never open a
native terminal window. Direct `Start-LongRun.ps1` callers can explicitly pass
`-OpenViewer` to open a delayed local read/write client; otherwise its watcher
performs cleanup without opening a viewer. Remote sessions publish the command's
named session through the shared mux gateway. The hook detects Dragon and
remotely steerable Copilot sessions before rewriting the tool call, reserves
the session name, and passes `-RemoteMode Always` to the wrapper. The wrapper
ensures the gateway and prints
`LONGRUN_REMOTE_URL` and `LONGRUN_TMUX_URL` before it starts the synchronous
attached psmux command. A post-tool hook extracts `LONGRUN_REMOTE_URL` and
supplies a named Markdown session link as response context so it is reported
without exposing the full URL in the visible response. When a turn creates
multiple long-run sessions, each link is preserved with its session name.

## Completed command output

After the synchronous command exits, long-run retains its raw terminal
transcript without creating another psmux session. Copilot still receives the
original command's exit code after capture and archive publication finish.
The web inventory lists these archives as completed with their exit code and
expiry time, even when no psmux session exists.

Opening the existing remote session URL creates a detached, same-name replay
session on demand. A short-lived `pwsh -NoLogo -NoProfile -NonInteractive`
process streams the saved transcript into its pane and exits;
`remain-on-exit` preserves the scrollback. Concurrent requests share one
read-only viewer. After the last web client disconnects, the gateway removes
both ttyd and the replay psmux session using its normal disconnect idle timeout.
An unopened web terminal is removed at the normal startup idle timeout.
The transcript remains available for another replay until its original expiry;
opening it does not extend retention. Local `psmux attach-session -t <name>`
works only while a replay viewer exists. Running commands and explicitly
persistent interactive shells are unchanged.

Completed transcripts are stored under
`%LOCALAPPDATA%\long-run\completed\<archive-id>`. They can contain command
text and output and therefore potentially sensitive data; access remains
limited by local filesystem permissions and the gateway's existing capability.
The inventory and properties dialog continue to show the original command after
completion. Runtime
scripts, environment snapshots, result files, and hook command files are still
deleted immediately.

Retention defaults to one hour, at most 100 completed sessions, and 200 MiB.
One detached singleton expiry watcher removes the archive and any replay
viewer at expiry. Removing a viewer alone does not remove its archive. New
commands also remove expired archives and evict the oldest unattached completed
archives to enforce count and storage limits. Reusing a session name removes
its prior archive and completed viewer before starting the new command. Configure the
defaults with:

```text
LONG_RUN_COMPLETED_SESSION_TTL_SECONDS
LONG_RUN_COMPLETED_SESSION_LIMIT
LONG_RUN_COMPLETED_SESSION_STORAGE_MB
```

Set `LONG_RUN_COMPLETED_SESSION_TTL_SECONDS=0` to disable completed-session
retention.

## Trusted iframe embedding

Gateway pages deny framing by default with `frame-ancestors 'none'` and
`X-Frame-Options: DENY`. A trusted application can request a scoped exception
without knowing its origin when the long-run URL is generated:

1. Open `/tmux/embed/authorize?target=<encoded tmux path>` as a top-level popup,
   preserving the URL's `longRunCapability` when it has not already been
   exchanged for the gateway cookie.
2. Wait for the popup's `long-run-embed-ready` message. Verify that the message
   came from the opened window and the expected long-run gateway origin.
3. Send `{ type: "long-run-embed-request" }` to that popup using the exact
   gateway origin as the `postMessage` target origin.
4. The popup displays the browser-reported caller origin. After the user
   approves it, the popup returns a `long-run-embed-authorized` message
   containing a short-lived iframe URL.
5. Verify the response source and gateway origin, then use the returned URL for
   the iframe.

The returned opaque grant is bound server-side to the exact normalized HTTP or
HTTPS caller origin. Its initial navigation exchanges the URL grant for an
HttpOnly, partitioned `SameSite=None; Secure` cookie. Responses using that
grant emit the exact origin in CSP `frame-ancestors` and omit
`X-Frame-Options`; all other responses remain default-denied. Grants last up to
30 days or until the gateway restarts, are bounded to 100 active grants, and
cannot authorize another origin or escape the approved inventory or terminal
scope. An application can check its existing gateway-wide approval after a
reload with a credentialed `GET /tmux/embed/status`. The gateway returns only
the expiration, and only to the exact approved origin with the frame cookie.

The embedding iframe must include `allow-same-origin` in its sandbox policy.
Without it, the terminal document and WebSocket use an opaque `null` origin,
which the gateway rejects. The top-level popup remains necessary for Microsoft
Dev Tunnel authentication and user approval before the embedded navigation.

## Hook exceptions

The hook leaves the original tool call unchanged when:

- `PSMUX_SESSION` is already set.
- The command invokes `psmux`, `pmux`, or `tmux`.
- The tool requested `mode: "async"` or detached execution.
- The description or command indicates an exact binary/machine-readable stream.
- `COPILOT_PSMUX=0` is set in the environment or command.

Set `COPILOT_PSMUX_EXACT_OUTPUT=1` when an otherwise ordinary-looking command
requires byte-for-byte stdout/stderr behavior.

## Diagnostics

The hook, command and shell launchers, cleanup watchers, gateway launcher, Node
gateway, ttyd lifecycle, and WebSocket acceptance/rejection write redacted JSON
Lines events to:

```text
%LOCALAPPDATA%\long-run\logs\events.jsonl
%LOCALAPPDATA%\long-run\logs\events.gateway-<state-hash>.jsonl
```

Each log rotates to a `.1` archive at 5 MiB. A separate file per gateway state
directory avoids cross-runtime and multi-gateway rotation races. Events record
names, timestamps, component and process identifiers, opaque session hashes,
mode, exit codes, and safe error categories. They do not record session names,
command text, environment values,
capabilities, access tokens, cookies, or passwords. Existing gateway service and
per-terminal stdout/stderr logs remain in the mux gateway state directory; the
structured terminal-start event references only their containing directory.

Inspect recent activity with:

```powershell
Get-Content "$env:LOCALAPPDATA\long-run\logs\events*.jsonl" -Tail 100 |
  ForEach-Object { $_ | ConvertFrom-Json } |
  Sort-Object timestamp |
  Format-Table timestamp, component, event, sessionHash, pid, exitCode
```

Set `LONG_RUN_LOG_PATH` to use a trial-specific PowerShell event file; the
gateway uses the same basename with `.gateway-<state-hash>` inserted before
`.jsonl`. Set it to `0` to disable structured logging.

## Integration tests

The regular Pester suite uses fake processes. Repeat the real dependency tests
with:

```powershell
pwsh -NoProfile -File tests\Invoke-LongRunIntegrationTests.ps1
```

The default `Core` group exercises real psmux command execution, cwd and
environment preservation, exit-code and state cleanup, completed-session
replacement and expiry, secondary-client input, owner-death cleanup, concurrent
sessions, and complete 5,000-line transcript capture. Additional opt-in groups
are:

```powershell
# Local gateway -> WebSocket -> ttyd -> psmux -> command stdin
pwsh -NoProfile -File tests\Invoke-LongRunIntegrationTests.ps1 -Group Browser

# Opens a visible terminal tab/window and verifies a second client attaches
pwsh -NoProfile -File tests\Invoke-LongRunIntegrationTests.ps1 -Group UI

# Loads the worktree only with --plugin-dir in an isolated Copilot home
pwsh -NoProfile -File tests\Invoke-LongRunIntegrationTests.ps1 -Group Copilot

# Expected to fail on psmux 3.3.8; use to detect a Ctrl+C dependency fix
pwsh -NoProfile -File tests\Invoke-LongRunIntegrationTests.ps1 `
  -Group KnownLimitations
```

`-Group All` includes the expected-failure probes, so it is not the normal
validation command. Browser tests require `node` and `ttyd`; UI tests visibly
open a local terminal; Copilot tests make real model/tool calls. Every test owns
a unique session name and removes only that session and its temporary state.

## Direct usage

```powershell
pwsh -NoProfile -File <skill>\scripts\Start-LongRun.ps1 `
  -Command 'npm test' `
  -WorkingDirectory 'C:\src\project'
```

Do not run `psmux attach-session` directly from Copilot's non-interactive
shell. Use the provided scripts to open a user-controlled terminal or browser
client; an attaching client intentionally remains connected until detached.

## Security boundaries

- Starting the remote gateway creates a local Node/ttyd service and an
  authenticated Dev Tunnel. Confirm before installing missing dependencies or
  enabling anonymous tunnel access.
- Treat returned terminal URLs as credentials. Share them only with the user
  who requested the session, and stop the gateway when remote access is no
  longer needed.
- The plugin may create and remove only its owned psmux sessions and marked
  state directories. It must not delete unrelated sessions or caller files.

Use `-ViewerDelaySeconds` to change the delay or `-NoViewer` to suppress the
second local client when `-OpenViewer` is present. Noninteractive psmux,
PowerShell, gateway, watcher, retained-output, and remote-shell bootstrap
processes are created without a visible native console window. The call is
synchronous and exits with the command's code.

## Persistent interactive shell

When the user asks for a new command prompt, persistent shell, or terminal in
the chat's working directory, decide the launch mode before creating anything:

1. Source `LongRun.Common.ps1` and call `Test-LongRunRemoteSession`.
2. Treat Dragon, `remote_steerable` Copilot sessions, and explicit remote-access
   requests as remote. Treat an ordinary Copilot CLI on the user's machine as
   local.
3. Ensure the mode's dependencies are available. If any are missing, explain
   which commands are needed and get explicit approval before installing them
   with `winget`:
   - Always: `Microsoft.PowerShell` (`pwsh`) and `marlocarlo.psmux`.
   - Remote: `OpenJS.NodeJS.LTS`, `tsl0922.ttyd`, and `Microsoft.devtunnel`.
   - Local: `Microsoft.WindowsTerminal` when `wt.exe` is unavailable.
4. For remote mode, run `devtunnel user show`; if it reports no authenticated
   user, run `devtunnel user login` before starting the shell.

Then run `Start-LongRunShell.ps1`. Prefix the tool call with
`COPILOT_PSMUX=0` so the pre-tool hook does not wrap it:

```powershell
$env:COPILOT_PSMUX = '0'
& <skill>\scripts\Start-LongRunShell.ps1 `
  -Session 'shell-descriptive-name' `
  -WorkingDirectory '<chat cwd>' `
  -RemoteMode Auto
```

Run this PowerShell tool call synchronously. The script itself starts the
persistent shell, cleanup watcher, gateway, and dev tunnel as detached
processes, then returns the connection details.

The script:

- creates a detached named psmux session and leaves it running;
- restores the chat tool's environment except agent/session markers and
  noninteractive or color-suppression overrides (`COPILOT_*`, `DRAGON_*`,
  psmux/tmux markers, `NO_COLOR`, `FORCE_COLOR`, Git askpass/config overrides,
  and related variables), while preserving `PSMUX_CONFIG_FILE` and
  `PSMUX_PICKER_SCRIPT` so user psmux themes and actions still load;
- starts `pwsh` by default, falling back to Windows PowerShell and then `cmd`
  only when necessary;
- opens a new Windows Terminal tab immediately only for a locally requested
  shell, falling back to a new PowerShell window when Windows Terminal is
  unavailable; remote requests stay native-window-free even if gateway startup
  fails;
- prints `LONGRUN_SHELL_LOCAL_ATTACH` with the exact local attach command;
- prints `LONGRUN_SHELL_REMOTE_URL` and `LONGRUN_TMUX_URL` when remote access is
  enabled;
- cleans the shell's generated metadata when the user exits the psmux session.

Use `-NoOpen` only when the user does not want a local terminal opened. Always
repeat the printed local attach command as a fallback. In remote mode, give the
user `LONGRUN_SHELL_REMOTE_URL` as the primary result and
`LONGRUN_TMUX_URL` as the session inventory.

### Shared remote mux gateway

`-RemoteMode Auto` enables remote access when either:

- the current Copilot workspace has a `client_name` beginning with `dragon/` or
  Dragon environment markers are present; or
- the current Copilot workspace has `remote_steerable: true`, which Copilot
  persists when `/remote on`, `--remote`, or the equivalent setting enables
  remote control.

Use `-RemoteMode Always` or `-RemoteMode Never` to override detection.

Remote mode ensures one machine-wide long-run gateway:

- one Node.js reverse proxy bound to `127.0.0.1`;
- one authenticated `devtunnels.ms` tunnel to that proxy;
- one inventory at `https://<tunnel>.devtunnels.ms/tmux/`;
- one session URL per named psmux session at
  `https://<tunnel>.devtunnels.ms/tmux/session/<session>/`.

The inventory is a plain JavaScript client over resource-oriented JSON APIs.
It lists active sessions, retained completed command output, and utility
sessions in separate tables. Each entry includes its creation or completion
time, path, current command, attached client count, utility status,
web-terminal state, pane PID and dimensions, scrollback usage and limit, and
pane dead/exit status. A filter field matches case-insensitive substrings in
the session name, path, or command.
Long commands are visually elided in the inventory table so they do not distort
the other columns. Hovering the command shows its complete text, and the Manage
dialog keeps the full multiline command visible and copyable.
Creation times render as semantic `<time>` elements with relative visible text
and an exact timestamp. Sort buttons in each data column select that column or
toggle its direction. The **Start session** dialog creates a named
interactive shell in a selected CWD and can run an optional initial command.
The Manage dialog opens or stops the temporary web terminal or kills the
underlying psmux session.

Gateway API resources:

- `GET /tmux/api/sessions` lists sessions.
- `GET /tmux/api/sessions/<name>` returns one session.
- `POST /tmux/api/sessions` creates a session from JSON `name`, `cwd`, and
  optional `command` fields.
- `DELETE /tmux/api/sessions/<name>?sessionId=<id>` kills the exact session
  represented by the current inventory entry.
- `POST /tmux/api/sessions/<name>/terminal` starts web-terminal access.
- `DELETE /tmux/api/sessions/<name>/terminal` stops only web-terminal access.

Mutating API calls require the page's same-origin CSRF token.

Opening a session URL starts ttyd on an unused localhost port and reverse
proxies its HTTP and WebSocket traffic. The browser terminal fits its viewport
and shows a scrollbar only when there is scrollback. The gateway tracks active
WebSocket clients and stops ttyd shortly after the last client disconnects, while the
psmux session continues. This permits browser navigation and reconnection
without ttyd's single-client reconnect screen. ttyd's leave-page warning is
disabled because navigating away cannot lose the underlying psmux session.
Terminal links contain a gateway-process capability that is exchanged for an
HTTP-only, strict same-site cookie before ttyd content loads. WebSocket upgrades
also reject cross-origin browser requests.
The capability uses the `longRunCapability` query parameter because Dev Tunnels
reserves `accessToken` for tunnel authentication. Legacy long-run URLs using
`accessToken` are redirected to the namespaced parameter first, allowing the
Dev Tunnel login round trip to finish before long-run removes the capability.
Because the gateway itself runs in psmux, it removes inherited psmux/tmux
session variables from ttyd's environment before ttyd launches a separate
`psmux attach-session` client.
The gateway automatically finds an installed CaskaydiaCove Nerd Font, serves
it to the browser, and requests the registered `CaskaydiaCove NFM` family as a
local fallback. This also provides Nerd Font glyphs to browsers connecting
through a dev tunnel. Override discovery with `-TerminalFontPath` or the CSS
font stack with `-TerminalFontFamily` on the gateway launcher.
The gateway host itself runs from a generated script in a numbered
`long-run-util-gateway-{N}` psmux session. The inventory lists sessions with
the reserved `long-run-util-` prefix separately from user sessions. Run the
launcher with `-Verbose` to see resolved tools, configuration replacement,
session allocation, health checks, and dev tunnel startup.
The inventory displays the gateway package version. Increment the patch
component for every long-run plugin change, keeping `.claude-plugin/plugin.json`,
the marketplace entry, and the gateway `package.json` and lockfile synchronized.
A ttyd instance that never
receives a WebSocket connection is stopped after 120 seconds by default. The
inventory can stop it explicitly at any time. Exiting the interactive shell
kills the psmux session, and any attached ttyd process then exits as well.

Remote mode requires:

```powershell
winget install --id tsl0922.ttyd
winget install --id Microsoft.devtunnel
devtunnel user login
```

It also requires a current supported Node.js release. The first gateway start
installs the locked `http-proxy-middleware` dependency into the gateway's local
application-state directory using the registry configured for npm, including
any organization-managed mirror. Long Run does not set a registry of its own.

The dev tunnel requires authenticated access by default and is shared by every
long-run session. Do not use `-AllowAnonymous` unless the user explicitly
requests anonymously reachable shells and understands the risk. The launcher
labels and rediscovers its tunnel, renews its expiration, and keeps the same
port and terminal capability across ordinary gateway replacements. If
discovery, validation, renewal, port repair, or hosting fails, it deletes the
candidate best-effort and creates a fresh tunnel instead of blocking startup.
Redacted lifecycle diagnostics are written to
`%LOCALAPPDATA%\long-run\logs\events.jsonl` by default.

To stop the gateway, all temporary ttyd processes, and delete the dev tunnel:

```powershell
& <skill>\scripts\Stop-LongRunMuxGateway.ps1
```

For a local-only inventory without Copilot or a dev tunnel:

```powershell
$gateway = & <skill>\scripts\Start-LongRunMuxGateway.ps1 `
  -LocalOnly -Port 8787
Start-Process $gateway.Url
```
