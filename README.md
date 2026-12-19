# OpenDream Launch and Debug (VS Code)

F5 for a DM game on OpenDream: compile the .dme with DMCompiler (errors in the Problems panel), start
`OpenDreamServer` with the debugger and an `OpenDreamClient` connected to it, and debug DM code. Shift+F5
stops the server, the clients and anything else the session started.

It sits beside the **DreamMaker Language Client** (`platymuus.dm-langclient`): that one keeps the language
features of `.dm` files and its BYOND debugger (type `byond`). This one adds only build, launch and debug for
OpenDream, with its own debug type `opendream-od`, settings `opendreamDebug.*` and commands `OpenDream: ...`.
No code is copied from the DreamMaker extension (GPL-3.0); this one is MIT, as OpenDream.

## Install

This repository is the extension alone; it does not contain OpenDream. Make the `.vsix` from a clone:

    python -I pack.py [out.vsix]          # default: opendream-od-debug-<version>.vsix in this folder

Then in VS Code: Extensions view, `...` menu, **Install from VSIX...**, pick the file (or
`code --install-extension <file>`; for Insiders `code-insiders`). Nothing to build: plain JavaScript, no
dependencies.

## Point it at OpenDream

The extension runs the OpenDream programs of a folder you give in the `opendreamDebug.path` setting (user or
workspace settings), or in `openDreamPath` of one launch configuration. Either:

- a built OpenDream checkout: `git clone --recursive` OpenDream, then `dotnet build OpenDream.slnx -c Release`.
  The extension uses `bin/Content.Server/OpenDreamServer`, `bin/Content.Client/OpenDreamClient` and
  `bin/DMCompiler/DMCompiler`. **OpenDream: Build OpenDream** rebuilds it later.
- or a release folder with `server/` (server and DMCompiler) and `client/` side by side.
- or no local OpenDream at all: set `opendreamDebug.version` and the extension downloads that release (below).

Hot reload needs an OpenDream server that has the hot reload requests (see "Hot reload"); with an older one,
the Debug Console says "This OpenDream version has no hot reload" once, and F5 and the debugger work as before.

## Download a release

Set `opendreamDebug.version` to a release tag (for example `good-2026-12-18-3`) or to `latest`; a launch
configuration can set `"version"` for one game, so a game can pin its engine. At F5 (or with
**OpenDream: Download Release**) the extension gets the Windows server and client archives of that release from
GitHub (`opendreamDebug.releaseRepository`, default `Arturlang/OpenDream`), with a progress notification you can
cancel, unpacks them into its own storage folder (one folder per tag) and runs from there.
`opendreamDebug.path` is not used while a version is set.

- A tag already downloaded is used with no network request, so a pinned tag works offline.
- `latest` asks GitHub at most once per VS Code session; offline it takes the newest tag already downloaded.
- Only `https` to `api.github.com`, `github.com` and the GitHub asset hosts it redirects to; a plain
  User-Agent, no token, nothing about you or your project in the requests.
- Each archive is written under a temporary name, its size checked against GitHub's, and unpacked with the
  `tar.exe` of Windows (Windows 10 and later) only after its list of entries has none that point outside the
  folder. The folder gets the tag's name only when all of it is there. A failed or cancelled download leaves
  nothing and says what failed.
- **OpenDream: Delete Downloaded Releases** lists the downloaded versions (tag, build, date) and deletes the
  picked ones. The Debug Console and the status bar tooltip name the version that runs (tag and build).
- The releases have no Linux server archive: on Linux the extension says so; use `opendreamDebug.path` with a
  build there. The releases need the .NET 10 runtime.

## Set up a game folder

1. Copy `templates/launch.json` to `<game>/.vscode/launch.json` (for /tg/: `templates/tg/launch.json`).
2. Put the settings of `templates/settings.json` (or `templates/tg/settings.json`) into `<game>/.vscode/settings.json`
   and set `opendreamDebug.path` to the OpenDream folder.
3. Optional: `templates/tasks.json` for Ctrl+Shift+B (compile only).

F5 with no launch.json also works: it uses the settings and the first .dme in the folder.

## Settings

| Setting | Default | |
|---|---|---|
| `opendreamDebug.path` | | OpenDream build (`bin/Content.Server`, `bin/Content.Client`, `bin/DMCompiler`) or release folder (`server/`, `client/`) |
| `opendreamDebug.dme` | first .dme | relative to the workspace folder |
| `opendreamDebug.compilerArgs` | `--suppress-unimplemented --define CBT` | DMCompiler arguments before the .dme |
| `opendreamDebug.serverPort` | 25566 | game port, server bound to 127.0.0.1 |
| `opendreamDebug.startClient`, `clientCount` | true, 1 | clients start once the world is up; 2+ get names Player1.. |
| `opendreamDebug.serverCvars`, `clientCvars` | | `name=value` each |
| `opendreamDebug.breakOnRuntime` | false | first state of the **Runtime errors** box in the Breakpoints view |
| `opendreamDebug.endWhenClientsClose` | true | closing the last game window ends the session |
| `opendreamDebug.notifications` | all true | hot reload notification kinds: `rebuild` (edits that need a reboot or rebuild, failed reloads), `reconnect` (skin or client script changed) |
| `opendreamDebug.version` | | release to download and run: a tag or `latest`; empty: `opendreamDebug.path` |
| `opendreamDebug.releaseRepository` | `Arturlang/OpenDream` | GitHub repository of the releases |

Launch configuration fields: `dme`, `compile` (false: skip the compile), `openDreamPath`, `version`,
`stopOnEntry`, `clients`, `serverCvars`, `clientCvars`, `hotReload` (default true).

## How F5 behaves

1. Compile: a VS Code task runs DMCompiler. A failed compile stops the launch; errors and warnings are in
   the Problems panel. Terminate the task (trash icon) to cancel a compile.
2. The server starts with `opendream.debug_adapter_launched=<port>` and connects back to the extension; the
   world starts after the breakpoints are sent, so breakpoints in `world/New()` hit.
3. The client starts when the world is up. The **OpenDream** output channel has the server and client logs;
   `world.log` and runtimes show in the Debug Console.
4. Stop (Shift+F5), the server exiting or crashing, the last client window closing, or VS Code closing: every
   process of the session is killed by PID with its child tree (`taskkill /T`). If VS Code itself is killed, a
   small watchdog (a hidden node process, lib/guard.js, started with the session) kills them; the server also shuts down by
   itself when the debugger connection drops.

Ctrl+F5 (or **OpenDream: Run Without Debugging**, or the `OD run` button in the status bar) runs the same
without the debug adapter. **OpenDream: Compile** (`OD compile`) compiles only. **OpenDream: Build OpenDream**
runs `dotnet build` of the checkout with `MSBUILDDISABLENODEREUSE=1` and `-p:UseSharedCompilation=false`, so no
MSBuild node or compiler server stays behind. F5 never builds C#.

## Debugger

| Feature | |
|---|---|
| Line breakpoints | set before start and while running; a line with no code moves to the next line with code |
| Conditions, hit counts, log points | condition: a path or one comparison (see Evaluate); hit count `5`, `>= 5`, `== 5`, `% 5`; log point `{expr}` |
| Function breakpoints | `/proc/name`, `/datum/type/proc/name` |
| Runtime errors | the **Runtime errors** box (off by default): stops at the runtime with the DM stack; the message in the exception widget; continue ends the proc as without a debugger |
| Step over / into / out | by line; by instruction in the Disassembly view |
| Pause | stops at the next DM instruction, also in a busy loop; between ticks with no DM running it shows a thread with no frames |
| Call stack, variables | arguments (with `src`, `usr`), locals, globals (lazy), objects and lists expand |
| Evaluate (watch, hover, console) | no DM code runs: names (locals, args, `src`, `usr`, `world`, `global.x`, src vars, globals), `.var`, `[index]`, `["key"]`, number and string literals, one `== != < > <= >=`, a leading `!` |
| Not supported | setting variables, calling procs from the console, data breakpoints |

A stop holds only the game thread. The network, the PVS workers and the debugger's own reader keep going:
clients stay connected (checked with a 5 minute stop) and their windows work, but the world does not move.
After continue the server does not catch up: world.time moves one tick, sleeps resume as if no time passed.
A breakpoint in DM code that runs off the game thread (a Byondapi call from another thread) does not stop.

Cost: the server checks one flag before each DM instruction (about 2-4 % on a tight arithmetic DM loop in a
Release build, also without a debugger); attaching the debugger with no breakpoints adds nothing measurable.
A breakpoint costs only when hit (its opcode is patched into the proc).

## Hot reload

When you save a file of the game (a `.dm`, `.dme`, `.dmf`, `.dmm` under the folder of the .dme), the extension
compiles the game again and the running world takes the change without a restart, also under Run Without
Debugging (Ctrl+F5). Set `"hotReload": false` in the launch configuration to turn it off for that
configuration, or use **OpenDream: Toggle Hot Reload** for the running world.

- The compile uses the same DMCompiler and `opendreamDebug.compilerArgs` as F5 and writes a second json beside
  the running one (`<name>.hotreload.json`); the running json is not compiled over. Only saved files count:
  the compile reads the files on disk. Saves close together are taken as one (300 ms); a save during a compile
  stops that compile and starts a new one. There is never more than one compiler, and none is left when the
  session ends or VS Code closes.
- Compile errors go to the Problems panel on their lines and the world is not asked to reload.
- The world takes the change between two ticks, whole or not at all. The debugger does not pause the world
  for it. Calls that run or sleep finish on the old code; new calls run the new code. Line breakpoints are sent
  again after each reload.
- A change hot reload cannot do (a changed `parent_type`, a var that became static, a changed initializer of
  an existing global, a `/world` setting, another `.dmf`) is marked in the Problems panel on its line with
  what it needs. Nearly always a **reboot**: on OpenDream `world.Reboot()` starts a new server process that
  loads all of the new compile, and the change is held until then. A **rebuild** only when the compile is
  from another DMCompiler build than the server: rebuild OpenDream, then restart. A notification offers
  **Reboot** (calls `world.Reboot()`, no compile, no preLaunchTask) or **Restart** (stop and start the
  session, with its compile).
- Resource files (icons, sounds) and the `.dmf` saved since the server read them are read again with each
  reload, and the clients fetch them again. A resource saved alone needs no compile: the newest compile is
  sent again. A resource the server sent without keeping it in memory is not seen as changed (see below).
- When the skin (`.dmf`) or client script changed, a notification offers **Reconnect Clients**: every client
  joins again and loads the new interface. The world does not reboot.
- Each reload is logged in the Debug Console with its counts (procs changed, added, removed, types, vars...).

The status bar shows the state of the world: `Reading source` (compiling), `Hot reload` (ready), `Reloading`,
`Reboot needed`, `Rebuild needed`, `Hot reload failed` (compile error or refused request), `Hot reload off`.
Click it for the world actions: Reboot World, Restart, Reconnect Clients, Turn Hot Reload On/Off, Stop, and
Show Problems when there are markers.

| Command | |
|---|---|
| **OpenDream: Reboot World** | `world.Reboot()` of the running world; the debugger stays attached |
| **OpenDream: Reconnect Clients** | every client joins again (new skin, client script, resources) |
| **OpenDream: Show World Actions** | the menu of the status bar item |
| **OpenDream: Toggle Hot Reload** | turn hot reload off or on for the running world |

How it talks to the server: custom requests on the debugger connection, also under Ctrl+F5 (the extension
then keeps the debugger connection with no breakpoints). `hotreload` `{json}` answers
`{applied, counts, problems: [{file, line, message, needs}], nextBoot}`; `reboot`; `reconnectclients`. A
reboot loads the newest compile; the server says so with `$opendream/rebooting` and then `$opendream/ready`
with a higher `boot`. The reload compile adds `--var-locations` (refused var changes get their line) and
`--output`. An older DMCompiler without them still works: no lines for var problems, and a temporary
`<name>.odhr.dme` beside the .dme instead of `--output`.

Known gap (server side): an icon the server only sent by its hash, without reading it into memory, is not
seen as changed when its file is saved; the clients keep the old one until a reboot. Sounds work.

## Tests

Plain node, no VS Code, no window gets focus. Give the OpenDream build with `--od <folder>` or the
`OPENDREAM_PATH` environment variable; `--scratch <dir>` keeps the files (default: a new temp folder).

- `node test/activate_test.js`: activate() with a stub `vscode`: commands, debug type, tasks, status bar.
- `node test/session_test.js [--no-client]`: the adapter and process handling with the real server and client
  (world in `test/world`): breakpoint, Stop, server crash, Ctrl+F5, closing the client, world reboot, the
  extension host killed. Each checks every PID is gone.
- `node test/hotreload_test.js [--only 2,5]`: hot reload against stand-in server and compiler programs
  (`test/standin_*.js`) and the real DMCompiler for compile errors: the second json, saves during a compile,
  stop during a compile, compile errors, refused edits, reboot, Ctrl+F5, toggle, resources.
- `node test/extension_test.js`: what the user sees, with a stub `vscode` and the stand-ins: status bar
  states, Problems markers, notifications and their actions, commands, VS Code closing during a compile.
- `node test/hotreload_real_test.js`: hot reload against a real OpenDream server that has the hot reload
  requests: a save changes what the running world does, reboot, breakpoints after a reload.
- `node test/release_test.js`: release download against a stand-in GitHub on localhost (no network): download
  and run, already there, `latest`, offline, cancel, wrong size, `..` entries, Linux, delete.
- `node test/release_real_test.js --storage <dir>`: one real download from GitHub into `<dir>` (kept: a second
  run makes no request), then F5 with a breakpoint on its server.
