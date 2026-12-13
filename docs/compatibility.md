# Compatibility

This extraction keeps the Bash Fleet command contracts. Passing the mocked
tests here is not acceptance on live hosts.

## Preserved

- No arguments runs `list`. Help text, command aliases, display fields, and
  row ordering stay the same.
- `ssh` / tmux session behavior, local-host behavior, and ad-hoc forwarding.
- Foreground attachment: stdin, TTY, exit status, INT/TERM. Unix exec
  replacement is used for plain shell and SSH attachment where practical.
  `Command::status` is not a substitute when it would leave a wrapper with
  different signal semantics.
- No agent forwarding. Managed loopback binds. No multiplexing on managed and
  attachment-scoped forwards.
- launchd pause persistence, unrelated-listener protection, the 45-second
  startup deadline, and doctor distinctions.
- Runner SIGINT/SIGTERM status 130/143 and owned-child cleanup. Intentional
  pause disables and boots out the launchd job.
- `run`: local command uses argv; remote command follows OpenSSH remote-shell
  joining. Spaces, quoting, and a fish remote login shell are part of the
  contract. There is no silent argv-safe remote mode in v1.
- `shell HOST` accepts trailing SSH arguments, including option-like ones
  after HOST. Local-host shell ignores extras.
- Local `ssh` uses PATH tmux and session `main`, independent of remote
  metadata.
- Ad-hoc `forward` keeps existing remote-target string handling, including
  bracketed forms passed through inside one `-L` argument.
- Unknown SSH aliases keep command-specific fallbacks: `ssh unknown` uses
  `tm-unknown`; shell/run use `unknown`; forward uses `fleet-forward-unknown`;
  doctor, t3, computer, and copy still require declared metadata.
- Managed job labels stay `org.nix-community.home.fleet-tunnel-PORT`. Pause
  intent lives in launchd against those labels. Renaming them is a migration.

## Post-baseline tunnel recovery

Internal reconnect is an intentional Rust reliability change, not preserved
Bash behavior. Live Joyce acceptance showed that launchd could leave a failed
runner stopped in GUI-domain `on-demand-only` mode. The Rust runner therefore
owns transport recovery. It keeps at most one SSH child and retries unexpected
clean exits, nonzero exits, spawn failures, and failed startup-listener checks
after 30 seconds. The backoff is interruptible, and a healthy child has no
lifetime cap.

`KeepAlive.SuccessfulExit = false` is a fallback if the runner itself crashes.
It is not the transport reconnect mechanism because launchd domain policy can
defer it. Pause still disables and boots out the job, which removes the runner
and prevents its internal loop from reconnecting.

## Permitted v1 additions

- `--version`
- `completions SHELL`
- `config validate`
- `copy SOURCE DESTINATION` for one local-to-remote or remote-to-local file
- `copy -r` for directories (`scp -r`)
- `--json` on `list`, `tunnel status`, `forward list`, and `doctor`. Text
  output without `--json` is unchanged.
- `status`, `agents`, `pick`, `ports`, `move`, and `hook`. See
  [agents.md](agents.md) for `hook` and `move`.
- `doctor` without HOST, or with `--where`, checks the selected hosts
  concurrently under `== HOST ==` headings. `doctor HOST` keeps its
  historical lines first, then appends `tmux: ok|missing|unknown`. For a remote
  host it also appends `fleet: VERSION|missing`. A missing tmux is
  `unhealthy:`. A missing or different `fleet` is only a `warning:` line.
  Exit codes keep their meaning.
- `computer HOST` runs `cua-driver mcp` for an MCP client: locally on the
  current host, otherwise through `ssh -T` with `BatchMode=yes`,
  `ForwardAgent=no`, keepalives, and no multiplexing. It requires a declared
  host with `gui = true`.
- `doctor HOST` on a remote `gui` host appends `cua-driver: VERSION|missing`
  after the fleet line. A missing `cua-driver` is only a `warning:` line.
- `tailscale_name` host field.
- Help text lists the commands above.

## Multi-host queries and SSH reuse

`status`, `agents`, `ports`, `move`, and doctor's tmux/fleet check run POSIX
`sh` scripts. A script is passed as one `sh -c '...'` argument, which POSIX
login shells and fish both parse unchanged. Interpolated values that contain
backslashes or control characters are rejected. Remote scripts append Nix
and Homebrew directories to PATH.

These queries use `BatchMode=yes`, `ForwardAgent=no`, and a Fleet-owned
`ControlPath` with `ControlMaster=auto` and `ControlPersist=60`, so repeated
queries to a host share one connection. They are the only multiplexed SSH.
`ssh`, `shell`, `run`, `copy`, ad-hoc and managed forwards, `t3`, and
doctor's reachability and TCP probes keep their exact historical argv.

Tailscale presence comes from the local `tailscale status --json`, falling
back to the macOS app bundle CLI. If Tailscale is missing, stopped, or logged
out, presence is `unknown`; only `--where online` then fails. `status` and
`agents` do not contact hosts that Tailscale reports offline. Hosts it does
not list are still contacted. `doctor`, `ports`, and `move` always try SSH.

## Permitted differences

- Config and setup diagnostics. Missing explicit or default config is an
  error, not a silent hop to another file.
- Consistent early rejection of invalid or out-of-range ports and option-like
  host targets.
- Managed-process delete protection. Identify the managed job or its direct
  SSH child, not just a matching port number. `fleet tunnel pause PORT` is the
  guidance for a verified managed forward. PID deletion of that process is
  refused. A paused managed port occupied by an unrelated ad-hoc forward is
  not labeled owned. Supervisor `none` keeps unmanaged behavior. If an active
  launchd mapping may own a candidate but its snapshot cannot be read,
  deletion is refused rather than guessed.

No other silent redesign.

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

This extraction does not resolve port conflicts with unrelated local or remote
services. Host-wide `fleet doctor` can fail while one mapping works correctly.
Doctor distinguishes TCP listening from expected-app readiness. A local
listener is not end-to-end health. Remote probes still use Bash plus `timeout`
on the remote host.

## Not in this package

- Herdr orchestration. This CLI does not start or manage Herdr sessions.
- Agent orchestration beyond `move`. Fleet does not start new agents, send
  keystrokes to them, or read pane output. Agents report through `fleet hook`.
- A private tmux server. Fleet uses each host's default tmux server so every
  machine sees the same sessions.
- Workspace state, dynamic tunnel installation, or a second supervisor.
- Personal inventory, SSH keys, known hosts, or `FLEET.md`.
- Windows.

Nix-wrapped binaries get OpenSSH, tmux, lsof, and Linux process tools on PATH.
A Cargo-installed binary reports missing SSH, tmux, process-list, and signal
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
and must not build a Darwin Rust package to do that. A Linux-only pass is not
Darwin runtime verification. Until macOS package and launchd tests actually
run, the cross-platform gate is BLOCKED.

Installed cutover is a later approval. The Rust runner changes LaunchAgent
`ProgramArguments` and may restart existing jobs on activation. That is not
disruption-free. Keep the labels.

## Local work and hook identity

`job` (alias `jobs`), `workflow`, `inbox` and `handoff` bypass host configuration.
Their state and exit codes are described in [Local work](local-work.md).
Herdr is optional. Only interactive inbox focus changes a Herdr selection.
`FLEET_UNATTENDED=1` disables the desktop command before config lookup.

Hook records accept an optional revision counter. Older records remain
readable. A clear can specify `--agent` and must match all supplied identities.
Moves preserve the source on ambiguous identity or a shared tmux session.
See [Agent status and session move](agents.md).
