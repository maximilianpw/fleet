# CLIProxyAPI backend on NixOS

Fleet exports `packages.x86_64-linux.cliproxyapi` and
`nixosModules.cliproxyapi`. The package builds
[maximilianpw/CLIProxyAPI](https://github.com/maximilianpw/CLIProxyAPI) with the
`expiring-first` routing strategy (`feat/expiring-first-routing`,
`5eef07041507dc9be71d0b02b5e8f4911055d7eb`). It does not follow a moving branch.
Go 1.26.10 is built with a pinned source hash; Fleet's nixpkgs pin stays unchanged.

This is reusable wiring, **not a host activation**. Host selection, SOPS/agenix
secret declarations, domains, Nginx ingress and backups belong in the consumer
Nix configuration. No production credentials or inventory belong in Fleet.

## Adopt without moving auth files

Replace the consumer's hand-written `systemd.services.cliproxyapi` definition
with this module; do not run a second backend on the same port or merge two
different `ExecStart`/`MANAGEMENT_STATIC_PATH` definitions. Keep the current
service user, working directory, runtime config path, management key, API keys,
routing and upstream configuration. **Use the existing auth directory exactly**:
do not copy it into the store, rename it, recreate it or recursively chown it.
File names influence credential identities; changing them can disconnect history.

Example using fictional paths; substitute the consumer's existing values:

```nix
{ config, inputs, ... }: {
  imports = [ inputs.fleet.nixosModules.cliproxyapi ];
  services.cliproxyapi = {
    enable = true;
    user = "alice";
    workingDirectory = "/home/alice";
    credentialDirectory = "/home/alice/.cli-proxy-api";
    configFile = config.sops.templates."cliproxyapi.conf".path;
  };
}
```

The existing YAML must keep `oauth.auth-dir` equal to `credentialDirectory` as
an absolute path (legacy `auth-dir` is also accepted). Startup fails if the
directory is missing or the setting differs. No automatic credential migration
runs. The backend can still refresh and upload credentials in that directory;
the rest of the home directory is read-only. Runtime logs/state go to
`/var/lib/cliproxyapi`, **not** a replacement auth store.

The backend's existing Codex persistence code may atomically reserialize JSON
and tighten file permissions to `0600` during startup. Preservation means the
same path, credential identity and JSON data, not identical bytes or inode.

Add `management.disable-auto-update-panel: true` to the existing v8 SOPS YAML:
the UI comes from the pinned Fleet package, not upstream's automatic downloader.
The module sets `MANAGEMENT_STATIC_PATH` to that package. Keep the existing
Nginx `/management.html` alias to Fleet's UI and `/v8/management/` proxy route;
the management bearer header must reach the backend unchanged.

Leave `services.cliproxyapi-quota` enabled with its **same** credentialDirectory.
Its `/quota/v1/{claude,codex,xai}` endpoint is independent and unchanged. The
backend and this read-only sidecar intentionally share the existing auth files.

The backend unit runs sandboxed: no capabilities, no device access, a
read-only view of the system and of home directories apart from its state
directory and `credentialDirectory`, and no new namespaces. A plugin that
needs more than that will fail to start under this module; relax the unit
in the consumer configuration with `systemd.services.cliproxyapi.serviceConfig`
rather than editing the module.

Runtime secrets, such as `MANAGEMENT_PASSWORD`, can go in a root-readable systemd
EnvironmentFile named by `environmentFile`. Never put them in Nix values.

## Quota history

The UI's quota charts read `/v8/management/observability/quota/`. Serve it from
Prometheus with `services.cliproxyapi-quota.history`, and route that path to the
quota service in Nginx. See the
[quota service](../services/cliproxy-quota/README.md#quota-history). Without it, the
UI shows the history as unavailable and everything else works.

## Rollout and verification

1. Pin the desired Fleet revision in the consumer configuration; keep a rollback
   generation and back up the existing auth directory.
2. Replace only the backend unit/package wiring, preserve all runtime config
   values above, and build the consumer system. Review the activation diff
   before approving a live switch.
3. After an authorized switch, inspect the `cliproxyapi` and `cliproxyapi-quota`
   units. Check the credential list and unchanged `auth_index` values through
   the existing management domain. Rollback changes the backend binary/config,
   not the credential location.

Repository checks:

```sh
nix build path:$PWD#cliproxyapi path:$PWD#checks.x86_64-linux.cliproxyapi-nixos --no-link
alejandra --check flake.nix nix
```

The VM test uses the packaged backend and Nginx with disposable credentials. It
checks the management key, existing auth identity/content across a restart,
credential upload to the same directory, sidecar coexistence, pinned HTML and
failure on a mismatched auth path. It does not contact provider APIs or activate
the consumer's host.
