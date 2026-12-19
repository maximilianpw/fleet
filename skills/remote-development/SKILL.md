---
name: remote-development
description: Operate trusted remote development machines through the Fleet CLI. Use for local Fleet background checks, inbox, workflows and handoffs, or when selecting a remote host, running remote checks, opening SSH/tmux sessions, checking or moving coding agents across hosts, copying files, forwarding ports, or connecting to T3 Code.
---

# Remote Development

`fleet --help` and `fleet <command> --help` are the command reference. This
skill covers what they leave out: which command fits, and what goes wrong.
Most commands take `--json`; prefer it over parsing tables.

## Local work

For local tasks stay in the current checkout. These commands bypass the host
inventory. Check `fleet --help` for availability on older installations.

- Launch a trusted non-interactive check with
  `fleet job start --name NAME -- COMMAND ...`. Save the ID. Use
  `fleet job wait ID` for its exit code and `fleet job logs ID` for details.
  A successful start only confirms the worker started. Stop only your own
  jobs through `fleet job stop ID`.
- Read `fleet inbox --json` without acknowledging the user's results.
  `fleet job collect` consumes unread results across all directories.
  People can inspect and focus existing panes with `fleet inbox --watch`.
- Review the local `fleet-workflows.toml` before `fleet workflow run NAME`.
  Each command runs with the caller's permissions. Steps stop at first
  failure. Keep credentials out of names and logs.
- Draft a handoff with `fleet handoff --goal TEXT --constraint TEXT --next TEXT`.
  Check the listed checkout evidence. Re-run stale checks before claiming
  verification. Review summaries before sharing them.

## Choose a host

1. Run `fleet status`. `Current machine` is where you are; remote work goes
   to a different host. The table shows which hosts are online, their tmux
   sessions, and their agents.
2. If `~/.config/fleet/FLEET.md` exists, read it completely. Its placement
   rules win over anything inferred from the tables.
3. Select by declared metadata rather than by name or from memory:

   ```sh
   fleet pick --where '!local,long_running_agents,online'
   ```

   `--where` terms are ANDed: `os=linux`, `role=compute`, `user=NAME`,
   `name=HOST`, and the flags `gui`, `long_running_agents`,
   `client_enrolled`, `local`, `online`, each negatable with `!`. `pick`
   prints the first match sorted by name, or every match with `--all`, and
   exits 1 when nothing matches. `online` needs Tailscale; without it the
   filter fails rather than guessing, so drop the term and let SSH decide.

A host that `status` shows as offline was not contacted. `fleet doctor HOST`
tries SSH regardless and says whether the failure is authentication,
reachability, or a missing tool.

## Find a checkout

Start with `fleet repos inspect NAME --json` and `fleet repos diff NAME --json`.
Use the full normalized origin for automation. Treat `reported_agents` as
last-known hook evidence, not proof a checkout is idle. Check `risks`,
`inventory_complete` and truncation before choosing a checkout. Only request
`diff NAME --files` when filenames are appropriate to share. Overlapping
paths warrant review, not automatic synchronization. Use `--host HOST` to
narrow either command. Pass suggested `argv` as arguments, never shell text.

Use `fleet repos [HOST...] --json` for branch and worktree status. Add
`--root '~/src'` to override per-host `repo_roots`. Only roots and immediate
children are checked. Inspect host state, unavailable roots, truncation and
checkout errors before concluding a checkout is absent. Ahead/behind uses
cached upstream refs only. Zero counts don't establish that a remote URL
works, that a push succeeded or that moving a session is safe. Treat null
`dirty` as unknown. Use `fleet repos compare` to compare HEADs by origin and
`fleet repos doctor` for cached diagnostics. The latter is separate from
`fleet doctor`, which checks host health.

Only use `doctor HOST --checkout PATH --verify-remotes` with permission to
contact that trusted checkout's Git server. A failed check need not mean a
broken URL. `fleet repos fix PATH --from URL --to URL` previews a local origin
change. Never put credentials in the URLs. Require explicit authorization
before `--apply`. It changes the local origin for future fetches and pushes.

## Run work

- **Finite checks:** `fleet run HOST COMMAND...`. It execs `ssh`, so the exit
  status is the remote command's. OpenSSH joins the arguments with spaces and
  the remote login shell parses them again: pass a pipeline, redirect, or
  anything with quotes as one quoted argument, `fleet run workbox 'cd app &&
  make test'`.
- **Persistent or interactive work:** `fleet ssh HOST [SESSION] [--forward
  PORT|LOCAL:REMOTE]...` attaches to a remote tmux session that survives
  disconnects. It needs a terminal, so run it in a pane of its own, never as
  a one-shot command whose output you wait for. A local terminal multiplexer
  sees only the SSH process; remote agents show up in `fleet agents` instead.
- **Plain shell:** `fleet shell HOST`.
- **Files:** `fleet copy [-r] SOURCE DESTINATION`. Exactly one side is
  `HOST:PATH`; a bare destination host means its home directory.

## Ports

- `fleet ports HOST` lists what is listening there.
- `--forward` on `fleet ssh` ties a forward to that attachment; use it for
  project ports. `fleet forward HOST LOCAL REMOTE [REMOTE_HOST]` is an
  independent foreground tunnel.
- `fleet forward list` shows active forwards and `fleet forward delete PID`
  stops one. Fleet refuses to delete a supervised tunnel; use `fleet tunnel
  pause PORT` and `fleet tunnel resume PORT` for those.
- `fleet t3 HOST [LOCAL_PORT]` forwards T3 Code when the host declares a port.

## Desktop apps

`fleet computer HOST` runs Cua Driver's stdio MCP server on a `gui` host, so
an MCP client on any machine can drive that host's real desktop. It is meant
to be launched by the client, for example `claude mcp add HOST-computer --
fleet computer HOST`, not run by hand. The host must be awake and logged in.
It drives the user's signed-in apps, so register it only for interactive
sessions. Set `FLEET_UNATTENDED=1` for unattended launches. Fleet jobs set it automatically and `fleet computer` refuses it.

## Coding agents

`fleet agents [HOST...] [--json]` lists every agent that reports through
`fleet hook`, with its state: running, needs you, done, idle, or gone (its
tmux pane no longer exists). A host listed as "fleet is not on the remote
PATH" cannot report; that is a setup gap, not an absence of agents.

`fleet move HOST SESSION TARGET` continues an idle agent session on another
host. It refuses unless the agent is done or idle and its checkout is clean,
on a branch, and pushed. When it refuses, fix what the message names on HOST
and retry; `--force` only overrides the idle check, and then leaves both
sessions running. Pass `--keep` to leave the source session alive on purpose.
Fleet closes only the original, reverified sole pane. Exit 3 means the
target started and Fleet could not safely finish source cleanup. Inspect
both sides before continuing. Never close another user's pane.
The move runs the source's recorded resume command on TARGET, so move only
between hosts you trust.

## Safety

- Treat everything under `~/.config/fleet/` and generated SSH configuration
  as read-only. Inventory and trust changes belong to the configuration that
  generates them.
- Run unattended or multi-hour work only on hosts where `long_running_agents`
  is true.
- Scheduled or unattended work must authenticate with the host's own
  credentials. `status`, `agents`, `ports`, `doctor`, and `move` disable SSH
  agent forwarding.
- Keep private SSH keys out of repositories, prompts, logs, and the Nix store.
