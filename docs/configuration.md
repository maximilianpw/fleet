# Configuration

Fleet reads one TOML file. It does not merge files, guess the current host from
the machine hostname, or write config back.

## Lookup order

1. `--config PATH`
2. `FLEET_CONFIG`
3. `$XDG_CONFIG_HOME/fleet/config.toml`
4. `$HOME/.config/fleet/config.toml`

A missing `--config` or `FLEET_CONFIG` path is an error. A missing default file
is a setup error for operational commands. `help`, `--version`, and
`completions` work with an empty HOME.

```sh
fleet --config ./cli/examples/config.toml config validate
```

Exit 0 if the file is valid. Exit 2 if it is invalid. The command does not
spawn SSH, tmux, launchctl, or other operational subprocesses.

## Schema

`schema_version` must be `1`. Unknown fields fail. Required top-level fields
are `schema_version`, `current_host`, and `hosts`. `tunnels` defaults to
`supervisor = "none"` and no mappings.

`current_host` is a canonical key in `hosts`. Local vs remote dispatch uses
that key and its aliases. It is not inferred.

### Hosts

Required host fields:

| Field | Meaning |
| --- | --- |
| `ssh_target` | OpenSSH destination or alias. One argument. No leading `-`, no control characters. |
| `aliases` | Alternate names. Unique across canonical keys and aliases. |
| `os` | Free-form metadata. Unknown strings are allowed. |
| `role` | Shown by `list`. |
| `user` | Display metadata. Not an SSH `User` override. OpenSSH still owns login, port, and identity. |
| `client_enrolled` | Outbound identity enrolled. `list` prints yes or no. |
| `gui` | GUI or screenshot surface; `fleet computer` requires it. |
| `long_running_agents` | Whether unattended agent work should run here. |

Optional host fields, with runtime defaults:

| Field | Default |
| --- | --- |
| `display_target` | `ssh_target` |
| `tmux_target` | unset; Fleet runs an explicit remote tmux command through `ssh_target` |
| `forward_target` | `ssh_target` |
| `tmux_command` | `tmux` |
| `tmux_session` | `main` |
| `t3code_port` | unset; `fleet t3` requires it |
| `tailscale_name` | unset; `status` matches the host name, `ssh_target`, and `display_target` against Tailscale peers |
| `repo_roots` | `[]`; roots for `fleet repos` on this host |
| `alias_targets.<alias>` | inherit canonical targets |

Nix sets `display_target` to the inventory hostname so `list` can show the
real target while `ssh_target` stays a short alias. When `tmux_target` is set,
the no-session SSH path uses it. That is how generated `tm-HOST` aliases keep
working. Otherwise Fleet builds an explicit remote tmux command.

`alias_targets` keys must be declared aliases. Each record may override
`ssh_target`, `tmux_target`, and `forward_target`. Unspecified fields inherit
the canonical host. Ordinary manual configs can omit the table. Nix emits
explicit triples for every remote alias so `fleet ssh dev` can stay
`ssh tm-dev` instead of silently becoming `ssh tm-workbox`.

Local `fleet ssh` uses PATH `tmux` and session `main`, even if remote metadata
names another executable or session.

`fleet copy` resolves canonical names and aliases through `ssh_target`. Unlike
shell, run, and ad-hoc forward, copy requires declared host metadata; an
unknown `HOST:PATH` endpoint is rejected before `scp` starts.

`tailscale_name` is the peer's Tailscale HostName or MagicDNS name. If the
tailnet lists more than one node for a machine, Fleet prefers the online one;
set `tailscale_name` to a node's MagicDNS name to pin that node. It only
affects presence in `fleet status`, `fleet repos`, `fleet agents`, and
`--where online`. Fleet still connects through `ssh_target`.

### Repository roots

Add `repo_roots = ["~/src", "~/other projects"]` inside a host table (before
any alias subtables). Home Manager uses the same field. No roots means no
scan. One or more `--root PATH` options **replace** the list on every selected
host for that invocation. Quote `'~/src'` so each host uses its own home.

Use up to 16 literal absolute or `~/` paths (8192 bytes total). A trailing
slash is fine. Don't use `/` or `~` alone, empty components, `.` or `..` components,
backslashes, or control characters. Fleet doesn't expand variables or globs.
Use trusted checkout directories, not URLs or credentials. Reports include
paths, branch names and normalized origin identities. Only `repos diff
--files` includes changed filenames. Fleet omits raw remote URLs and stderr.

Fleet inspects up to 256 directories per host across the roots and their
immediate children. It checks explicit roots first and divides the remaining
budget evenly among them. It skips symlinks, newline-containing names, and bare
repositories. A `.git` file counts, so linked worktrees appear separately.
Each host has a 20-second query deadline. Finished rows survive a timeout.
Where `timeout` is installed, each `git status` also has a five-second limit.
If discovery is truncated, rerun
with narrower roots. Missing, unreadable, or symlinked roots are reported.

### Repository aliases

Fleet groups checkouts by normalized origin, not directory name. If you've
confirmed that two addresses refer to one project, you can declare that in
the top-level `repo_aliases` table. Home Manager accepts the same mapping.

```toml
[repo_aliases]
"tangled.org/old.example/app" = "tangled.org/new.example/app"
"github.com/team/app" = "tangled.org/new.example/app"
```

Use a lowercase host followed by the case-sensitive path, without a scheme,
credentials or the trailing `.git`. A `did:plc:` owner must have 24 lowercase
base32 characters after the prefix. Chains and cycles are invalid. An alias
only groups observations for comparison, inspection and diff. It never
rewrites a URL, redirects a live check, copies commits or links accounts.

### Tunnels

```toml
[tunnels]
supervisor = "none" # or "launchd"
mappings = []
```

A mapping is:

| Field | Meaning |
| --- | --- |
| `host` | Remote canonical name or alias. Never the current host. |
| `local_port` | `1..65535`, unique among mappings. |
| `remote_port` | `1..65535`. |
| `remote_host` | DNS or IPv4-ish name, usually `localhost`. Required in TOML. IPv6 literals are out of scope. |
| `label` | launchd identifier. Required in TOML. |

All five fields are required in a hand-written file. The Home Manager module
fills in `remote_host = "localhost"` and
`label = "org.nix-community.home.fleet-tunnel-PORT"` when they are omitted
from `programs.fleet.settings`.

Plist paths come from the runtime `HOME`, not a path baked into the package.
Labels use a restricted identifier syntax. Renaming a label is a behavioral
change: launchd stores pause state against the label, outside the plist.

`supervisor = "none"` may still list mappings as unsupervised. It does not
own processes. Ad-hoc `forward` remote targets are data inside one `-L`
argument and may use bracketed address forms. Mapping and doctor targets use
the stricter DNS/IPv4 check above.

## Home Manager

```nix
{
  imports = [inputs.fleet.homeManagerModules.default];
  programs.fleet = {
    enable = true;
    package = inputs.fleet.packages.${pkgs.stdenv.hostPlatform.system}.fleet;
    settings = {
      schema_version = 1;
      current_host = "laptop";
      hosts = {
        laptop = {
          ssh_target = "laptop";
          aliases = [];
          os = "darwin";
          role = "interface";
          user = "developer";
          client_enrolled = true;
          gui = true;
          long_running_agents = false;
        };
        workbox = {
          ssh_target = "workbox";
          aliases = ["dev"];
          os = "linux";
          role = "compute";
          user = "developer";
          client_enrolled = true;
          gui = false;
          long_running_agents = true;
        };
      };
      tunnels.supervisor = "none";
    };
  };
}
```

Field names are the TOML names. There is no camelCase translation layer.

The module writes `xdg.configFile."fleet/config.toml"` and installs exactly
one `fleet` package. On Darwin, `tunnels.supervisor = "launchd"` also
declares `launchd.agents."fleet-tunnel-PORT"` with Label
`org.nix-community.home.fleet-tunnel-PORT`. Linux configs do not install
those jobs.

Each tunnel agent starts at load and uses
`KeepAlive.SuccessfulExit = false`. This is a crash fallback for the runner;
the primary transport recovery mechanism is inside `fleet-tunnel-runner`.
After an unexpected SSH exit, SSH spawn failure, or failed startup-listener
check, the runner reaps its owned child, waits 30 seconds, and tries again. The
wait is interruptible, and a healthy SSH child has no lifetime limit. The
30-second runner delay and launchd `ThrottleInterval` intentionally match.

`fleet tunnel pause PORT` disables and boots out the job, terminating the
long-lived runner and preventing its internal retry loop from continuing.
`fleet tunnel resume PORT` re-enables it before bootstrap or kickstart. The
launchd fallback remains useful if the runner itself crashes, but a domain-wide
on-demand-only state can defer that fallback; the plist policy cannot override
domain scheduling.

After a package transition changes a job's `ProgramArguments`, launchd may
leave the replacement job loaded but stopped or uninitialized. Inspect
`launchctl print gui/$UID/org.nix-community.home.fleet-tunnel-PORT` and verify
a fresh, non-multiplexed SSH connection first. `fleet tunnel resume PORT` then
enables and kickstarts that exact loaded job; it does not delete the plist or
kill an unrelated listener. Needing this on an unchanged later activation is a
launchd activation defect rather than expected steady state.

It does not generate SSH identities, overwrite `~/.ssh/config`, register
Herdr machines, or install public keys. Personal inventory, trust, and
`hosts.json` / `FLEET.md` exports stay in the consumer.

### Nix projection

| Personal source | Runtime field |
| --- | --- |
| hostname / inventory key | `current_host` / hosts table key |
| remote inventory key | `ssh_target`, never `host.hostName` |
| `host.hostName` | `display_target` |
| `host.user`, role, aliases, os, gui | `user`, `role`, `aliases`, `os`, `gui` |
| `host.client != null` | `client_enrolled` |
| `host.longRunningAgents` | `long_running_agents` |
| `host.tmuxCommand`, `tmuxSession`, optional `t3codePort` | `tmux_command`, `tmux_session`, optional `t3code_port` |
| remote canonical key or alias token | `ssh_target = token`, `tmux_target = tm-token`, `forward_target = fleet-forward-token`, with `alias_targets` for aliases |
| `localInventoryHost.darwin` | `tunnels.supervisor` `launchd` or `none` |
| mapping host, localPort, remotePort, remoteHost or localhost | `host`, `local_port`, `remote_port`, `remote_host` |
| mapping localPort | `label` `org.nix-community.home.fleet-tunnel-PORT` |

`list` keeps column order `HOST USER TARGET ROLE CLIENT ALIASES`, sorts
canonical names, joins aliases with commas and no spaces, and prints client
enrollment as `yes` or `no`.

## Validation before spawn

Fleet rejects, before starting a subprocess:

- unsupported schema version or unknown fields (the message names the full key, such as `hosts.a.guy`)
- duplicate aliases or missing required fields
- ports outside `1..65535` or duplicate managed local ports
- mapping host that is undeclared or is the current host
- option-like SSH targets and control characters
- unsafe remote-host syntax on managed and doctor targets

SSH targets are individual arguments. Configuration text is not expanded as
shell.

## Runtime state

Fleet reads no other configuration file. Two directories hold runtime state:

| Path | Contents |
| --- | --- |
| `$XDG_STATE_HOME/fleet/agents/` (default `~/.local/state/fleet/agents/`) | One JSON record per agent, written by `fleet hook`. See [agents.md](agents.md). |
| `$XDG_RUNTIME_DIR/fleet/ssh/` (else `~/.cache/fleet/ssh/`) | SSH control sockets shared by multi-host queries for 60 seconds. |

If the control socket path would exceed the Unix socket limit, queries use
unshared connections instead.
