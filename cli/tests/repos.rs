//! Real disposable checkouts; SSH and Tailscale are always fixtures.
mod common;

use std::fs;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::Command;

use common::{Fixture, MINIMAL_TOML};
use serde_json::{json, Value};

fn available(program: &str, required: &str) -> bool {
    let found = Command::new(program)
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success());
    assert!(
        found || std::env::var_os(required).is_none(),
        "{program} required"
    );
    found
}

fn git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(dir)
        .env_clear()
        .env("HOME", dir)
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args(["-c", "user.name=Dev", "-c", "user.email=dev@example.test"])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn run(f: &Fixture, args: &[&str]) -> String {
    let output = f
        .fleet_scripted()
        .args(args)
        .env("HOME", f.home.canonicalize().unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    let (stdout, stderr, code) = Fixture::output_text(&output);
    assert_eq!(code, 0, "{stderr}");
    assert!(stderr.is_empty(), "{stderr}");
    assert!(!stdout.contains("secret"), "{stdout}");
    stdout
}

fn report(f: &Fixture, args: &[&str]) -> Value {
    let args = [args, &["--json"]].concat();
    serde_json::from_str(&run(f, &args)).unwrap()
}

#[test]
fn cached_divergence_dirty_and_untracked_without_refreshing_or_running_filters() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    f.write_xdg_config(
        &MINIMAL_TOML.replace("[hosts.laptop]", "[hosts.laptop]\nrepo_roots = ['~/src']"),
    );
    let app = f.home.join("src/app");
    fs::create_dir_all(&app).unwrap();
    git(&app, &["init", "-q", "-b", "main"]);
    fs::write(app.join("file"), "base").unwrap();
    git(&app, &["add", "file"]);
    git(&app, &["commit", "-qm", "base"]);
    git(
        &app,
        &[
            "remote",
            "add",
            "origin",
            "https://user:secret@example.test/old/app",
        ],
    );
    git(&app, &["checkout", "-qb", "other"]);
    git(&app, &["commit", "--allow-empty", "-qm", "cached"]);
    git(&app, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(&app, &["checkout", "-q", "main"]);
    git(&app, &["branch", "--set-upstream-to=origin/main"]);
    git(&app, &["commit", "--allow-empty", "-qm", "local"]);
    git(&app, &["config", "core.fsmonitor", "touch ran-monitor"]);
    git(
        &app,
        &["config", "filter.test.clean", "touch ran-filter; cat"],
    );
    fs::write(app.join("file"), "edited").unwrap();
    fs::write(app.join("secret\n# branch.head trick"), "untracked").unwrap();
    let index = fs::read(app.join(".git/index")).unwrap();
    let config = fs::read(app.join(".git/config")).unwrap();
    let result = report(&f, &["repos"]);
    assert_eq!(result["remote_verified"], false);
    let row = &result["hosts"][0]["checkouts"][0];
    assert_eq!(row["branch"], "main", "{result}");
    let upstream = &row["upstream"];
    assert_eq!(upstream["state"], "cached");
    assert_eq!(upstream["name"], "origin/main");
    assert_eq!(upstream["ahead"], 1);
    assert_eq!(upstream["behind"], 1);
    assert_ne!(row["head"], upstream["commit"]);
    assert_eq!(row["origin"], "unsupported");
    assert_eq!(row["dirty"], true);
    assert_eq!(row["untracked"], true);
    assert_eq!(result["hosts"][1]["state"], "unconfigured");
    let text = run(&f, &["repos", "status"]);
    assert!(
        text.contains("cached refs only; remotes not verified"),
        "{text}"
    );
    assert!(
        text.contains("main  ahead 1 behind 1  dirty, untracked"),
        "{text}"
    );
    assert!(text.contains("workbox: no repo_roots configured"));
    assert!(f.ssh_calls().is_empty());
    fs::write(app.join(".gitattributes"), "file filter=test\n").unwrap();
    let filtered = report(&f, &["repos", "laptop"]);
    let row = &filtered["hosts"][0]["checkouts"][0];
    assert_eq!(row["dirty"], Value::Null);
    assert_eq!(row["unverified_reason"], "filters");
    assert!(run(&f, &["repos", "laptop"]).contains("unverified (filters)"));
    assert_eq!(index, fs::read(app.join(".git/index")).unwrap());
    assert_eq!(config, fs::read(app.join(".git/config")).unwrap());
    for path in [".git/FETCH_HEAD", "ran-monitor", "ran-filter"] {
        assert!(!app.join(path).exists(), "{path}");
    }
    git(&app, &["update-ref", "-d", "refs/remotes/origin/main"]);
    let missing = report(&f, &["repos", "laptop"]);
    assert_eq!(
        missing["hosts"][0]["checkouts"][0]["upstream"],
        json!({"state":"missing", "name":"origin/main"})
    );
}

#[test]
fn remote_probe_round_trips_literal_roots_and_limits_discovery() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    f.write_xdg_config(&format!("{MINIMAL_TOML}\nrepo_roots = ['~/unused']"));
    let name = "it's $(touch injected)";
    let src = f.home.join(name);
    fs::create_dir(&src).unwrap();
    git(&src, &["init", "-q", "-b", "main", "app"]);
    git(
        &src.join("app"),
        &["commit", "-qm", "initial", "--allow-empty"],
    );
    git(
        &src.join("app"),
        &["worktree", "add", "--detach", "../linked"],
    );
    git(&src, &["init", "-q", "-b", "new", "fresh"]);
    fs::write(src.join("fresh/note"), "untracked").unwrap();
    git(&src, &["init", "-q", "nested/ignored"]);
    symlink(src.join("nested/ignored"), src.join("alias")).unwrap();
    symlink(&src, f.home.join("link")).unwrap();
    let root = format!("~/{name}/");
    let app = format!("~/{name}/app");
    let args = [
        "repos",
        "status",
        "dev",
        "workbox",
        "--where",
        "!local",
        "--root",
        &root,
        "--root",
        &app,
        "--root",
        "~/link/nested",
        "--root",
        "~/absent",
    ];
    let mut shells = vec!["sh"];
    if available("fish", "FLEET_REQUIRE_FISH") {
        shells.push("fish --no-config");
    }
    for shell in shells {
        f.write_bin(
            "ssh",
            &format!("#!/bin/sh\nfor last do :; done\nexec {shell} -c \"$last\"\n"),
        );
        let result = report(&f, &args);
        let hosts = result["hosts"].as_array().unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0]["host"], "workbox");
        let rows = hosts[0]["checkouts"]
            .as_array()
            .unwrap_or_else(|| panic!("{result}"));
        assert_eq!(rows.len(), 3, "{result}");
        assert_eq!(rows[0]["upstream"]["state"], "none");
        assert_eq!(rows[0]["dirty"], false);
        assert_eq!(rows[0]["untracked"], false);
        assert_eq!(rows[1]["unborn"], true);
        assert_eq!(rows[1]["untracked"], true);
        assert!(rows[2]["branch"].is_null());
        assert_eq!(rows[2]["status"], "ok");
        assert_eq!(hosts[0]["unavailable_roots"].as_array().unwrap().len(), 2);
        assert!(!f.root.join("injected").exists());
        let text = run(&f, &args);
        assert!(text.contains("detached HEAD  clean"), "{text}");
        assert!(
            text.contains("new (unborn)  no upstream  untracked"),
            "{text}"
        );
    }
}

#[test]
fn failures_do_not_leak_diagnostics_or_masquerade_as_empty_results() {
    let f = Fixture::new();
    f.write_xdg_config(&format!("{MINIMAL_TOML}\nrepo_roots = ['~/src']"));
    let args = ["repos", "dev", "workbox"];
    let state = || report(&f, &args)["hosts"][0]["state"].clone();
    f.set_tailscale(r#"{"Peer":{"a":{"HostName":"workbox","Online":false}}}"#);
    assert_eq!(state(), "offline");
    assert!(f.ssh_calls().is_empty());
    f.set_tailscale("{}");
    f.respond("workbox", "fleet-repos", "secret", 255);
    assert_eq!(state(), "unreachable");
    assert_eq!(f.ssh_calls(), ["workbox fleet-repos"]);
    let argv = f.response_file("workbox", "fleet-repos", "args").unwrap();
    assert!(argv.contains("BatchMode=yes\n"));
    assert!(argv.contains("ForwardAgent=no\n"));
    fs::write(
        f.responses().join("workbox.fleet-repos.err"),
        "Permission denied: secret",
    )
    .unwrap();
    assert_eq!(state(), "auth");
    assert!(run(&f, &args).contains("SSH authentication failed"));
    for payload in [
        "",
        "secret\n",
        "fleet-repos\nunavailable https://secret@example.test/app\nend\n",
        "fleet-repos\npath /app\nmain 0 0 0 none\n",
        "fleet-repos\npath /app\nsecret\nend\n",
    ] {
        f.respond("workbox", "fleet-repos", payload, 0);
        assert_eq!(state(), "probe_failed");
    }
    f.respond("workbox", "fleet-repos", "no_git\n", 0);
    assert_eq!(state(), "no_git");
    f.respond("workbox", "fleet-repos", "fleet-repos\nend\n", 0);
    assert!(run(&f, &args).contains("No checkouts found"));
}

#[test]
fn invalid_roots_fail_before_queries_and_never_echo_values() {
    let f = Fixture::new();
    for path in [
        "/",
        "~",
        "relative",
        "~/../secret",
        "/a/./b",
        "~/a\\b",
        "~/secret\n",
        "https://secret@example.test",
    ] {
        f.write_xdg_config(MINIMAL_TOML);
        let output = f
            .fleet_scripted()
            .args(["repos", "--root", path])
            .output()
            .unwrap();
        let (_, stderr, code) = Fixture::output_text(&output);
        assert_eq!(code, 2, "{path}: {stderr}");
        assert!(!stderr.contains("secret"));
    }
    f.write_xdg_config(&format!("{MINIMAL_TOML}\nrepo_roots = ['~/../secret']"));
    let output = f
        .fleet_scripted()
        .args(["config", "validate"])
        .output()
        .unwrap();
    let (_, stderr, code) = Fixture::output_text(&output);
    assert_eq!(code, 2);
    assert!(stderr.contains("repo_roots") && !stderr.contains("secret"));
    assert!(f.ssh_calls().is_empty());
}

#[test]
fn bounds_candidate_count_and_reports_failed_git_without_showing_raw_output() {
    let f = Fixture::new();
    f.write_xdg_config(MINIMAL_TOML);
    f.write_bin("git", "#!/bin/sh\necho secret >&2\necho secret\nexit 2\n");
    let src = f.home.join("src");
    fs::create_dir_all(src.join(".git")).unwrap();
    for n in 0..256 {
        fs::create_dir(src.join(n.to_string())).unwrap();
    }
    fs::create_dir_all(f.home.join("other/.git")).unwrap();
    let args = ["repos", "laptop", "--root", "~/src", "--root", "~/other"];
    let result = report(&f, &args);
    let host = &result["hosts"][0];
    assert_eq!(host["truncated"], true, "{host}");
    assert_eq!(host["truncated_roots"].as_array().unwrap().len(), 1);
    assert_eq!(host["checkouts"].as_array().unwrap().len(), 2);
    assert!(host["checkouts"][0]["path"]
        .as_str()
        .unwrap()
        .ends_with("/other"));
    assert_eq!(host["checkouts"][0]["status"], "error");
    let text = run(&f, &args);
    assert!(text.contains("Git status unavailable"));
    assert!(text.contains("truncated"));
}

fn checkout(f: &Fixture, name: &str, url: &str) -> std::path::PathBuf {
    let path = f.home.join(name);
    fs::create_dir_all(&path).unwrap();
    git(&path, &["init", "-q", "-b", "main"]);
    git(&path, &["commit", "-qm", name, "--allow-empty"]);
    git(&path, &["remote", "add", "origin", url]);
    git(&path, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(&path, &["branch", "--set-upstream-to=origin/main"]);
    path
}

const OLD: &str = "https://forge.example.test/old/app.git";
const NEW: &str = "git@forge.example.test:new/app.git";

#[test]
fn compare_distinguishes_heads_even_when_both_tracking_refs_match() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    f.write_xdg_config(
        &(MINIMAL_TOML.replace("[hosts.laptop]", "[hosts.laptop]\nrepo_roots = ['~/local']")
            + "\nrepo_roots = ['~/remote']"),
    );
    f.write_bin(
        "ssh",
        "#!/bin/sh\nfor last do :; done\nexec sh -c \"$last\"\n",
    );
    let app = checkout(&f, "local/app", OLD);
    checkout(
        &f,
        "remote/different-name",
        "git@FORGE.example.test:old/app",
    );
    checkout(
        &f,
        "remote/app",
        "ssh://git@forge.example.test/other/app.git",
    );
    checkout(
        &f,
        "remote/no-id",
        "https://secret@forge.example.test/old/app.git",
    );
    let args = ["repos", "compare"];
    let result = report(&f, &args);
    let groups = result["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 2, "{result}");
    assert_eq!(groups[0]["origin"], "forge.example.test/old/app");
    assert_eq!(groups[0]["comparison"], "different_heads");
    assert_eq!(groups[0]["members"][1]["host"], "workbox");
    assert_eq!(groups[1]["comparison"], "single");
    for host in result["hosts"].as_array().unwrap() {
        for row in host["checkouts"].as_array().unwrap() {
            assert_eq!(row["upstream"]["ahead"], 0);
            assert_eq!(row["upstream"]["behind"], 0);
            assert_eq!(row["upstream"]["commit"], row["head"]);
        }
    }
    let text = run(&f, &args);
    assert!(
        text.contains("different heads") && text.contains("origin: unsupported"),
        "{text}"
    );
    git(&app, &["worktree", "add", "--detach", "../linked"]);
    let same = report(&f, &["repos", "compare", "laptop"]);
    assert_eq!(same["groups"][0]["comparison"], "same_head");
}

#[test]
fn submodule_work_is_not_reported_as_clean() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    f.write_xdg_config(MINIMAL_TOML);
    let app = checkout(&f, "src/app", OLD);
    let sub = checkout(&f, "src/app/sub", NEW);
    git(&app, &["add", "sub"]);
    git(&app, &["commit", "-qm", "submodule"]);
    fs::write(sub.join("note"), "local").unwrap();
    let result = report(&f, &["repos", "laptop", "--root", "~/src"]);
    let row = &result["hosts"][0]["checkouts"][0];
    assert_eq!(row["unverified_reason"], "submodules");
    assert_eq!(row["dirty"], Value::Null);
}

#[test]
fn doctor_contacts_only_one_explicit_safe_origin_using_isolated_git() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    f.write_xdg_config(MINIMAL_TOML);
    let app = checkout(&f, "src/app", OLD);
    checkout(&f, "src/app/child", NEW);
    f.write_bin(
        "ssh",
        "#!/bin/sh\nfor last do :; done\nexec sh -c \"$last\"\n",
    );
    let git_path = Command::new("sh")
        .args(["-c", "command -v git"])
        .output()
        .unwrap();
    let git_path = String::from_utf8(git_path.stdout).unwrap();
    let log = f.root.join("verify.log");
    // Intercept the only network-capable command. Remaining Git calls are offline.
    f.write_bin("git", &format!(r#"#!/bin/sh
for arg do
    if [ "$arg" = ls-remote ]; then
        echo "$PWD $GIT_TERMINAL_PROMPT $GIT_CONFIG_GLOBAL $GIT_ALLOW_PROTOCOL $GIT_SSH_COMMAND $*" >> '{}'
        echo secret >&2
        echo secret
        case "$*" in *old/app*) exit 128 ;; *) exit 0 ;; esac
    fi
done
[ "$GIT_ALLOW_PROTOCOL" = '' ] || exit 99
exec '{}' "$@"
"#, log.display(), git_path.trim()));
    let args = ["repos", "doctor", "dev", "--checkout", "~/src/app"];
    assert!(run(&f, &args).contains("origin: forge.example.test/old/app"));
    assert!(!log.exists());
    let verify = [&args[..], &["--verify-remotes"]].concat();
    let failed = report(&f, &verify);
    assert_eq!(failed["hosts"][0]["checkouts"].as_array().unwrap().len(), 1);
    assert_eq!(failed["hosts"][0]["checkouts"][0]["verification"], "failed");
    assert_eq!(failed["remote_verified"], false);
    assert_eq!(failed["findings"][0]["issue"], "origin_check_failed");
    git(&app, &["remote", "set-url", "origin", NEW]);
    let success = report(&f, &verify);
    assert_eq!(success["remote_verified"], true, "{success}");
    assert_eq!(
        success["hosts"][0]["checkouts"][0]["verification"],
        "reachable"
    );
    for url in [
        "https://secret@example.test/app",
        "ext::secret",
        "file:///secret",
        "https://example.test/x?token=secret",
        "ssh://secret@host/app",
    ] {
        git(&app, &["config", "remote.origin.url", url]);
        let skipped = report(&f, &verify);
        assert_eq!(
            skipped["hosts"][0]["checkouts"][0]["verification"],
            "skipped"
        );
    }
    let calls = fs::read_to_string(log).unwrap();
    assert_eq!(calls.lines().count(), 2, "{calls}");
    for call in calls.lines() {
        assert!(call.starts_with("/ 0 /dev/null https:ssh "), "{call}");
        assert!(call.contains("ForwardAgent=no") && call.contains("StrictHostKeyChecking=yes"));
        assert!(call.contains("http.followRedirects=false ls-remote --"));
    }
    assert!(!app.join(".git/FETCH_HEAD").exists());
}

#[test]
fn verification_rejects_broad_selections_before_ssh() {
    let f = Fixture::new();
    f.write_xdg_config(MINIMAL_TOML);
    for args in [
        vec!["dev"],
        vec!["--checkout", "~/app"],
        vec!["dev", "laptop", "--checkout", "~/app"],
        vec!["dev", "--checkout", "~/app", "--root", "~/src"],
    ] {
        let output = f
            .fleet_scripted()
            .args(["repos", "doctor", "--verify-remotes"])
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
    }
    assert!(f.ssh_calls().is_empty());
}

#[test]
fn fix_is_preview_first_local_only_and_checks_the_old_url_under_lock() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    f.write_xdg_config(MINIMAL_TOML);
    let app = checkout(&f, "my app", OLD);
    let config = app.join(".git/config");
    let lock = app.join(".git/config.lock");
    let before = fs::read(&config).unwrap();
    let args = ["repos", "fix", "~/my app", "--from", OLD, "--to", NEW];
    let preview = report(&f, &args);
    assert_eq!(preview["applied"], false);
    assert_eq!(preview["after"], "forge.example.test/new/app");
    assert_eq!(fs::read(&config).unwrap(), before);
    assert!(!lock.exists());
    let apply = [&args[..], &["--apply"]].concat();
    let refuse = |args: &[&str]| {
        let output = f
            .fleet_scripted()
            .env("HOME", f.home.canonicalize().unwrap())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args(args)
            .output()
            .unwrap();
        let (out, err, code) = Fixture::output_text(&output);
        assert_eq!(code, 2, "{out} {err}");
        assert!(!out.contains("secret") && !err.contains("secret"));
    };
    fs::write(&lock, "other writer").unwrap();
    refuse(&apply);
    assert_eq!(fs::read_to_string(&lock).unwrap(), "other writer");
    fs::remove_file(&lock).unwrap();
    let mut invalid = apply.clone();
    invalid[6] = "https://secret@example.test/other";
    refuse(&invalid);
    invalid[6] = "ext::secret";
    refuse(&invalid);
    assert_eq!(fs::read(&config).unwrap(), before);
    assert!(report(&f, &apply)["applied"].as_bool().unwrap());
    assert_eq!(
        fs::read_to_string(&config).unwrap(),
        String::from_utf8(before).unwrap().replace(OLD, NEW)
    );
    assert!(!lock.exists());
    refuse(&apply);
    assert!(!lock.exists());
    git(&app, &["config", "--add", "remote.origin.url", OLD]);
    let ambiguous = fs::read(&config).unwrap();
    refuse(&apply);
    assert_eq!(fs::read(&config).unwrap(), ambiguous);
    git(&app, &["config", "--replace-all", "remote.origin.url", OLD]);
    git(
        &app,
        &[
            "config",
            "remote.origin.pushurl",
            "https://secret@example.test/app",
        ],
    );
    refuse(&apply);
    git(&app, &["config", "--unset", "remote.origin.pushurl"]);
    git(&app, &["worktree", "add", "--detach", "../linked"]);
    refuse(&apply);
    assert!(f.ssh_calls().is_empty());
}

const DID: &str = "tangled.org/did:plc:abcdefghijklmnopqrstuvwx/app";
const GITHUB: &str = "github.com/team/app";

fn project_fixture() -> Fixture {
    let f = Fixture::new();
    f.write_xdg_config(
        &MINIMAL_TOML.replace("[hosts.laptop]", "[hosts.laptop]\nrepo_roots = ['~/src']"),
    );
    f
}

#[test]
fn inspect_requires_unambiguous_identity_across_hosts_and_accepts_explicit_aliases() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    let toml = MINIMAL_TOML.replace("[hosts.laptop]", "[hosts.laptop]\nrepo_roots = ['~/src']")
        + "\nrepo_roots = ['~/remote']";
    f.write_xdg_config(&toml);
    f.write_bin(
        "ssh",
        "#!/bin/sh\nfor last do :; done\nexec sh -c \"$last\"\n",
    );
    checkout(&f, "src/local", &format!("https://{DID}.git"));
    checkout(
        &f,
        "remote/work",
        "git@tangled.org:did:plc:abcdefghijklmnopqrstuvwx/app.git",
    );
    checkout(&f, "remote/fork", &format!("https://{GITHUB}.git"));
    let output = f
        .fleet_scripted()
        .args(["repos", "diff", "app", "--files"])
        .env("HOME", f.home.canonicalize().unwrap())
        .output()
        .unwrap();
    let (stdout, stderr, code) = Fixture::output_text(&output);
    assert_eq!(code, 2);
    assert!(
        stdout.is_empty()
            && stderr.contains("ambiguous")
            && stderr.contains(DID)
            && stderr.contains(GITHUB),
        "{stderr}"
    );
    let two = report(&f, &["repos", "inspect", DID]);
    assert_eq!(two["matched_checkouts"], 2, "{two}");
    let groups = report(&f, &["repos", "compare"]);
    assert_eq!(groups["groups"].as_array().unwrap().len(), 2);
    assert!(run(&f, &["repos"]).contains("different heads"));
    f.write_xdg_config(&format!("{toml}\n[repo_aliases]\n'{GITHUB}' = '{DID}'"));
    let merged = report(&f, &["repos", "inspect", "app"]);
    assert_eq!(merged["matched_checkouts"], 3, "{merged}");
    assert_eq!(merged["repository"], DID);
    assert_eq!(
        merged["hosts"][1]["checkouts"][0]["details"]["matched_via"],
        "alias"
    );
    assert_eq!(
        report(&f, &["repos", "compare"])["groups"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    for mapping in [
        format!("'{DID}' = '{GITHUB}'\n'{GITHUB}' = 'other.example/team/app'"),
        format!("'{DID}' = '{DID}'"),
        format!("'tangled.org/did:plc:short/app' = '{DID}'"),
        format!("'secret@example.test/foo' = '{DID}'"),
    ] {
        f.write_xdg_config(&format!("{toml}\n[repo_aliases]\n{mapping}"));
        let output = f
            .fleet_scripted()
            .args(["config", "validate"])
            .output()
            .unwrap();
        let (_, stderr, code) = Fixture::output_text(&output);
        assert_eq!(code, 2);
        assert!(!stderr.contains("secret"));
    }
}

#[test]
fn file_details_are_opt_in_bounded_and_do_not_run_external_diffs() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = project_fixture();
    let app = checkout(&f, "src/app", OLD);
    fs::write(app.join("before"), "first").unwrap();
    git(&app, &["add", "before"]);
    git(&app, &["commit", "-qm", "secret subject"]);
    git(&app, &["mv", "before", "file with space"]);
    fs::write(app.join("file with space"), "again").unwrap();
    let names = [
        "-flag",
        "  leading",
        "exit 0",
        "tab\there",
        "quote\"",
        "line\nbreak",
        "esc\x1b[2J",
        "café",
        "a\\b",
    ];
    for name in names {
        fs::write(app.join(name), "secret content").unwrap();
    }
    git(&app, &["config", "diff.external", "touch ran-driver"]);
    git(
        &app,
        &["config", "diff.test.textconv", "touch ran-textconv"],
    );
    git(&app, &["config", "core.fsmonitor", "touch ran-monitor"]);
    fs::write(app.join(".git/info/attributes"), "* diff=test\n").unwrap();
    let args = ["repos", "diff", "app", "--host", "laptop"];
    let summary = report(&f, &args);
    let changes = &summary["hosts"][0]["checkouts"][0]["details"]["changes"];
    assert_eq!(changes["staged"], 2, "{summary}");
    assert_eq!(changes["unstaged"], 1);
    assert_eq!(changes["untracked"], names.len());
    assert!(changes.get("files").is_none());
    assert!(!summary.to_string().contains("file with space"));
    assert!(!run(&f, &args).contains("leading"));
    let args = [&args[..], &["--files"]].concat();
    let files = report(&f, &args);
    let rows = files["hosts"][0]["checkouts"][0]["details"]["changes"]["files"]
        .as_array()
        .unwrap();
    for name in names {
        assert!(
            rows.iter().any(|row| row["path"] == name),
            "{name:?}: {rows:?}"
        );
    }
    assert!(rows
        .iter()
        .any(|row| row["path"] == "file with space" && row["xy"] == "AM"));
    assert!(!run(&f, &args).contains('\x1b'));
    for i in 0..510 {
        fs::write(app.join(format!("extra-{i}")), "").unwrap();
    }
    let limited = report(&f, &args);
    let changes = &limited["hosts"][0]["checkouts"][0]["details"]["changes"];
    assert_eq!(changes["untracked"], names.len() + 510);
    assert_eq!(changes["truncated"], true);
    assert_eq!(changes["files"].as_array().unwrap().len(), 128);
    git(
        &app,
        &["config", "filter.risky.process", "touch ran-process"],
    );
    git(
        &app,
        &["config", "filter.risky.clean", "touch ran-filter; cat"],
    );
    fs::write(
        app.join(".git/info/attributes"),
        "* diff=test filter=risky\n",
    )
    .unwrap();
    let uncertain = report(&f, &args);
    assert_eq!(
        uncertain["hosts"][0]["checkouts"][0]["details"]["changes"],
        Value::Null
    );
    assert!(uncertain["risks"]
        .as_array()
        .unwrap()
        .contains(&json!("changes_unknown")));
    for name in [
        "ran-driver",
        "ran-textconv",
        "ran-monitor",
        "ran-filter",
        "ran-process",
    ] {
        assert!(!app.join(name).exists(), "{name}");
    }
}

#[test]
fn inspect_links_only_matching_hook_metadata_and_keeps_stashes_and_operation_scope() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = project_fixture();
    let app = checkout(&f, "src/app", OLD);
    git(&app, &["branch", "unpublished"]);
    fs::write(app.join("stash-me"), "secret").unwrap();
    git(&app, &["add", "stash-me"]);
    git(&app, &["stash", "push", "-qm", "secret stash"]);
    git(&app, &["worktree", "add", "--detach", "../linked"]);
    fs::create_dir(app.join(".git/worktrees/linked/rebase-merge")).unwrap();
    for (i, path) in ["src/app/subdir", "src/app-other"].iter().enumerate() {
        let out = f
            .fleet_scripted()
            .args([
                "hook",
                "set",
                "--state",
                "running",
                "--agent",
                if i == 0 { "pi" } else { "secret" },
                "--session-id",
                &format!("secret-{i}"),
                "--task",
                "secret",
                "--cwd",
            ])
            .arg(f.home.canonicalize().unwrap().join(path))
            .output()
            .unwrap();
        assert!(out.status.success());
    }
    let result = report(&f, &["repos", "inspect", "app"]);
    let rows = result["hosts"][0]["checkouts"].as_array().unwrap();
    let first = &rows[0]["details"]["inspection"];
    assert_eq!(
        first["reported_agents"].as_array().unwrap().len(),
        1,
        "{result}"
    );
    assert_eq!(first["reported_agents"][0]["agent"], "pi");
    assert_eq!(first["operations"], json!([]));
    assert_eq!(first["branches"].as_array().unwrap().len(), 2);
    let linked = &rows[1]["details"]["inspection"];
    assert_eq!(linked["operations"], json!(["rebase-merge"]));
    assert_eq!(linked["reported_agents"], json!([]));
    assert_eq!(linked["repository_stashes"], 1);
    assert_eq!(result["inventory_complete"], false);
    assert!(result["risks"]
        .as_array()
        .unwrap()
        .contains(&json!("agent_reported_busy")));
    assert_eq!(
        result["next_actions"][0]["argv"],
        json!([
            "fleet",
            "repos",
            "diff",
            "forge.example.test/old/app",
            "--host",
            "laptop",
            "--json"
        ])
    );
    for dir in [&app, &f.home.join("src/linked")] {
        fs::write(dir.join("same file"), "secret").unwrap();
    }
    let diff = report(&f, &["repos", "diff", "app", "--files"]);
    assert_eq!(diff["possible_overlaps"], json!(["same file"]));
}

#[test]
fn attention_view_keeps_full_json_and_offline_evidence() {
    if !available("git", "FLEET_REQUIRE_GIT") {
        return;
    }
    let f = Fixture::new();
    f.write_xdg_config(MINIMAL_TOML);
    checkout(&f, "src/app", OLD);
    f.set_tailscale(r#"{"Peer":{"a":{"HostName":"workbox","Online":false}}}"#);
    let args = ["repos", "--root", "~/src"];
    let compact = run(&f, &args);
    assert!(
        compact.contains("1 clean checkout") && compact.contains("offline"),
        "{compact}"
    );
    let all = [&args[..], &["--all"]].concat();
    assert!(run(&f, &all).contains("ahead 0 behind 0"));
    assert_eq!(report(&f, &args), report(&f, &all));
    let result = report(&f, &["repos", "inspect", "app", "--root", "~/src"]);
    assert_eq!(result["hosts"][1]["state"], "offline");
    assert_eq!(result["inventory_complete"], false);
    assert!(result["observed_at"].as_u64().unwrap() > 0);
    assert!(f.ssh_calls().is_empty());
}
