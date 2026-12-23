# Repository commands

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

## Reading JSON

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

## Inspecting one project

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

## Checking an origin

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

## Changing a local origin

`fleet repos fix PATH --from URL --to URL [--apply] [--json]` accepts only one
trusted, standalone local checkout and a single literal origin. Use public,
credential-free addresses. The preview shows the protocol and normalized
identity. Only `--apply` takes Git's config lock, checks the exact old URL,
edits a copy with Git's `--fixed-value` option, and replaces the local config.
It refuses symlinks, shared worktrees, explicit push URLs and URL rewrites.
The new origin affects future pushes as well as fetches. No Git server is
contacted. Recheck the checkout after an interrupted repair. A refused repair
exits 2.
