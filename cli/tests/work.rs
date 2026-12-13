mod common;
use common::Fixture;
use serde_json::Value;
use std::{fs, os::unix::fs::PermissionsExt, process::Command};

fn run(f: &Fixture, args: &[&str], code: i32) -> String {
    let out = f
        .fleet_scripted()
        .current_dir(&f.home)
        .args(args)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(code), "{args:?} {out:?}");
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}
fn json(f: &Fixture, args: &[&str]) -> Value {
    serde_json::from_str(&run(f, args, 0)).unwrap()
}
fn start(f: &Fixture, script: &str) -> String {
    run(f, &["job", "start", "--", "sh", "-c", script], 0)
}
fn finish(f: &Fixture, id: &str) -> Value {
    for _ in 0..200 {
        let out = json(f, &["job", "show", id, "--json"]);
        if out["state"] != "running" {
            return out;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    panic!("job did not finish")
}

#[test]
fn detached_failure_has_private_logs_and_one_consumer() {
    let f = Fixture::new();
    let id = start(&f, "echo sensitive; echo error >&2; exit 17");
    let status = finish(&f, &id);
    assert_eq!(status["code"], 17);
    assert_eq!(status["name"], "sh");
    let dir = f.root.join("state/fleet/jobs").join(&id);
    assert_eq!(
        fs::metadata(dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(run(&f, &["job", "logs", &id], 0), "sensitive\nerror");
    let inbox = json(&f, &["inbox", "--json"]);
    assert_eq!(inbox["rows"][0]["group"], "needs-you");
    for item in [status, inbox, json(&f, &["handoff", "--json"])] {
        assert!(!item.to_string().contains("sensitive"));
    }
    std::thread::scope(|s| {
        let collect = || {
            json(&f, &["job", "collect", "--json"])
                .as_array()
                .unwrap()
                .len()
        };
        let other = s.spawn(collect);
        assert_eq!(collect() + other.join().unwrap(), 1);
    });
    assert_eq!(
        json(&f, &["inbox", "--json"])["rows"],
        serde_json::json!([])
    );
    assert!(run(&f, &["job", "wait", &id], 17).contains("failed (17)"));
    assert!(f.ssh_args().is_none());
}

#[test]
fn stops_own_child_and_handles_missing_executables() {
    let f = Fixture::new();
    let id = start(&f, "echo started; trap '' TERM; sleep 20");
    for _ in 0..100 {
        if run(&f, &["job", "logs", &id], 0) == "started" {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
    assert_eq!(run(&f, &["job", "logs", &id], 0), "started");
    assert_eq!(
        json(&f, &["job", "stop", &id, "--json"])["state"],
        "stopped"
    );
    run(&f, &["job", "wait", &id], 143);
    let id = run(&f, &["job", "start", "--", "fleet-nonexistent-program"], 0);
    run(&f, &["job", "wait", &id], 127);
    run(&f, &["job", "stop", "../state"], 1);
}

#[test]
fn workflow_is_explicit_preserves_arguments_and_stops_at_failure() {
    let f = Fixture::new();
    fs::write(
        f.home.join("fleet-workflows.toml"),
        r#"
[workflows]
check = [["printf","%s","$(echo literal)"],["sh","-c","exit 12"],["touch","forbidden"]]
bad = [[]]
"#,
    )
    .unwrap();
    assert_eq!(json(&f, &["workflow", "list", "--json"])["check"], 3);
    run(&f, &["workflow", "run", "bad"], 1);
    assert_eq!(json(&f, &["jobs", "--json"]), serde_json::json!([]));
    let id = run(&f, &["workflow", "run", "check"], 0);
    run(&f, &["job", "wait", &id], 12);
    assert!(run(&f, &["job", "logs", &id], 0).contains("$(echo literal)"));
    assert_eq!(json(&f, &["job", "show", &id, "--json"])["step"], 2);
    assert!(!f.home.join("forbidden").exists());
}

#[test]
fn bounded_logs_and_interrupted_worker() {
    let f = Fixture::new();
    let id = start(&f, "head -c 1200000 /dev/zero | tr '\\000' x; echo tail");
    run(&f, &["job", "wait", &id], 0);
    let log = run(&f, &["job", "logs", &id], 0);
    assert!(log.len() <= 1024 * 1024 && log.ends_with("tail"));
    let file = f
        .root
        .join("state/fleet/jobs")
        .join(&id)
        .join("status.json");
    let mut record: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    record["state"] = "running".into();
    record["finished_ms"] = Value::Null;
    fs::write(file, record.to_string()).unwrap();
    assert_eq!(
        json(&f, &["job", "show", &id, "--json"])["state"],
        "interrupted"
    );
    run(&f, &["job", "stop", &id], 1);
}

#[test]
fn inbox_correlates_confirmed_sessions_and_reports_unavailable_sources() {
    let f = Fixture::new();
    const REQUEST: &str = "hook-request-must-stay-out-of-inbox";
    run(
        &f,
        &[
            "hook",
            "set",
            "--agent",
            "pi",
            "--session-id",
            "abc",
            "--state",
            "needs-input",
            "--request",
            REQUEST,
        ],
        0,
    );
    f.write_bin("herdr",r#"#!/bin/sh
[ "$*" = "agent list" ] || exit 1
echo '{"result":{"agents":[{"pane_id":"w1:p2","terminal_id":"t1","agent":"pi","agent_status":"unknown","agent_session":{"kind":"id","value":"abc"}}]}}'
"#);
    let snapshot = || {
        let out = f
            .fleet_scripted()
            .env("HERDR_ENV", "1")
            .args(["inbox", "--json"])
            .output()
            .unwrap();
        serde_json::from_slice::<Value>(&out.stdout).unwrap()
    };
    let data = snapshot();
    assert_eq!(data["rows"].as_array().unwrap().len(), 1);
    assert_eq!(data["rows"][0]["source"], "herdr");
    assert_eq!(data["rows"][0]["group"], "needs-you");
    assert!(!data.to_string().contains(REQUEST));
    assert!(data["rows"][0]["detail"].as_str().unwrap().contains("hook"));
    f.write_bin("herdr", "#!/bin/sh\nexit 1\n");
    let data = snapshot();
    assert_eq!(data["rows"][0]["source"], "hook");
    assert_eq!(data["warnings"].as_array().unwrap().len(), 1);
    assert!(!data.to_string().contains(REQUEST));
}

#[test]
fn handoff_detects_repeated_dirty_edits_in_same_checkout() {
    let f = Fixture::new();
    if Command::new("git").arg("--version").output().is_err() {
        assert!(std::env::var_os("FLEET_REQUIRE_GIT").is_none());
        return;
    }
    for args in [
        vec!["init", "-q"],
        vec![
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "commit",
            "-qm",
            "init",
            "--allow-empty",
        ],
    ] {
        assert!(Command::new("git")
            .current_dir(&f.home)
            .env_clear()
            .env("PATH", f.path())
            .env("HOME", &f.home)
            .args(args)
            .status()
            .unwrap()
            .success());
    }
    let file = f.home.join("untracked");
    fs::write(&file, "first").unwrap();
    let id = start(&f, "true");
    run(&f, &["job", "wait", &id], 0);
    let note = || {
        run(
            &f,
            &[
                "handoff",
                "--goal",
                "Review",
                "--constraint",
                "Local",
                "--next",
                "Decide",
            ],
            0,
        )
    };
    assert!(note().contains("same checkout"), "{}", note());
    fs::write(file, "second").unwrap();
    let text = note();
    for expect in ["Review", "Local", "Decide", "stale after edits"] {
        assert!(text.contains(expect), "{text}")
    }
    let other = f
        .fleet_scripted()
        .current_dir(&f.bin)
        .args(["handoff", "--json"])
        .output()
        .unwrap();
    assert!(!String::from_utf8_lossy(&other.stdout).contains(&id));
}

#[test]
fn jobs_mark_unattended_and_computer_refuses_before_config_lookup() {
    let f = Fixture::new();
    let id = start(&f, "test \"$FLEET_UNATTENDED\" = 1");
    run(&f, &["job", "wait", &id], 0);
    let out = f
        .fleet_scripted()
        .env("FLEET_UNATTENDED", "1")
        .args(["computer", "laptop"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("unattended"));
    assert!(f.ssh_args().is_none());
}

#[test]
fn same_id_across_producers_requires_an_unambiguous_clear() {
    let f = Fixture::new();
    for agent in ["pi", "codex"] {
        run(
            &f,
            &[
                "hook",
                "set",
                "--agent",
                agent,
                "--session-id",
                "abc",
                "--state",
                "idle",
            ],
            0,
        );
    }
    run(&f, &["hook", "clear", "--session-id", "abc"], 1);
    run(
        &f,
        &["hook", "clear", "--agent", "pi", "--session-id", "abc"],
        0,
    );
    run(
        &f,
        &["hook", "set", "--session-id", "abc", "--state", "running"],
        0,
    );
    let data = json(&f, &["inbox", "--json"]);
    assert_eq!(data["rows"].as_array().unwrap().len(), 1);
    assert_eq!(data["rows"][0]["name"], "codex");
}

#[test]
fn jj_snapshot_changes_invalidate_results_without_snapshotting_the_workspace() {
    let f = Fixture::new();
    fs::create_dir(f.home.join(".jj")).unwrap();
    f.write_bin(
        "jj",
        r#"#!/bin/sh
[ "$*" = "--ignore-working-copy log -r @ --no-graph -T commit_id" ] || exit 1
cat saved
"#,
    );
    let file = f.home.join("saved");
    fs::write(&file, "abc123").unwrap();
    let id = start(&f, "true");
    run(&f, &["job", "wait", &id], 0);
    let draft = run(&f, &["handoff"], 0);
    assert!(draft.contains("JJ abc123") && draft.contains("unverified checkout"));
    fs::write(&file, "def456").unwrap();
    assert!(run(&f, &["handoff"], 0).contains("stale after edits"));
}
