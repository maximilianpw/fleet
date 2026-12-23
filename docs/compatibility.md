# Compatibility

What scripts, launchd jobs and other machines may rely on. Changing anything
here is a breaking change. The tests use fakes, so passing them is not
acceptance on live hosts.

## Commands

- No arguments runs `list`. Help text, command aliases, display fields, and
  row ordering stay the same. `--json` never changes the text output.
- `ssh`, `shell`, `run`, `copy`, `t3`, `computer` and `forward HOST` replace
  Fleet with the program they start, so stdin, the TTY, signals and the exit
  status are that program's own.
- `run`: a local command uses argv; a remote command follows OpenSSH
  remote-shell joining. Spaces, quoting, and a fish remote login shell are part
  of the contract. There is no silent argv-safe remote mode.
- `shell HOST` accepts trailing SSH arguments, including option-like ones
  after HOST. Local-host shell ignores extras.
- Local `ssh` uses PATH tmux and session `main`, independent of remote
  metadata.
- Ad-hoc `forward` passes remote targets, including bracketed forms, through
  inside one `-L` argument.
- Unknown SSH aliases have command-specific fallbacks: `ssh unknown` uses
  `tm-unknown`; shell/run use `unknown`; forward uses `fleet-forward-unknown`;
  doctor, t3, computer, and copy require declared metadata.
- No agent forwarding. Managed forwards bind to loopback. No multiplexing on
  managed and attachment-scoped forwards.
- `doctor` without HOST, or with `--where`, checks the selected hosts
  concurrently under `== HOST ==` headings. `doctor HOST` ends with
  `tmux: ok|missing|unknown`, then for a remote host
  `fleet: VERSION|missing`, then for a remote `gui` host
  `cua-driver: VERSION|missing`. A missing tmux is `unhealthy:`. A missing or
  different `fleet`, or a missing `cua-driver`, is only a `warning:` line.
- `computer HOST` runs `cua-driver mcp` for an MCP client: locally on the
  current host, otherwise through `ssh -T` with `BatchMode=yes`,
  `ForwardAgent=no`, keepalives, and no multiplexing. It requires a declared
  host with `gui = true`.
- A missing explicit or default config is an error, not a silent hop to
  another file.
- Invalid or out-of-range ports and option-like host targets are rejected
  before anything starts.

## Tunnels

- Managed job labels stay `org.nix-community.home.fleet-tunnel-PORT`. Pause
  intent lives in launchd against those labels, so renaming them loses it.
- The runner owns transport recovery, because launchd can leave a failed job
  stopped in `on-demand-only` mode whatever its keepalive policy says. It keeps
  at most one SSH child. After an exit, a spawn failure, or a failed listener
  check at the 45-second startup deadline, it retries in 30 seconds. The
  backoff is interruptible, and a healthy child has no lifetime cap.
- `KeepAlive.SuccessfulExit = false` is only a fallback for a crash of the
  runner itself.
- On SIGINT or SIGTERM the runner stops its own child and exits 130 or 143.
- Pause disables and boots out the job, which removes the runner and its
  retries.
- `fleet forward delete` refuses the managed job and its direct SSH child, not
  just any process on the same port, and points to `fleet tunnel pause PORT`. A
  paused managed port occupied by an unrelated ad-hoc forward is not labeled
  owned. If an active launchd mapping may own a candidate but its snapshot
  cannot be read, deletion is refused rather than guessed. Supervisor `none`
  has nothing to protect.

## Multi-host queries and SSH reuse

`status`, `repos`, `agents`, `ports`, `move`, and doctor's tmux/fleet check run POSIX
`sh` scripts. A script is passed as one `sh -c '...'` argument, which POSIX
login shells and fish both parse unchanged. Interpolated values that contain
backslashes or control characters are rejected. Remote scripts append Nix
and Homebrew directories to PATH.

These queries use `BatchMode=yes`, `ForwardAgent=no`, and a Fleet-owned
`ControlPath` with `ControlMaster=auto` and `ControlPersist=60`, so repeated
queries to a host share one connection. They are the only multiplexed SSH.
`ssh`, `shell`, `run`, `copy`, ad-hoc and managed forwards, `t3`, and
doctor's reachability and TCP probes never are, and their argv is fixed.

Tailscale presence comes from the local `tailscale status --json`, falling
back to the macOS app bundle CLI. If Tailscale is missing, stopped, or logged
out, presence is `unknown`; only `--where online` then fails. `status`, `repos`,
and `agents` do not contact hosts that Tailscale reports offline. Hosts it does
not list are still contacted. `doctor`, `ports`, and `move` always try SSH.

## File copy

`fleet copy` uses OpenSSH `scp` in its default SFTP-backed mode. Fleet does not
pass `-O` or opt into the legacy SCP protocol. It resolves a canonical host or
alias to `ssh_target`, passes paths as argv after `--`, and exec-replaces Fleet
so transfer diagnostics, signals, and exit status come from `scp`.

Copy requires exactly one local endpoint and one declared remote Fleet
endpoint. A bare remote destination means its home directory. Pull sources
require `HOST:PATH`. `-r` copies directories with `scp -r`. Remote-to-remote
copy is out of scope. `CURRENT_HOST:PATH` is normalized to a local path.
Local filenames containing a colon should use an explicit path prefix such as
`./report:final.md` so they are not parsed as Fleet remote syntax.

Remote path semantics and limitations belong to the installed OpenSSH `scp`
implementation. Fleet rejects empty and control-character paths, but does not
add a second quoting language or construct a local shell command.

## Existing port conflicts

Fleet does not resolve port conflicts with unrelated local or remote services. Host-wide `fleet doctor` can fail while one mapping works correctly.
Doctor distinguishes TCP listening from expected-app readiness. A local
listener is not end-to-end health. Remote probes still use Bash plus `timeout`
on the remote host.

## Out of scope

- Herdr orchestration. This CLI does not start or manage Herdr sessions.
- Agent orchestration beyond `move`. Fleet does not start new agents, send
  keystrokes to them, or read pane output. Agents report through `fleet hook`.
- A private tmux server. Fleet uses each host's default tmux server so every
  machine sees the same sessions.
- Workspace state, dynamic tunnel installation, or a second supervisor.
- Personal inventory, SSH keys, known hosts, or `FLEET.md`.
- Windows.

Nix-wrapped binaries get OpenSSH, tmux, lsof, and Linux process tools on PATH.
A binary built outside Nix reports missing SSH, tmux, process-list, and signal
tools when an operation needs them. A failed lsof ownership probe stays
`unknown`, so Fleet refuses unsafe tunnel mutations rather than guessing. The
runner likewise keeps its SSH child when `lsof` cannot be started; a check
that ran and found no listener, or hung, still reconnects.
`launchctl` stays an OS command. Remote doctor probes still require Bash and
GNU `timeout` on the remote host.

## Platform gate

Automated tests use fictional hosts, temporary HOME/config directories, fake
tools, or task-created child processes. They must not contact real hosts, use
live launchctl, or signal existing user processes.

Linux CI can evaluate Darwin Home Manager outputs with a placeholder package
and must not build a Darwin package to do that. A Linux-only pass is not
Darwin runtime verification. CI builds the package and
runs its tests on macOS, where launchd is still a fake. Managed tunnels under
real launchd are BLOCKED until someone checks them on a Mac.

Activating a new version changes LaunchAgent `ProgramArguments` and may
restart existing tunnels.

## Local work and hook identity

`job` (alias `jobs`), `workflow`, `inbox` and `handoff` bypass host configuration.
Their state and exit codes are described in [Local work](local-work.md).
Herdr is optional. Only interactive inbox focus changes a Herdr selection.
`FLEET_UNATTENDED=1` disables the desktop command before config lookup.

Hook records accept an optional revision counter. Older records remain
readable. A clear can specify `--agent` and must match all supplied identities.
Moves preserve the source on ambiguous identity or a shared tmux session.
See [Agent status and session move](agents.md).
