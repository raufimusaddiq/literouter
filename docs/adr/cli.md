# CLI launcher (`cli/`)

- **A recorded pid is ours only if it also listens on the recorded port**: pids are recycled after a reboot, so a stale pidfile would otherwise let the launcher kill an unrelated process. Where: `cli/src/cli/utils/serverProc.js`
- **Windows kills the launcher without `/T`**: the tree flag would also take the detached server down with it. Where: `cli/src/cli/utils/killProc.js`
- **Update checking is off unless an env var names the package**, because the upstream `9router` is a different product and must never be suggested as an upgrade. Where: `cli/cli.js`
- **The Windows tray is a PowerShell NotifyIcon, not a Go binary**: an unsigned binary was flagged by Kaspersky. Where: `cli/src/cli/tray/trayWin.js`
- **The tray icon is deliberately not a template icon** (it would render as a solid white square), and the `NSStatusItem` must be released before a respawn or a ghost icon is left behind. Where: `cli/src/cli/tray/tray.js`
- **The launchd plist calls `cli.js` by absolute path with an explicit `PATH`**: `launchctl unload/load` SIGTERMs the running process, so the agent skips them when it is itself. Where: `cli/src/cli/tray/autostart.js`
- **Tool config files are written by the CLI, never by the server**: the file has to land in the user's home directory even when the server is remote, and it holds the API key, hence mode 0600. Where: `cli/src/cli/setup/shared.js`
- **`ANTHROPIC_BASE_URL` is the server root without `/v1`**: Claude Code appends `/v1/messages` itself, and the upstream wrote `<origin>/v1`, which broke alias routes. Where: `cli/src/cli/setup/claudeCode.js`
- **Codex ignores `auth.json` for a custom provider**, so the API key travels in a header instead. Bun has no TOML writer, so the config edit is textual and is refused unless a re-parse round-trips; inline tables and multi-line strings defeat the line edit, which is why the guard exists. Where: `cli/src/cli/setup/codex.js`
- **A `null` thinking-level map invalidates a Pi config and drops every provider**, so an unexpressible level leaves the map unset rather than writing null. Where: `cli/src/cli/setup/pi.js`
