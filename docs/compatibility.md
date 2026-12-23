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

Internal reconnect is an intentional reliability change, not preserved
Bash behavior. Live Joyce acceptance showed that launchd could leave a failed
runner stopped in GUI-domain `on-demand-only` mode. The runner therefore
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

`status`, `repos`, `agents`, `ports`, `move`, and doctor's tmux/fleet check run POSIX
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
out, presence is `unknown`; only `--where online` then fails. `status`, `repos`,
and `agents` do not contact hosts that Tailscale reports offline. Hosts it does
not list are still contacted. `doctor`, `ports`, and `move` always try SSH.

## Repository commands

`fleet repos [status|compare|doctor] [HOST...] [--where EXPR] [--root PATH]... [--all] [--json]`
uses the host selection and SSH options of `fleet status`. Each selected host
with roots gets one probe unless offline. The current machine runs it locally.
The probe needs Git with porcelain v2 and ahead/behind support, `find` with
depth limits, and `awk`. See [repository roots](configuration.md#repository-roots).

Status, comparison and default diagnostics use cached refs. No command fetches,
pushes or mirrors. The probe disables optional Git locks, lazy fetching,
fsmonitor, hooks, external clean/process filters and Git transports. It does
not recurse into submodules. Where these restrictions make the worktree
uncertain, `dirty` is null, not false. Inspect submodules separately.

The default human view groups different observed HEADs and summarizes
remaining clean checkouts that match their cached upstream. Use `--all` for
the full list. JSON always includes all selected hosts and checkouts.

### Reading JSON

A report exits 0 even with failed hosts. Invalid selection, configuration and
arguments exit 2. Check these fields before drawing conclusions:

- `current_host` and `hosts` identify the inventory. Host `state` is `scanned`,
  `unconfigured`, `offline`, `unreachable`, `auth`, `timeout`, `no_git` or
  `probe_failed`. Only `scanned` includes `checkouts`. Inspect `timed_out`,
  `unavailable_roots` and `truncated_roots` for partial results.
- Each checkout has `path` and `status`. An `error` has a safe `reason` such as
  `invalid_or_untrusted`, `not_checkout`, `unsupported_git` or `timeout`. An `ok`
  row has `branch` (null when detached), `head` (full commit ID or null when
  `unborn`), `dirty`, `unverified_reason` and `untracked`.
- `upstream.state` is `none`, `missing` (named but not comparable) or `cached`.
  Only `cached` includes `ahead`, `behind` and the tracking ref's `commit`.
- `origin` is a normalized host/path, `absent` or `unsupported`. Fleet accepts
  conventional HTTPS, SSH and `git@host:path` addresses. It folds hostname case
  and strips a trailing `.git`. It excludes credentials, custom ports, query
  strings, URL rewrites that change the fetch URL, and multiple origin URLs.
  Keep secrets out of host, path, branch and repository names.
- `compare` adds `groups` by origin with `members` and `comparison`:
  `single`, `incomplete`, `same_head` or `different_heads`. These describe
  observed commits, not branch alignment, ancestry, remote freshness or worktree
  equality. Unidentified checkouts stay in `hosts` and are never grouped by name.
- `doctor` adds `findings` for successfully inspected rows. Host and checkout
  failures still appear in `hosts`. Missing tracking refs do not prove deletion.

### Inspecting one project

`fleet repos inspect NAME` and `fleet repos diff NAME [--files]` accept
`--host HOST` and `--root PATH` repeatedly, plus `--where EXPR` and `--json`.
Use a normalized identity or an unambiguous final path component. Ambiguous
short names exit 2 with candidate identities before requesting details.
A full identity can return zero matches. For a short name with no match,
Fleet exits 2 rather than inventing an identity. Offline machines may hide
another match. Use the full identity for automation.

Both commands first scan the selected inventory. A second bounded query on
each matching host rechecks the origin and HEAD before collecting details.
The observations are not atomic. A failed or interrupted second pass leaves
completed rows intact and marks missing details as unavailable.

- `observed_at` is the report time in Unix seconds, not the last fetch time.
  `inventory_complete` covers selected host scans and identity matching,
  not branch, file or agent completeness. Read each checkout's `details.risks`
  and the top-level `risks`. `next_actions` contains read-only argument arrays,
  not shell commands. Keep the same configuration when following them.
- `inspect` reports up to 64 local branches and 32 KiB of branch records,
  with `branches_truncated` when capped. Tracking compares against cached
  refs. Stashes belong to the whole repository, not each worktree. Merge,
  rebase, bisect, cherry-pick, revert and sequencer markers are worktree-local.
- Agent reports match hook working directories at or beneath the checkout.
  These are last reports with timestamps, not verified liveness. Null means
  unknown, including hosts without a compatible Fleet, unreadable records or
  a state directory over 128 entries. An empty list means no matching report.
  Inspection never prunes records or includes tasks, prompts or session IDs.
- `details.changes` counts staged, unstaged, unmerged and untracked paths.
  One file can count as staged and unstaged. Renames count as delete/add.
  Uncertain filters, submodules or failed probes produce null, not zero.
  `--files` includes Git XY codes and up to 128 paths or 32 KiB of quoted
  path data per checkout. Check `truncated`. A non-UTF-8 path can make details
  unavailable. `possible_overlaps` means the same relative path appeared in
  multiple file lists, not that there is a merge conflict. Summary mode
  doesn't collect names for comparison. No patches, file contents or commit
  subjects are returned.

### Checking an origin

`fleet repos doctor HOST --checkout PATH` checks one exact checkout, ignoring
inventory roots and skipping children. Only adding `--verify-remotes` allows
a read-only `git ls-remote` against that checkout's origin. Use it only on a
trusted checkout whose configured destination you intend to contact. Fleet
runs the check on that host outside the checkout, without interactive prompts,
Git config, credential helpers, redirects, SSH config, agent access or agent
forwarding. SSH requires a known host key and a usable default identity.
Private HTTPS origins can fail because the check is anonymous.

`verification` is `not_checked`, `skipped`, `failed` or `reachable`. The top-level
`remote_verified` is true only after success. Failure can mean a stale URL,
network failure or insufficient access. Success does not refresh refs or prove
push permission.

### Changing a local origin

`fleet repos fix PATH --from URL --to URL [--apply] [--json]` accepts only one
trusted, standalone local checkout and a single literal origin. Use public,
credential-free addresses. The preview shows the protocol and normalized
identity. Only `--apply` takes Git's config lock, checks the exact old URL,
edits a copy with Git's `--fixed-value` option, and replaces the local config.
It refuses symlinks, shared worktrees, explicit push URLs and URL rewrites.
The new origin affects future pushes as well as fetches. No Git server is
contacted. Recheck the checkout after an interrupted repair. A refused repair
exits 2.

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
Darwin runtime verification. Until macOS package and launchd tests actually
run, the cross-platform gate is BLOCKED. The Blood rewrite reopened this gate:
on Linux its macOS code was only compiled, not linked or run.

Installed cutover is a later approval. The runner changes LaunchAgent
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
