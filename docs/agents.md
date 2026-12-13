# Agent status and session move

Fleet shows what coding agents are doing on every host, and can move an idle
agent session to another host with its conversation. Both work from state
that the agents report themselves through `fleet hook`. Fleet never reads
terminal output to guess.

## Reporting state

```sh
fleet hook set --state running|needs-input|done|idle [--agent NAME]
               [--task TEXT] [--request TEXT] [--message TEXT]
               [--session-id ID] [--transcript PATH] [--resume-command CMD]
               [--cwd DIR] [--from-hook-json]
fleet hook clear [--agent NAME] [--session-id ID] [--from-hook-json]
```

`fleet hook` is generic. The hook configuration decides which agent event
means which state. With `--from-hook-json`, Fleet fills unset fields from the
JSON payload on stdin. It reads `session_id`, `transcript_path`, `cwd`,
`prompt` (the task when running), `message` or `tool_name` (the request when
needs-input), and `last_assistant_message` (the message when done or idle).
Claude Code and Codex both send these fields. Set ignores unknown or malformed payload fields. A clear with
`--from-hook-json` needs a session ID from the flags or payload. All supplied
identities must match. Ambiguous clears fail and leave the records intact.

Inside tmux, a record is keyed by `$TMUX_PANE`, and Fleet asks tmux for the
session name and the server's PID. tmux reuses pane ids after a server
restart, so a record belongs to a pane only while both match.
Listings report the session the pane is in now, so a renamed session shows
under its new name. Outside tmux, the agent name and losslessly encoded session ID form the
key. Supply the same `--agent` on each event. Fleet can match a partial update
to a single existing session. Updates and clears share a file lock. Text fields are
stored on one line without control characters. Records live in
`$XDG_STATE_HOME/fleet/agents/` (default `~/.local/state/fleet/agents/`).

`fleet hook` exits 0 on success and 1 on any error, including arguments the
command-line parser rejects. It never exits 2, which Claude Code treats as
"block" for some hooks. Older Fleet builds do not have
`hook`, and clap exits 2 for an unknown subcommand. So always guard hook
commands with `|| true` until every host runs a Fleet with `hook`.

### Claude Code

In `~/.claude/settings.json`, merged into any existing `hooks`:

```json
{
  "hooks": {
    "SessionStart": [{"hooks": [{"type": "command", "timeout": 5, "command": "fleet hook set --state idle --agent claude --from-hook-json || true"}]}],
    "UserPromptSubmit": [{"hooks": [{"type": "command", "timeout": 5, "command": "fleet hook set --state running --agent claude --from-hook-json || true"}]}],
    "PostToolUse": [{"hooks": [{"type": "command", "timeout": 5, "command": "fleet hook set --state running --agent claude --from-hook-json || true"}]}],
    "PermissionRequest": [{"hooks": [{"type": "command", "timeout": 5, "command": "fleet hook set --state needs-input --agent claude --from-hook-json || true"}]}],
    "Notification": [{"matcher": "permission_prompt|elicitation_dialog", "hooks": [{"type": "command", "timeout": 5, "command": "fleet hook set --state needs-input --agent claude --from-hook-json || true"}]}],
    "Stop": [{"hooks": [{"type": "command", "timeout": 5, "command": "fleet hook set --state done --agent claude --from-hook-json || true"}]}],
    "SessionEnd": [{"hooks": [{"type": "command", "timeout": 5, "command": "fleet hook clear --agent claude --from-hook-json || true"}]}]
  }
}
```

### Codex

In `~/.codex/hooks.json`, with the same shape. Use `--agent codex` and the
events Codex supports: `SessionStart` (idle), `UserPromptSubmit` (running),
`PostToolUse` (running), and `Stop` (done).

### Other agents

Call `fleet hook set` from whatever extension or wrapper the agent has. Pass
`--resume-command` if the session should be movable, for example
`--resume-command 'pi --session /path/to/session'`.

## Reading state

```sh
fleet agents                 # every host
fleet agents workbox --json
fleet status                 # hosts, tmux sessions, and agent counts
fleet agents --local --json  # this machine only; no config needed
```

States are `● running`, `▲ needs you`, `✓ done`, `· idle`, and `◦ gone`.
`gone` means the record's tmux pane no longer exists. Gone records are
deleted 24 hours after their last update. A record from outside tmux has no
pane to check, so it is deleted after seven days without a report. Records
written by a newer Fleet that this build cannot read are left out of the
listing. Remote hosts need `fleet` on the
PATH of a non-interactive SSH session. `fleet doctor` warns when it is
missing or differs from the local version.

## Moving a session

```sh
fleet move HOST SESSION TARGET [--keep] [--force]
```

Fleet refuses, and changes nothing, unless:

- exactly one agent has reported from tmux session SESSION on HOST;
- that agent is done or idle (`--force` overrides only this check);
- its checkout is a clean git branch whose HEAD equals its upstream, and the
  upstream is on a remote;
- the checkout is under HOST's home directory, the agent's working directory
  is inside it, and none of the reported paths contain `.` or `..` components.

Then it:

1. prepares the same home-relative path on TARGET. It clones from the
   upstream remote's URL if missing; otherwise it requires a clean checkout,
   fetches, checks out the branch, and fast-forwards only to the upstream
   branch, which may be named differently from the local one. The branch must
   then contain the commit HOST is on. Checking out the branch switches that
   checkout for anything else working in it on TARGET. Fleet verifies the
   fast-forward and the commit before switching, so a refused move leaves an
   existing checkout on its branch. A checkout that Fleet cloned for a move
   that is then refused stays on TARGET;
2. copies the transcript from HOST to TARGET through this machine. It is
   written beside its final path and moved into place only after both the
   read and the write succeeded, so a failed copy never replaces a transcript;
3. starts the resume command in a detached tmux session SESSION on TARGET
   (`claude --resume ID`, `codex resume ID`, or the recorded
   `--resume-command`), and checks it is still alive two seconds later. The
   built-in forms accept only session ids made of letters, digits, `_`, `.`,
   and `-`. A recorded `--resume-command` runs on TARGET as written, so only
   move between hosts you trust;
4. unless `--keep` was given, rechecks that the same agent is the only
   live report in SESSION, has stayed idle or done and has an unchanged
   record. Fleet checks the server PID, session and pane against tmux across
   all windows. Only a sole matching pane is closed. Missing, busy, changed
   or shared sources cause exit 3 after target startup. A new split after
   the final check survives because Fleet targets the pane by ID.

The check and close are separate operations. Use `--keep` if work could
resume in the original pane during the move.

Exit status: 0 the session moved (or the source was kept with `--keep`);
1 the move was refused or failed and the source is untouched; 2 invalid
arguments; 3 the session runs on TARGET but was not ended on HOST. When
Fleet could not confirm that the target session started, it exits 1 and
says the target may already be running.

Transcript placement relies on agent internals that may change:

- Claude Code: `~/.claude/projects/<cwd with non-alphanumerics replaced by ->/<id>.jsonl`,
  recomputed for the target's working directory.
- Codex and others: the same path relative to the home directory.

A recorded `--resume-command` changes only how the agent restarts. Any
recorded transcript is still copied. An agent with a custom resume command and
no transcript moves without a copy.
