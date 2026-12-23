# Fleet

Monorepo for operational software: the Blood CLI with an optional Home Manager
module, the CLIProxy management UI, and the CLIProxy quota service with its
NixOS module. OpenSSH, tmux, and launchd stay the
CLI backends. Personal inventory, trust, and machine configuration stay in the
consumer Nix config. Staged migration status:
[docs/monorepo-migration-plan.md](docs/monorepo-migration-plan.md).

Read [docs/configuration.md](docs/configuration.md) before changing the TOML
schema, lookup order, or `programs.fleet.settings`. Read
[docs/compatibility.md](docs/compatibility.md) before changing command
dispatch, SSH argv, doctor, or launchd labels. Read
[docs/migration-baseline.md](docs/migration-baseline.md) before claiming
parity with the Bash sources.

## Safety

Use fictional hosts, temporary HOME/config/state, fake executables on a test
PATH, or child processes this task created. Disposable Nix and Blood checks
are in bounds.

Production executable selection must not depend on fixture-only environment
variables. Configured launchd behavior is tested with a fake backend on
Linux. That is not a claim that real launchd exists there.

Public examples and tests use fictional hosts and temporary paths. Personal
inventory, keys, and absolute developer paths stay out of this repository.
Fleet's own licensing stays unset; there is no root LICENSE file.
`apps/cliproxy-ui/LICENSE` is the UI's upstream MIT license. Keep it.

## Commands

From the repo root, inside `nix develop` (it provides Blood, a linker, fish,
git and bun). Done means exit 0.

```sh
blood pkg fetch
blood check
blood build fleet.main -o result-fleet
FLEET_BIN=$PWD/result-fleet blood test cli tunnel-runner
```

The Nix package runs that test line too. Without `FLEET_BIN`, the tests in
`cli/tests/program_tests.blood` pass without doing anything. Rebuild the
program first, or they test the old one. The suite needs real git, fish, lsof
and ps, and fails without them.
Blood has no formatter yet. `blood lint` gives advice; it is not a gate.

Nix, on Linux:

```sh
nix build path:$PWD#fleet path:$PWD#checks.x86_64-linux.fleet path:$PWD#checks.x86_64-linux.home-manager --no-link
alejandra --check flake.nix nix
```

UI, from the repo root:

```sh
nix build path:$PWD#cliproxy-ui path:$PWD#checks.x86_64-linux.cliproxy-ui --no-link
```

Or `bun install --frozen-lockfile && bun run verify` in `apps/cliproxy-ui`.

After changing `apps/cliproxy-ui/bun.lock`, set both hashes in
`nix/packages/cliproxy-ui.nix` to `lib.fakeHash` and rebuild to get the new
values. The `--os`/`--cpu` overrides let both be computed on Linux.

Quota service (the `-nixos` check boots a VM and needs KVM):

```sh
nix build path:$PWD#cliproxy-quota path:$PWD#checks.x86_64-linux.cliproxy-quota path:$PWD#checks.x86_64-linux.cliproxy-quota-nixos --no-link
```

Or `bun install --frozen-lockfile && bun run check` in
`services/cliproxy-quota`. Its tests never contact provider APIs; inject
`fetch` and use temporary credential directories. Keep the
`/quota/v1/{claude,codex,xai}` contract in its README stable.
After changing `services/cliproxy-quota/bun.lock`, set the one hash in
`nix/packages/cliproxy-quota.nix` to `lib.fakeHash` and rebuild to get the
new value.

Customized proxy backend and ClickHouse integration, on Linux:

```sh
nix build path:$PWD#cliproxyapi path:$PWD#checks.x86_64-linux.cliproxyapi-nixos --no-link
```

See [docs/cliproxyapi-nixos.md](docs/cliproxyapi-nixos.md) before changing backend
pins, runtime config, auth-directory handling, or database initialization. The
module reuses existing runtime credentials; host adoption and activation remain
in the consumer config. Never copy auth files or secret values into the store.

Blood is pre-alpha and changes between releases, so the compiler, `package.lock`
and `nix/packages/fleet.nix` move together. To update: change the version and
hashes in `nix/packages/blood.nix`, run `blood pkg update`, then set
`outputHash` in `nix/packages/fleet.nix` to `lib.fakeHash` and rebuild to get
the new value. Read `blood guide` rather than relying on memory of the language.

`fleet --config PATH config validate` is the config bridge: exit 0 valid,
exit 2 invalid, no SSH or supervisor spawn. Help, version, and completions
succeed with an empty HOME.

Keep source control local until a commit is requested. Host activation, live
launchctl, and publishing are separate approvals.

## Layout

- `workspace.blood`, `package.lock`: Blood workspace of `cli/` and `tunnel-runner/`
- `cli/README.md`: the map of the CLI's code; keep it true when files move
- `cli/src/`: one namespace, `fleet`, in a folder per topic, with tests beside the code. File
  names are unique, because folders do not change what code is called. `main.blood` is the only
  place that turns an `Error` into a message and exit code
- `cli/tests/`: tests of whole commands. `world_tests.blood` has the fake machine and shared
  helpers; `program_tests.blood` drives the built program named by `FLEET_BIN`
- `tunnel-runner/`: the `fleet-tunnel-runner` entry point; its logic is `cli/src/tunnels/runner.blood`
- `cli/examples/config.toml`: manual file, `supervisor = "none"`
- `skills/remote-development/SKILL.md`: agent skill installed by the Skills
  CLI; update it when a command's behavior or safety rules change
- `apps/cliproxy-ui/`: React/Vite management UI, built to one HTML file
- `services/cliproxy-quota/`: quota endpoint and `cliproxyapi-util`, run by Bun
- `nix/packages/blood.nix`: the pinned compiler, from its release files
- `nix/packages/fleet.nix`: both binaries, completions, wrapped PATH
- `nix/packages/cliproxy-ui.nix`: `$out/share/cliproxy-ui/management.html`
- `nix/packages/cliproxyapi.nix`: pinned customized backend, quota schema and API docs
- `nix/modules/cliproxyapi.nix`: backend and optional loopback ClickHouse initialization
- `nix/packages/cliproxy-quota.nix`: `cliproxy-quota-server`, `cliproxyapi-util`
- `nix/modules/cliproxy-quota.nix`: `nixosModules.cliproxy-quota`, unit `cliproxyapi-quota`
- `nix/tests/cliproxy-quota.nix`: NixOS VM test for that module
- `nix/tests/cliproxyapi.nix`: NixOS VM test for the backend with ClickHouse
- `nix/modules/home-manager.nix`: `programs.fleet.enable`, `.package`, snake_case `.settings`
- `.tangled/workflows/ci.yml`: Linux Blood check, UI verification and Nix package checks
- `.github/workflows/check.yml`: macOS Nix checks, which run the CLI's tests,, Linux KVM tests

Each package's Nix source is scoped to its own directory, so editing one
package does not rebuild the others. The UI version string is
`cliproxy-ui-<Fleet short rev>`, supplied by the flake. Never derive it from
git tags; those version the CLI.

`fleet` is the public CLI. `fleet-tunnel-runner` is the supervisor entry
point: local port, then SSH arguments. Keep that argv stable.

New public examples use fictional names and temporary paths.
