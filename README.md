# Fleet

A command-line tool for working across a handful of your own machines: a
laptop, a desktop, a home server, a cloud box. Typically they're all on one
[Tailscale](https://tailscale.com) network.

You declare your machines once. Fleet then lets you:

- **See everything at once:** which machines are online, their tmux
  sessions, and what your coding agents (Claude Code, Codex, …) are doing on
  each one.
- **Jump in:** attach to a machine's persistent tmux session, open a shell,
  or run a one-off command.
- **Move work around:** copy files, forward ports, keep localhost tunnels
  alive, and hand an idle agent session, with its whole conversation, to
  another machine.

Fleet sits on tools you already trust: **OpenSSH** for every connection,
**tmux** for persistent sessions, and **launchd** on macOS to supervise
tunnels. There is no daemon, no server, and no agent to install on the
remote side. Your `~/.ssh/config`, keys, and Tailscale setup keep working
exactly as they do today.

```console
$ fleet status
Current machine: laptop

HOST               NETWORK    PATH                  FLEET     SESSIONS                     AGENTS
laptop             self       -                     2.0.0     main*                        -
workbox            online     direct                2.0.0     main,agents                  ▲ needs you 1, ✓ done 1
homeserver         offline    seen 2026-10-01 08:30 -         offline                      ?

HOST               SESSION        STATE         AGENT    AGE   DETAIL
workbox            agents         ▲ needs you   claude   2m    permission: Bash
workbox            main           ✓ done        codex    40m   Release notes drafted
```

## A quick tour

```sh
fleet                                   # list declared hosts
fleet status                            # online state, tmux sessions, agents
fleet repos                             # Git checkouts under configured roots
fleet ssh workbox                       # attach to workbox's tmux session "main"
fleet ssh workbox agents --forward 5173 # another session, with a port forward
fleet run workbox make test             # one-off command over SSH
fleet copy -r ./site workbox:/tmp/site  # scp-style copy, through Fleet's names
fleet ports workbox                     # what is listening there
fleet forward workbox 3000 3000         # forward a port to localhost
fleet computer laptop                   # Cua Driver MCP server on a GUI host
fleet doctor                            # check SSH, tunnels, tmux on every host

# Pick a machine by what it is, not by name:
fleet run "$(fleet pick --where '!local,long_running_agents,online')" make test

# Coding agents across machines:
fleet agents                            # every agent, on every host
fleet move workbox agents laptop        # continue an idle agent session elsewhere
```

Most commands take `--json` for scripts and agents. Run `fleet --help` or
`fleet <command> --help` for the full reference.

## Install

Fleet runs on macOS (Apple Silicon) and Linux (x86_64). It needs OpenSSH and
tmux; the Nix package brings both.

**Nix**, to try it:

```sh
nix run github:maximilianpw/fleet/v2.0.0 -- --help
```

**Nix flake input**, with the Home Manager module that writes the config for
you:

```nix
{
  inputs.fleet.url = "github:maximilianpw/fleet/v2.0.0";

  # in a Home Manager configuration:
  imports = [inputs.fleet.homeManagerModules.default];
  programs.fleet = {
    enable = true;
    package = inputs.fleet.packages.${pkgs.stdenv.hostPlatform.system}.fleet;
    settings = { /* same fields as config.toml below */ };
  };
}
```

**From source**, with exactly [Blood](https://github.com/anomalyco/blood) 0.0.19 (macOS
on Apple silicon, or x86-64 Linux with AVX2):

```sh
git clone https://github.com/maximilianpw/fleet && cd fleet
blood build fleet.main -o fleet
blood build fleet_tunnel_runner.main -o fleet-tunnel-runner
```

Releases up to v1.1.0 were written in Rust and still install with Cargo from
their tags.

Shell completions: `fleet completions bash|zsh|fish`. The Nix package
installs them for you.

**Agent skill**, so coding agents know how to drive Fleet, with the
[Skills CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add maximilianpw/fleet --global --skill remote-development --yes
```

## Configure

Fleet reads one TOML file, by default `~/.config/fleet/config.toml`. Each host
names the SSH destination Fleet should use, so anything `ssh` can reach works:
a Tailscale MagicDNS name, an `~/.ssh/config` alias, or an IP address.

```toml
schema_version = 1
current_host = "laptop"          # which entry is this machine

[hosts.laptop]
ssh_target = "laptop"
aliases = []
os = "darwin"
role = "interface"
user = "developer"
client_enrolled = true
gui = true
long_running_agents = false

[hosts.workbox]
ssh_target = "workbox"           # e.g. a MagicDNS name or ssh alias
aliases = ["dev"]
os = "linux"
role = "compute"
user = "developer"
client_enrolled = true
gui = false
long_running_agents = true       # OK for unattended agent work
repo_roots = ["~/src"]           # optional, used only by fleet repos
```

Check it with `fleet config validate`. The fields, optional overrides (tmux
command and session, forward targets, T3 Code port, Tailscale name), and
supervised tunnels are described in
[docs/configuration.md](docs/configuration.md). A commented example lives in
[cli/examples/config.toml](cli/examples/config.toml).

Tailscale is optional. With it, `fleet status` shows whether each host is
online and whether the connection is direct or relayed, and `--where online`
filters by it. Without it, everything else works the same.

## Git checkouts across hosts

```sh
fleet repos                                   # work and discrepancies first
fleet repos --all                             # include clean matches
fleet repos inspect app --json                 # branches, operations, stashes, hooks
fleet repos diff app                           # counts by checkout
fleet repos diff app --files --host dev        # include paths on one host
fleet repos status dev --json                 # one inventory alias
fleet repos --where 'os=linux' --root '~/src' # override roots on those hosts
```

Fleet checks each root and its immediate children, not the entire home
folder. Hosts without [repo_roots](docs/configuration.md#repository-roots)
are listed but not queried. Remote machines need Git, not Fleet.

Identify a project by its origin, such as `github.com/team/app` or
`tangled.org/team.example/app`. A short name such as `app` works when it
matches one project across the selected hosts. To group renamed or related
origins, use [explicit aliases](docs/configuration.md#repository-aliases).

Each checkout shows its branch, commit and local work. **Ahead/behind uses
cached refs.** Two machines can both show zero ahead and behind while running
different commits. Use `compare` to check. Use `doctor` to investigate a
missing upstream or an origin that stopped working after an account rename.

```sh
fleet repos compare --root '~/src'
fleet repos doctor dev --checkout '~/src/app'
# Optional: contact this trusted checkout's Git server, without fetching.
fleet repos doctor dev --checkout '~/src/app' --verify-remotes

# Preview on the machine with the checkout. Only --apply changes local config.
fleet repos fix '~/src/app' --from https://forge.example.test/old/app.git --to https://forge.example.test/new/app.git
```

See the [four-slide demo](docs/fleet-repos.html) or the
[JSON and safety reference](docs/compatibility.md#repository-commands).

## Local jobs and handoffs

Start a check, keep working in the same terminal and return to the result.

```sh
id=$(fleet job start --name tests -- cargo test --locked)
fleet inbox --watch
fleet job wait "$id"
fleet handoff --goal "Review the test results" --next "Resolve any failures"
```

Use `fleet workflow list` for the checks defined in this checkout. See
[Local work](docs/local-work.md) for private logs, cancellation, unread
results, Herdr focus and checkout verification.

## Coding agents

Fleet doesn't run agents. It shows what they're doing and moves them. Each
agent reports its state through a hook that calls `fleet hook set --state
running|needs-input|done|idle`. Claude Code and Codex hooks can pass their
event JSON straight through. `fleet agents` and `fleet status` then show every
agent on every machine, with what it's working on or waiting for.

`fleet move HOST SESSION TARGET` hands an idle agent to another machine. It
first checks that the work is committed and pushed. It then checks out the
same branch on the target, copies the conversation transcript, and resumes
the agent in a tmux session of the same name there. Fleet closes only a verified sole source pane after the new session starts.

Hook setup and the exact move rules are in [docs/agents.md](docs/agents.md).

## How it works

- **Every connection is plain OpenSSH.** `fleet ssh`, `shell`, `run`, `copy`,
  `forward`, and `computer` replace themselves with `ssh` or `scp`. Signals, exit codes,
  and terminal handling are OpenSSH's own.
- **Multi-host queries run in parallel** (`status`, `agents`, `doctor`,
  `ports`, `move`). Each sends one POSIX `sh` script per host. Repeated
  queries to a host share one SSH connection for 60 seconds. The scripts are
  quoted to work behind bash, zsh, or fish login shells.
- **Tunnels on macOS** can be supervised by launchd with automatic
  reconnects, and paused or resumed with `fleet tunnel`.
- **State is minimal:** one host config, local job and agent records under
  `~/.local/state/fleet/`, and SSH control sockets. Fleet never edits your
  SSH config.

## Repository layout

This repository is a small monorepo:

| Path | What |
| --- | --- |
| `cli/` | The Fleet CLI, written in Blood, and its tests ([map of the code](cli/README.md)) |
| `tunnel-runner/` | The small program launchd runs for each managed tunnel |
| `nix/` | Nix packages, the Home Manager module, NixOS modules and tests |
| `apps/cliproxy-ui/` | A management UI for CLIProxyAPI, packaged as one HTML file |
| `services/cliproxy-quota/` | A quota endpoint for CLIProxyAPI ([README](services/cliproxy-quota/README.md)) |
| `docs/` | Configuration, agents, compatibility, and migration notes |
| `skills/` | The `remote-development` agent skill for driving Fleet |

The CLIProxy pieces are packaged here for convenience and are independent of
the CLI.

## Development

Run these inside `nix develop`.

```sh
blood pkg fetch
blood check
blood build fleet.main -o result-fleet
FLEET_BIN=$PWD/result-fleet blood test cli tunnel-runner
nix build path:$PWD#fleet --no-link
alejandra --check flake.nix nix
```

The tests never contact real hosts. They use temporary home directories and
fake `ssh`, `tmux`, and `tailscale` executables. Building the
Nix package runs the whole suite, and CI does that on Linux and macOS. The full check list
is in [AGENTS.md](AGENTS.md).

## Docs

- [Configuration](docs/configuration.md)
- [Agent status and session move](docs/agents.md)
- [Compatibility](docs/compatibility.md): the behavior Fleet guarantees and
  why
- [prox backend and ClickHouse on NixOS](docs/cliproxyapi-nixos.md): preserve
  existing auth files while enabling database-backed quota statistics
- [Migration baseline](docs/migration-baseline.md) and
  [monorepo migration plan](docs/monorepo-migration-plan.md)

## License

Fleet itself has no license file. That is a deliberate decision by the owner,
not an omission, so default copyright applies. The UI in `apps/cliproxy-ui/`
keeps its upstream MIT license.
