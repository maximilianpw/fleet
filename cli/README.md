# How the CLI is put together

## What happens when you run a command

Take `fleet status`:

1. `src/main.blood` reads the command line into a `Cli` value. Every command and
   flag is declared in `src/command_line/args.blood`.
2. `run` in `main.blood` loads the configuration (`src/config/config_file.blood`)
   and calls the function for that command.
3. `src/status/snapshot.blood` asks every host at once. A question is a small
   shell script, sent by `src/remote/remote.blood` over SSH.
4. `src/status/probe.blood` turns each answer into plain values.
5. `src/status/status_table.blood` or `status_json.blood` turns those values
   into text, and `main.blood` prints it.

Most commands have this shape: **ask, read the answer, decide, print**. Reading,
deciding and printing are plain functions, so tests call them with made-up text.

`ssh`, `shell`, `run`, `copy`, `t3`, `computer` and `forward HOST` are simpler. A `plan_`
function works out the command to run, and Fleet then becomes that program
(`src/base/become.blood`).

## Where things are

| Folder | What it does | Start with |
| --- | --- | --- |
| `src/command_line/` | Commands, flags and help text | `args.blood` |
| `src/config/` | The TOML file, its rules, and choosing hosts | `config.blood` |
| `src/connect/` | `ssh`, `shell`, `run`, `copy`, `forward`, `t3`, `computer`, `ports` | `ssh.blood` |
| `src/status/` | `status` and `agents` | `snapshot.blood` |
| `src/doctor/` | `doctor` | `doctor.blood` |
| `src/agents/` | What coding agents reported through `hook` | `agent.blood` |
| `src/move/` | `move`, step by step | `move.blood` |
| `src/repos/` | `repos` and its subcommands | `repos.blood` |
| `src/tunnels/` | `tunnel`, launchd, and the runner that keeps a tunnel alive | `tunnel_state.blood` |
| `src/jobs/` | `job`, `workflow` and `handoff` | `job.blood` |
| `src/inbox/` | `inbox` and its live screen | `inbox.blood` |
| `src/remote/` | Running scripts on hosts, quoting, and Tailscale | `remote.blood` |
| `src/base/` | Starting programs, errors, text and files | `exec.blood` |

Every file begins with a sentence saying what it is for, and its main function
comes first. The upper folders use `remote/` and `base/`, never the other way
around. Tests sit beside the code as `*_tests.blood`; tests of whole commands are
in `tests/`.

## Reading Blood

- `needs { Exec, std.sys.Fs }` lists what a function may touch: here, starting
  programs and files. No `needs` means it only computes. Tests supply fakes.
- `fails { Error }` lists how it can fail. `f()?` passes a failure on to the
  caller. `fail .Failed("...")` ends with that message.
- `x ?? y` is `x`, or `y` when there is none.
- `Option<T>` is a value or `.None`. Fleet uses `.None` for "could not tell" and
  says so in a comment.
- There are no imports. All of `src/` is one namespace, so search for a name to
  find its definition.

`src/base/error.blood` has the only three kinds of failure and their exit codes.
