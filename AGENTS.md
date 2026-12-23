# Fleet

Monorepo for operational software: the Fleet CLI, written in Blood, with an
optional Home Manager module; the CLIProxy management UI; and the CLIProxy
quota service with its NixOS module. OpenSSH, tmux and launchd stay the CLI's
backends. Machine inventory, trust and host configuration stay in the consumer's
Nix config.

Read before changing:

- the CLI's code: [cli/README.md](cli/README.md), the map
- the TOML schema, lookup order or `programs.fleet.settings`:
  [docs/configuration.md](docs/configuration.md)
- command dispatch, SSH argv, doctor or launchd labels:
  [docs/compatibility.md](docs/compatibility.md)
- `fleet repos`: [docs/repos.md](docs/repos.md)
- `fleet hook` or `fleet move`: [docs/agents.md](docs/agents.md)
- `job`, `inbox`, `workflow` or `handoff`: [docs/local-work.md](docs/local-work.md)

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

## Writing Blood

Blood is pre-alpha and changes between releases, so the compiler, `package.lock`
and `nix/packages/fleet.nix` move together. To update: change the version and
hashes in `nix/packages/blood.nix`, run `blood pkg update`, then set
`outputHash` in `nix/packages/fleet.nix` to `lib.fakeHash` and rebuild to get
the new value. Read `blood guide` rather than relying on memory of the language.

- Follow the shape **ask, read the answer, decide, print**. Reading, deciding and
  printing are plain functions with no `needs`, so tests call them with text.
- Start programs only through `Exec` (`cli/src/base/exec.blood`), so tests can
  answer for them. Commands that hand over the terminal return a `Planned` for
  `replace_with`.
- Fail with `Error` (`cli/src/base/error.blood`): `.Invalid` when nothing ran,
  `.Failed` when the work did not succeed, `.Status` for a documented exit code.
  Only `main.blood` prints the error that ends a command and picks the exit code.
- Say "could not tell" with `.None` or an `Unknown` case, never with an empty
  list, zero or `false`. Refuse a destructive step when the answer is unknown.
- Use an enum for states that exclude each other, not several flags.
- Values that reach a remote shell go through the quoting in `cli/src/remote/`.
- Begin each file with one sentence on what it is for, then its main function.
  File names are unique, because folders do not change what code is called.
  `remote/` and `base/` never use the folders above them.
- Put a test beside the code it covers; use `cli/tests/` for whole commands. After
  adding a test for a rule, break the rule once and see the test fail.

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
`blood pkg fetch` is needed once per machine and after `package.lock` changes.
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

`fleet --config PATH config validate` is the config bridge: exit 0 valid,
exit 2 invalid, no SSH or supervisor spawn. Help, version, and completions
succeed with an empty HOME.

Keep source control local until a commit is requested. Host activation, live
launchctl, and publishing are separate approvals.

## Releasing

The version is in `cli/package.blood`, `tunnel-runner/package.blood` and
`cli/src/command_line/version.blood`; the README's install examples name the tag.
CI must pass on both forges.

## Layout

- `workspace.blood`, `package.lock`: Blood workspace of `cli/` and `tunnel-runner/`
- `cli/`: the CLI. Keep the map in `cli/README.md` true when files move
- `cli/tests/world_tests.blood`: the fake machine and shared helpers;
  `program_tests.blood` drives the built program named by `FLEET_BIN`
- `tunnel-runner/`: the `fleet-tunnel-runner` entry point; its logic is
  `cli/src/tunnels/runner.blood`. launchd runs it with a local port, then SSH
  arguments. Keep that argv stable
- `skills/remote-development/SKILL.md`: agent skill installed by the Skills
  CLI; update it when a command's behavior or safety rules change
- `apps/cliproxy-ui/`: React/Vite management UI, built to one HTML file
- `services/cliproxy-quota/`: quota endpoint and `cliproxyapi-util`, run by Bun
- `nix/packages/`, `nix/modules/`, `nix/tests/`: one file per package, module
  and NixOS VM test
- `.tangled/workflows/ci.yml`: Linux checks, UI verification and Nix packages
- `.github/workflows/check.yml`: macOS Nix checks, which run the CLI's tests, and
  the Linux tests that need KVM

Each package's Nix source is scoped to its own directory, so editing one
package does not rebuild the others. The UI version string is
`cliproxy-ui-<Fleet short rev>`, supplied by the flake. Never derive it from
git tags; those version the CLI.
