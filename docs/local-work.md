# Local work

Use Fleet for checks that can run with standard input closed. Use a Herdr or
Rex pane when the program needs an interactive terminal. All four commands
below work without an inventory. Fleet starts no remote agent or persistent
service.

## Run a check and return to it

```sh
id=$(fleet job start --name tests -- cargo test --locked)
fleet job show "$id"
fleet job logs "$id" -f
fleet job wait "$id"
```

The start command returns a job ID as soon as the worker records it.
Arguments after `--` are literal. Use an explicit shell only when required.
The worker inherits the launching directory and environment and sets
`FLEET_UNATTENDED=1`. This disables `fleet computer`. Commands still have your
ordinary permissions and network access. Run only trusted commands.

- `fleet jobs` lists history, newest first. `--json` exposes the job state,
  step, checkout, timestamps, completion code when available, and read flag.
  Checkout metadata may still be pending in the initial response.
- `fleet job wait ID` returns the process exit code. A missing executable
  yields 127. A stopped job yields 143. Interrupting a log follower leaves
  the job running.
- `fleet job stop ID` requests cancellation from the owner. It terminates the
  active process group, escalates after one second and skips remaining steps.
  A program that starts its own session can escape that group. If the owner
  disappears, Fleet reports an interrupted job and cannot confirm the
  command stopped. It never signals a PID from a saved file.
- `fleet job collect --json` claims completed unread results across all
  directories. Concurrent readers can each claim a given result at most
  once. Collection marks a result read before writing it. Use `show` for
  recovery after a broken pipe. Listing, waiting and reading logs leave the
  read flag alone.

Each job has a private directory under `$XDG_STATE_HOME/fleet/jobs` (default
`~/.local/state/fleet/jobs`). It retains metadata and the last two 512 KiB
chunks of combined stdout and stderr. Fast output can outrun a follower.
History persists after acknowledgement. Avoid secrets in job names and
output. Fleet stores no command argument list in the status record. Programs
can still print their arguments. Jobs can outlive a terminal, subject to OS
logout and resource policies. They do not restart after a reboot.

## See what needs attention

```sh
fleet inbox
fleet inbox --watch
fleet inbox --json
```

The inbox groups failed and stopped jobs and blocked agents first. It also
shows completed work, active work, unverified reports and idle agents. A hook
that has been running silently for over an hour is unverified. A completed
agent turn says nothing about test success.

Inside Herdr (`HERDR_ENV=1`), Fleet reads `herdr agent list`. It matches a
Fleet hook to an agent by agent name plus session ID or transcript path.
Other hooks stay separate. If Herdr is unavailable, the inbox reports that
and keeps the other sources. It never reads terminal contents.

Use the arrows or **j/k** to move. **Enter** opens the selected job's recent
output or rechecks and focuses its Herdr pane. **Esc** returns from logs.
**a** marks a completed job read. **q** quits. Acknowledged jobs remain in
`fleet jobs`.

## Repeat a workflow

Create `fleet-workflows.toml` in the working directory. Review the file before
running it, especially on a branch from another contributor.

```toml
[workflows]
check = [
  ["cargo", "fmt", "--all", "--check"],
  ["cargo", "test", "--locked"],
]
```

```sh
fleet workflow list
id=$(fleet workflow run check)
fleet job wait "$id"
```

Use `--file PATH` for a different file. Fleet never searches parent directories.
Listing reads the file without executing it. Each array is an executable and
its arguments. Steps run in order in the launching directory, each with a
fresh process, until one fails. One job records the workflow's result.
This repository supplies `cli` plus Linux `ui` and `quota` workflows.

## Hand off a checkout

```sh
fleet handoff --goal 'Verify the import' --constraint 'Keep the API stable' \
  --next 'Review the failed fixture' > /tmp/example-handoff.md
```

Review the draft before sharing. Repeat `--constraint` as needed. JSON output
is available with `--json`. Only the ten most recent jobs from the exact
working directory appear, including previously collected results. No log
contents, conversation text or provider requests are involved.

Fleet compares Git HEAD and a fingerprint of status and metadata for changed
and untracked paths at launch and handoff. This also covers colocated JJ
workspaces with a usable Git HEAD. It catches edits to already dirty files.
Ignored files, environment changes, or edits later undone can escape this
check. A match is evidence about the checkout, never a guarantee. Without
Git, Fleet can report the last JJ commit using `--ignore-working-copy`.
A changed commit makes older evidence stale. An unchanged JJ snapshot or
failed probe leaves the working tree unverified. So does a job recorded by
Fleet 1.1 or older, which computed fingerprints differently. Re-run checks if in
doubt.
