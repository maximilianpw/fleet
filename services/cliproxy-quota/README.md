# cliproxy-quota

Quota-only view of CLIProxyAPI's provider credentials. Two programs, both
TypeScript run directly by Bun with no runtime dependencies:

- `cliproxy-quota-server`: loopback HTTP endpoint on the CLIProxyAPI host.
- `cliproxyapi-util quota [--json]`: report for any host, read over HTTP.

Moved here from `pi-config` (`cli/cliproxyapi-quota-server.ts`,
`cli/cliproxyapi-util.ts`, and the readers in
`extensions/cliproxyapi/client.ts`) by stage 4 of
[the monorepo plan](../../docs/monorepo-migration-plan.md).

## HTTP contract

`GET /quota/v1/{claude,codex,xai}`:

| Status | Meaning |
| --- | --- |
| 200 | JSON below, `cache-control: no-store` |
| 404 | Unknown path or provider, non-GET method, or no enabled credential |
| 503 | Every account's upstream request failed or timed out (8 s) and no answer from the last 2 minutes is held |

```json
{
  "provider": "codex",
  "windows": [{ "label": "7d", "usedPercent": 42, "resetAtMs": 1788454137000 }],
  "readyAccounts": 1,
  "totalAccounts": 2,
  "fetchedAtMs": 1790000000000
}
```

`windows` describes the least-used ready account, or the least-used account
if none is ready. Results are cached per provider for 15 seconds. If a refresh then fails for every
account, the last answer is served for up to 2 minutes; `fetchedAtMs` shows its
age. Credential
files are re-read on every uncached request. Tokens never leave the server.

## Metrics

`GET /metrics` returns per-account gauges in Prometheus text format, labelled
by `provider` and `account` (the credential filename without `.json`):

| Metric | Labels | Meaning |
| --- | --- | --- |
| `cliproxy_quota_up` | provider, account | 1 if the account's quota request succeeded |
| `cliproxy_quota_ready` | provider, account | 1 if the provider accepts requests for it |
| `cliproxy_quota_used_percent` | + window | Percentage of the window used |
| `cliproxy_quota_reset_timestamp_seconds` | + window | Window reset, Unix seconds |

Every scrape calls each account's provider API, uncached, so scrape every
few minutes rather than at Prometheus' default interval. A failed account
reports `cliproxy_quota_up 0` and no window series; an unreadable credential
directory returns 503.

## Quota history

With `--prometheus-url` and `--management-url` (both loopback), the server
also serves the prox UI's quota history contract from the Prometheus series
above, in place of the ClickHouse backend:

- `GET /observability/quota/history`
- `GET /observability/quota/pools`

Parameters, response shapes and status codes follow CLIProxyAPI's
`docs/quota-statistics.md`: `from`/`to` in epoch milliseconds (default the
last 24 hours, at most 31 days), `provider`, `account`, `rateHours` 1/3/6 and
`usageMultiplier` 0/0.5/1/2. Each account contributes its longest recognized
window (7d over 5h). A pool counts only accounts with a sample inside the last
`rateHours`; if none has one, it reports them all. Accounts are identified by their
CLIProxyAPI `auth_index`, read from `GET /v8/management/credentials`.

Requests forward their `Authorization` header to that management endpoint,
so the management key is checked by CLIProxyAPI itself and its 401, 403 or
404 is returned unchanged. Calls to the management API and Prometheus time out
after 8 seconds and answer 502. Route `/v8/management/observability/quota/` here
from the reverse proxy that fronts the management API.

The `/quota/v1` and `/metrics` endpoints have no authentication. It only binds loopback addresses. Remote
clients go through a reverse proxy that checks a bearer token and strips it
before forwarding.

## Server

```sh
cliproxy-quota-server --credential-dir /home/alice/.cli-proxy-api \
  [--listen-address 127.0.0.1] [--port 8318]
```

On NixOS, use the module instead:

```nix
{
  imports = [inputs.fleet.nixosModules.cliproxy-quota];
  services.cliproxyapi-quota = {
    enable = true;
    user = "alice";
    credentialDirectory = "/home/alice/.cli-proxy-api";
  };
}
```

It defines `systemd.services.cliproxyapi-quota` as a sandboxed unit with a
read-only home.

## Client settings

`cliproxyapi-util` reads the environment, then
`~/.config/cliproxyapi/client.json`:

| Environment | client.json | Meaning |
| --- | --- | --- |
| `CLIPROXYAPI_QUOTA_URL` | `quotaUrl` | Endpoint base ending in `/quota/v1` |
| `CLIPROXYAPI_ROOT_URL` | `rootUrl` | Fallback `${rootUrl}/quota/v1`, public URLs only |
| `CLIPROXYAPI_API_KEY` | | Bearer token |
| `CLIPROXYAPI_API_KEY_FILE` | `apiKeyFile` | File holding the bearer token |

A loopback quota URL is the server host's direct access and needs no key.
On a remote host, a 404 means no credential on the server and is reported as
`unavailable`.

`cliproxyapi-util quota --json` prints `version: 1`. Each family has
`usedPercent` (its most-used window) and `windows`, the `/quota/v1` windows
with labels and reset times; `windows` is empty when the family is
`unavailable` without credentials or `unknown`:

```json
{
  "version": 1,
  "families": [{
    "family": "codex",
    "status": "available",
    "usedPercent": 42,
    "windows": [
      { "label": "5h", "usedPercent": 10, "resetAtMs": 1788454137000 },
      { "label": "7d", "usedPercent": 42, "resetAtMs": 1788454137000 }
    ],
    "readyAccounts": 1,
    "totalAccounts": 2
  }]
}
```

## Checks

```sh
bun install --frozen-lockfile && bun run check
nix build path:$PWD#checks.x86_64-linux.cliproxy-quota path:$PWD#checks.x86_64-linux.cliproxy-quota-nixos --no-link
```

The NixOS VM test uses a fictional user and credential file. The VM has no
internet, so it never reaches real provider APIs.
