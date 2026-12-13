use super::{jobs, output};
use crate::{process::run_group_with_deadline, remote::printable};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Write},
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub(super) enum Checkout {
    Git {
        revision: String,
        changed: usize,
        fingerprint: String,
    },
    Jj {
        jj_commit: String,
    },
}

fn query(tool: &str, args: &[&str]) -> Option<Vec<u8>> {
    let result = run_group_with_deadline(
        Command::new(tool)
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args(args),
        Duration::from_secs(3),
        Duration::from_millis(100),
        Duration::from_millis(10),
    )
    .ok()?;
    (result.code == 0).then_some(result.stdout)
}

impl Checkout {
    pub fn current() -> Option<Self> {
        let cwd = std::env::current_dir().ok()?;
        let root = cwd
            .ancestors()
            .find(|p| p.join(".jj").exists() || p.join(".git").exists())?;
        if root.join(".git").exists() {
            if let Some(git) = Self::git(root) {
                return Some(git);
            }
        }
        // JJ's saved commit can lag edits. Never force a snapshot or
        // claim the working tree is unchanged based on this ID alone.
        if !root.join(".jj").exists() {
            return None;
        }
        let commit = String::from_utf8(query(
            "jj",
            &[
                "--ignore-working-copy",
                "log",
                "-r",
                "@",
                "--no-graph",
                "-T",
                "commit_id",
            ],
        )?)
        .ok()?;
        let id = commit.trim();
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        Some(Self::Jj {
            jj_commit: id.into(),
        })
    }

    fn git(expected_root: &Path) -> Option<Self> {
        use std::hash::{Hash, Hasher};
        let root = PathBuf::from(
            String::from_utf8(query("git", &["rev-parse", "--show-toplevel"])?)
                .ok()?
                .trim_end_matches('\n'),
        );
        if root != expected_root {
            return None;
        }
        let revision = String::from_utf8(query("git", &["rev-parse", "--verify", "HEAD"])?)
            .ok()?
            .trim()
            .to_owned();
        let status = query(
            "git",
            &[
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--no-renames",
            ],
        )?;
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        status.hash(&mut hash);
        let mut changed = 0;
        for row in status.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let path = Path::new(std::ffi::OsStr::from_bytes(row.get(3..)?));
            match root.join(path).symlink_metadata() {
                Ok(m) => (
                    m.ino(),
                    m.size(),
                    m.mtime(),
                    m.mtime_nsec(),
                    m.ctime(),
                    m.ctime_nsec(),
                )
                    .hash(&mut hash),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(_) => return None,
            }
            changed += 1;
        }
        Some(Self::Git {
            revision,
            changed,
            fingerprint: format!("{:016x}", hash.finish()),
        })
    }
}

pub(super) fn handoff(
    goal: Option<String>,
    constraints: Vec<String>,
    next: Option<String>,
    json: bool,
) -> io::Result<()> {
    let cwd = std::env::current_dir()?;
    let checkout = Checkout::current();
    let mut notes = Vec::new();
    for job in jobs::list()?.into_iter().filter(|j| j.cwd == cwd).take(10) {
        let evidence = match (&checkout, &job.checkout) {
            (Some(now), Some(then)) if now != then => "stale after edits",
            (Some(Checkout::Git { .. }), Some(_)) => "same checkout",
            _ => "unverified checkout",
        };
        notes.push(format!(
            "{} · {} · {} · {}",
            job.id,
            printable(&job.name),
            job.detail(),
            evidence
        ));
    }
    if json {
        return output(
            &serde_json::json!({"cwd":cwd,"checkout":checkout,"goal":goal,"constraints":constraints,"jobs":notes,"next":next}),
        );
    }
    let mut out = io::stdout().lock();
    writeln!(
        out,
        "# Handoff\n\n## Goal\n{}\n\n## Constraints",
        printable(goal.as_deref().unwrap_or("[Describe the goal]"))
    )?;
    for item in constraints {
        writeln!(out, "- {}", printable(&item))?;
    }
    writeln!(
        out,
        "\n## Workspace\n{}",
        printable(&cwd.display().to_string())
    )?;
    match checkout {
        Some(Checkout::Git {
            revision, changed, ..
        }) => writeln!(
            out,
            "Git {} · {changed} changed paths",
            printable(&revision)
        )?,
        Some(Checkout::Jj { jj_commit }) => writeln!(
            out,
            "JJ {jj_commit} · last snapshot only, working tree unverified"
        )?,
        None => writeln!(out, "Revision unknown")?,
    }
    writeln!(out, "\n## Recent jobs in this directory")?;
    if notes.is_empty() {
        writeln!(out, "No recorded jobs.")?;
    }
    for note in notes {
        writeln!(out, "- {note}")?;
    }
    writeln!(
        out,
        "\n## Next\n{}",
        printable(next.as_deref().unwrap_or("[Next action or open question]"))
    )
}
