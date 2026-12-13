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
| 503 | No account has an answer from the last hour |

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
if none is ready, among accounts with an answer from the last hour.
`fetchedAtMs` is the oldest of those answers.

Provider usage endpoints rate-limit hard (Anthropic answers 429 with
`retry-after: 0`), so the server asks each account's provider at most once
every 5 minutes, however many requests and scrapes arrive. Concurrent
requests share one upstream request, which times out after 8 seconds and is
not cancelled when a client disconnects. A failed request backs off that
account for 1 minute, doubling up to 30 minutes, or for the `Retry-After`
delay if longer; meanwhile its last answer is served. Credential files are
re-read on every request. Tokens never leave the server.

## Metrics

`GET /metrics` returns per-account gauges in Prometheus text format, labelled
by `provider` and `account` (the credential filename without `.json`):

| Metric | Labels | Meaning |
| --- | --- | --- |
| `cliproxy_quota_up` | provider, account | 1 if the account's latest quota request succeeded |
| `cliproxy_quota_ready` | provider, account | 1 if the provider accepts requests for it |
| `cliproxy_quota_used_percent` | + window | Percentage of the window used |
| `cliproxy_quota_reset_timestamp_seconds` | + window | Window reset, Unix seconds |

Scrapes share the 5-minute per-account cache above, so a shorter scrape
interval only repeats samples. An account whose latest request failed
reports `cliproxy_quota_up 0` and keeps its window series while its last
answer is under an hour old; an unreadable credential directory returns 503.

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

Unlike CLIProxyAPI, a pool weighs each account by its credential `weight`
(default 1; 0 leaves it out), relative to the pool's largest weight, so
weights should match plan sizes. A Pro account weighted 20 and a Plus account
weighted 1 make a 105% pool, not 200%. `capacity`, `remaining`, `burn`,
`points` and the projection are in percent of the largest account, `drain` is
in percent of `capacity`, and each account reports its `weight` and `share`.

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
`usedPercent` for the selected account's most-used window, `windows` from
`/quota/v1`, and `fetchedAtMs` for the oldest sample in milliseconds since
the Unix epoch (null without data). The text report shows that age in
minutes. Use the weighted ledger for pool capacity. `windows` is empty when the family is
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
    "fetchedAtMs": 1788450000000,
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
