# OpenDream Launch and Debug

Compile, run and debug DM games on OpenDream from VS Code, with hot reload.

It works alongside the DreamMaker Language Client (`platymuus.dm-langclient`), which gives you syntax highlighting,
autocomplete and its own BYOND debugger.

## Install

You need Node.js and Python. Run these in a clone of this repository:

    npm install
    npm run build
    python -I pack.py
    code --install-extension opendream-od-debug-0.6.0.vsix

You can also install the `.vsix` from the `...` menu of the Extensions view with **Install from VSIX...**.

## Point it at OpenDream

The extension needs OpenDream, and OpenDream needs the .NET 10 runtime. You can either let the extension download a
release or use your own copy.

To download a release, set the version in your settings:

    "opendreamDebug.version": "latest"

You can use a tag like `v0.12.0` instead of `latest` to stay on one version. The release is downloaded the first time
you press F5. There are releases for Windows and Linux, and Linux needs v0.12.0 or newer.

To use your own copy, set its folder:

    "opendreamDebug.path": "C:/path/to/OpenDream"

This can be a release you unpacked, with the `server` and `client` folders next to each other, or a checkout you built
with `dotnet build OpenDream.slnx -c Release`. The path isn't used while a version is set.

## Set up a game folder

Open the folder with your `.dme` in VS Code and press F5. You don't need a `launch.json`.

If you want one, copy `templates/launch.json` to `.vscode/launch.json` in your game folder. It also has configurations
for running without compiling and for running only the server. `templates/settings.json` has the settings you're most
likely to change, and `templates/tasks.json` lets you compile with Ctrl+Shift+B. For /tg/station, use the files in
`templates/tg`.

Launch configurations written for the OpenDream Dev Tools extension work too. Both extensions register the
`opendream` debugger, so disable OpenDream Dev Tools if you have it installed.

## What F5 does

1. It compiles the game. If there are errors, they show up in the Problems panel and nothing starts.
2. It starts the server with the debugger attached.
3. It starts a client once the world is up.

`world.log` and runtime errors go to the Debug Console. The full server and client logs are in the **OpenDream** output
channel.

If your launch configuration has a `json_path`, F5 runs that file without compiling the game first. Set
`"compile": true` to compile it, or use a `preLaunchTask` like `OpenDream: compile tgstation.dme`.

Shift+F5 stops the server and the clients. Closing the last client does the same. Ctrl+F5 runs the game without the
debugger.

## Debugger

- You can set breakpoints on lines and on procs, like `/datum/thing/proc/name`, before or while the game runs.
- Breakpoints can have a condition, a hit count like `5`, `>= 5` or `% 5`, or a log message with `{expressions}`.
- Tick **Runtime errors** in the Breakpoints view to stop when a runtime happens.
- You can step over, into and out of procs, and pause the game at any time.
- The Variables view shows arguments, locals and globals. Objects and lists can be expanded.
- Watch, hover and the Debug Console can read variables, like `src.loc` or `L["key"]`, and compare two values. They
  can't call procs.
- You can't change variables from the debugger.

The world stands still while it's stopped at a breakpoint, but clients stay connected.

## Hot reload

Save a file and the running game picks up the change. This works with code, the skin, icons and
sounds, and also with Ctrl+F5.

- Procs that are already running finish with the old code.
- Some changes need a world reboot, like a new `parent_type` or a `/world` setting. The extension tells you, marks the
  line in the Problems panel and offers to reboot. The reboot loads the new code without compiling again.
- Clients have to reconnect to see a changed skin. The extension offers that too.
- If a changed icon still looks the same, reboot the world. The server doesn't notice changes to some icons.

The status bar shows whether hot reload is on and what it's doing. Click it to reboot, restart, reconnect the clients or
turn hot reload off. To turn it off for good, set `"hotReload": false` in your launch configuration.

Hot reload needs OpenDream v0.9.0 or newer.

If your DMCompiler has the `--incremental` option, a compile only parses the files you changed. F5, the compile task and
hot reload share a cache next to the `.dme`, like `game.cache`. It can be around 50 MB and is kept after you stop the
game, so add it to your `.gitignore`:

    /*.cache

To compile without the cache, turn off `opendreamDebug.incrementalCompile`.

## Commands

| Command | What it does |
|---|---|
| **OpenDream: Compile and debug** | Same as F5 |
| **OpenDream: Run without debugging** | Same as Ctrl+F5 |
| **OpenDream: Compile** | Compiles the game without starting it |
| **OpenDream: Build OpenDream** | Builds the OpenDream checkout in `opendreamDebug.path` |
| **OpenDream: Reboot world** | Reboots the running world and keeps the debugger attached |
| **OpenDream: Reconnect clients** | Makes every client join again |
| **OpenDream: Toggle hot reload** | Turns hot reload off or on for the running world |
| **OpenDream: Show world actions** | Opens the same menu as the status bar |
| **OpenDream: Download release** | Downloads the release in `opendreamDebug.version`, or asks for one |
| **OpenDream: Delete downloaded releases** | Lets you pick downloaded releases to delete |

## Settings

| Setting | Default | What it does |
|---|---|---|
| `opendreamDebug.path` | | Your OpenDream folder |
| `opendreamDebug.version` | | Release to download and run, like `v0.12.0` or `latest` |
| `opendreamDebug.releaseRepository` | `Arturlang/OpenDream` | GitHub repository to download releases from |
| `opendreamDebug.dme` | first `.dme` in the folder | The `.dme` to compile and run |
| `opendreamDebug.compilerArgs` | `--suppress-unimplemented --define CBT` | Arguments for DMCompiler |
| `opendreamDebug.incrementalCompile` | true | Only parse files that changed since the last compile |
| `opendreamDebug.serverPort` | 25566 | UDP port the server runs on |
| `opendreamDebug.startClient` | true | Start a client once the world is up |
| `opendreamDebug.clientCount` | 1 | Number of clients to start |
| `opendreamDebug.serverCvars` | | Extra cvars for the server, each as `name=value` |
| `opendreamDebug.clientCvars` | | Extra cvars for the clients, each as `name=value` |
| `opendreamDebug.breakOnRuntime` | false | Stop on runtime errors by default |
| `opendreamDebug.endWhenClientsClose` | true | Stop the server when you close the last client |
| `opendreamDebug.notifications` | all on | Which hot reload notifications to show |

A launch configuration can have `dme`, `json_path`, `version`, `openDreamPath`, `clients`, `serverCvars`,
`clientCvars`, `compile`, `stopOnEntry` and `hotReload`. Hover over an option in launch.json to see what it does.

## Tests

    npm test -- --od C:/path/to/OpenDream

These two run an OpenDream server:

    node test/session_test.js --od C:/path/to/OpenDream --no-client
    node test/hotreload_real_test.js --od C:/path/to/OpenDream
