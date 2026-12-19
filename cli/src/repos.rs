//! One bounded scan per host. Only `fix` selects a writer, always locally.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use serde::Serialize;

use crate::config::{validate_repo_roots, FleetConfig};
use crate::doctor::{classify_ssh_stderr, SshState};
use crate::remote::{
    fan_out, printable, sh_quote, Endpoint, QueryOutput, Runner, REMOTE_PATH_SETUP,
};
use crate::select::HostFilter;
use crate::tailscale::Presence;
use crate::{presence_map, select_hosts, write_json, write_stdout, FleetError, ProcessEnv};

mod project;
pub use project::Detail;

const MAX_DIRECTORIES: usize = 256;
const COMMON: &str = include_str!("repo-common.sh");
const WORKTREE: &str = include_str!("repos/worktree.sh");

#[derive(Clone, Copy)]
pub enum View<'a> {
    Status,
    All,
    Project { name: &'a str, detail: Detail },
    Compare,
    Doctor,
    Checkout { verify_remotes: bool },
}

#[derive(Serialize)]
struct HostReport {
    host: String,
    #[serde(flatten)]
    scan: Scan,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum Scan {
    Unconfigured,
    Offline,
    Unreachable,
    Auth,
    Timeout,
    NoGit,
    ProbeFailed,
    Scanned {
        truncated: bool,
        truncated_roots: Vec<String>,
        timed_out: bool,
        unavailable_roots: Vec<String>,
        checkouts: Vec<Checkout>,
    },
}

#[derive(Serialize)]
struct Checkout {
    path: String,
    #[serde(flatten)]
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<project::Details>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Status {
    Error { reason: String },
    Ok(Snapshot),
}

#[derive(Serialize)]
struct Snapshot {
    branch: Option<String>,
    head: Option<String>,
    unborn: bool,
    dirty: Option<bool>,
    untracked: bool,
    unverified_reason: Option<String>,
    upstream: Upstream,
    origin: String,
    verification: String,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum Upstream {
    None,
    Missing {
        name: String,
    },
    Cached {
        name: String,
        commit: String,
        ahead: u64,
        behind: u64,
    },
}

pub fn run(
    config: &FleetConfig,
    names: &[String],
    filter: Option<&HostFilter>,
    roots: &[String],
    view: View,
    env: &ProcessEnv,
    json: bool,
) -> Result<(), FleetError> {
    validate_repo_roots(roots)?;
    if matches!(view, View::Checkout { .. })
        && (roots.len() != 1 || names.len() != 1 || filter.is_some())
    {
        return Err(FleetError::Usage(
            "fleet: --checkout requires one explicit HOST and path".into(),
        ));
    }
    let presence = presence_map(config);
    let hosts = select_hosts(config, names, filter, &presence)?;
    let runner = Runner::new(env);
    let reports = fan_out(&hosts, |name| {
        let host = &config.hosts[name];
        let paths = if roots.is_empty() {
            &host.repo_roots
        } else {
            roots
        };
        let local = name == &config.current_host;
        let scan = if paths.is_empty() {
            Scan::Unconfigured
        } else if !local && matches!(presence.get(name), Some(Presence::Offline { .. })) {
            Scan::Offline
        } else {
            let endpoint = if local {
                Endpoint::Local
            } else {
                Endpoint::Ssh {
                    target: host.ssh_target.clone(),
                }
            };
            scan_output(&runner.run(&endpoint, &probe(paths, view)), local)
        };
        HostReport {
            host: name.clone(),
            scan,
        }
    });
    if let View::Project { name, detail } = view {
        return project::show(config, &runner, reports, name, detail, json, roots);
    }
    let groups = match view {
        View::Compare => Some(compare(&reports, config)),
        View::Status if !json => {
            let mut groups = compare(&reports, config);
            groups.retain(|group| group.comparison == "different_heads");
            Some(groups)
        }
        _ => None,
    };
    if json {
        let verified = snapshots(&reports).any(|(_, _, row)| row.verification == "reachable");
        let mut output = serde_json::json!({
            "current_host": config.current_host,
            "remote_verified": verified,
            "hosts": reports,
        });
        if let Some(groups) = groups {
            output["groups"] = serde_json::json!(groups);
        } else if !matches!(view, View::Status | View::All) {
            let findings: Vec<_> = snapshots(&reports)
                .flat_map(|(host, path, row)| {
                    row.issues().into_iter().map(
                        move |issue| serde_json::json!({"host":host, "path":path, "issue":issue}),
                    )
                })
                .collect();
            output["findings"] = serde_json::json!(findings);
        }
        write_json(&output)
    } else {
        write_stdout(render(&reports, view, groups.as_deref()))
    }
}

fn probe(roots: &[String], view: View) -> String {
    let mode = match view {
        View::Checkout {
            verify_remotes: true,
        } => "verify",
        View::Checkout {
            verify_remotes: false,
        } => "exact",
        _ => "scan",
    };
    let args = roots
        .iter()
        .map(|root| sh_quote(root.trim_end_matches('/')))
        .collect::<Vec<_>>()
        .join(" ");
    format!(": fleet-repos; {REMOTE_PATH_SETUP}; limit={MAX_DIRECTORIES}; mode={mode}; set -- {args};\n{COMMON}\n{WORKTREE}\n{}", include_str!("repos.sh"))
}

fn scan_output(output: &QueryOutput, local: bool) -> Scan {
    if output.timed_out {
        return parse_scan(&output.stdout, true).unwrap_or(Scan::Timeout);
    }
    if !local && output.code == 255 {
        return match classify_ssh_stderr(&output.stderr) {
            SshState::Auth => Scan::Auth,
            _ => Scan::Unreachable,
        };
    }
    if !output.success() {
        return Scan::ProbeFailed;
    }
    if output.stdout == "no_git\n" {
        return Scan::NoGit;
    }
    parse_scan(&output.stdout, false).unwrap_or(Scan::ProbeFailed)
}

fn parse_scan(stdout: &str, timed_out: bool) -> Option<Scan> {
    let body = stdout.strip_prefix("fleet-repos\n")?;
    // Discard any torn line; only the deadline permits a missing end marker.
    let body = if timed_out {
        &body[..body.rfind('\n').map_or(0, |i| i + 1)]
    } else {
        body.strip_suffix("end\n")?
    };
    let mut lines = body.split_terminator('\n');
    let mut truncated_roots = Vec::new();
    let mut unavailable_roots = Vec::new();
    let mut paths = BTreeMap::new();
    while let Some(line) = lines.next() {
        let (kind, path) = line.split_once(' ')?;
        if !path.starts_with('/') || path.contains("//") {
            return None;
        }
        match kind {
            "unavailable" => unavailable_roots.push(path.to_owned()),
            "truncated" => truncated_roots.push(path.to_owned()),
            "path" => {
                let row = match lines.next() {
                    None if timed_out => "timeout",
                    other => other?,
                };
                paths.entry(path.to_owned()).or_insert(parse_status(row)?);
            }
            _ => return None,
        }
    }
    Some(Scan::Scanned {
        truncated: !truncated_roots.is_empty(),
        truncated_roots,
        timed_out,
        unavailable_roots,
        checkouts: paths
            .into_iter()
            .map(|(path, status)| Checkout {
                path,
                status,
                details: None,
            })
            .collect(),
    })
}

fn oid(value: &str) -> Option<String> {
    (matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| value.to_owned())
}

pub(crate) fn is_identity(id: &str) -> bool {
    let Some((host, path)) = id.split_once('/') else {
        return false;
    };
    host.as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b".-".contains(&b))
        && path.split('/').enumerate().all(|(i, part)| {
            if i == 0 && part.starts_with("did:plc:") {
                return part.len() == 32
                    && part[8..]
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b));
            }
            !matches!(part, "" | "." | "..")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b))
        })
}

fn canonical<'a>(config: &'a FleetConfig, origin: &'a str) -> &'a str {
    config
        .repo_aliases
        .get(origin)
        .map_or(origin, String::as_str)
}

fn parse_status(line: &str) -> Option<Status> {
    if matches!(
        line,
        "not_checkout"
            | "inaccessible"
            | "invalid_or_untrusted"
            | "timeout"
            | "unsupported_git"
            | "status_failed"
    ) {
        return Some(Status::Error {
            reason: line.into(),
        });
    }
    if line.chars().any(char::is_control) {
        return None;
    }
    let fields: [&str; 11] = line.split(' ').collect::<Vec<_>>().try_into().ok()?;
    let [branch, head, dirty, untracked, reason, name, cache, ahead, behind, origin, verification] =
        fields;
    if branch.is_empty()
        || branch.contains(':')
        || name.contains(':')
        || name.is_empty()
        || !matches!(reason, "ok" | "filters" | "submodules")
        || !matches!(
            verification,
            "not_checked" | "skipped" | "reachable" | "failed"
        )
        || !(matches!(origin, "absent" | "unsupported") || is_identity(origin))
    {
        return None;
    }
    let flag = |value| match value {
        "0" => Some(false),
        "1" => Some(true),
        _ => None,
    };
    let unborn = head == "(initial)";
    let upstream = match (name, cache, ahead, behind) {
        ("-", "-", "-", "-") => Upstream::None,
        (_, _, "-", "-") => Upstream::Missing { name: name.into() },
        (_, "-", _, _) => Upstream::Missing { name: name.into() },
        _ => Upstream::Cached {
            name: name.into(),
            commit: oid(cache)?,
            ahead: ahead.strip_prefix('+')?.parse().ok()?,
            behind: behind.strip_prefix('-')?.parse().ok()?,
        },
    };
    Some(Status::Ok(Snapshot {
        branch: (branch != "(detached)").then(|| branch.into()),
        head: if unborn { None } else { Some(oid(head)?) },
        unborn,
        dirty: (reason == "ok").then_some(flag(dirty)?),
        untracked: flag(untracked)?,
        unverified_reason: (reason != "ok").then(|| reason.into()),
        upstream,
        origin: origin.into(),
        verification: verification.into(),
    }))
}

fn snapshots(reports: &[HostReport]) -> impl Iterator<Item = (&str, &str, &Snapshot)> {
    reports.iter().flat_map(|report| {
        let rows = match &report.scan {
            Scan::Scanned { checkouts, .. } => checkouts.as_slice(),
            _ => &[],
        };
        rows.iter().filter_map(|row| match &row.status {
            Status::Ok(status) => Some((report.host.as_str(), row.path.as_str(), status)),
            _ => None,
        })
    })
}

#[derive(Serialize)]
struct Group<'a> {
    origin: &'a str,
    comparison: &'static str,
    members: Vec<Member<'a>>,
}

#[derive(Serialize)]
struct Member<'a> {
    host: &'a str,
    path: &'a str,
    head: Option<&'a str>,
    branch: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    matched_via: Option<&'static str>,
    #[serde(skip)]
    snapshot: &'a Snapshot,
}

fn compare<'a>(reports: &'a [HostReport], config: &'a FleetConfig) -> Vec<Group<'a>> {
    let mut groups = BTreeMap::<_, Vec<Member>>::new();
    for (host, path, status) in snapshots(reports) {
        // Never infer identity from a directory basename or an unavailable URL.
        if status.origin.contains('/') {
            groups
                .entry(canonical(config, &status.origin))
                .or_default()
                .push(Member {
                    host,
                    path,
                    head: status.head.as_deref(),
                    branch: status.branch.as_deref(),
                    matched_via: config
                        .repo_aliases
                        .contains_key(&status.origin)
                        .then_some("alias"),
                    snapshot: status,
                });
        }
    }
    groups
        .into_iter()
        .map(|(origin, members)| {
            let comparison = if members.len() == 1 {
                "single"
            } else if members.iter().any(|row| row.head.is_none()) {
                "incomplete"
            } else if members.iter().all(|row| row.head == members[0].head) {
                "same_head"
            } else {
                "different_heads"
            };
            Group {
                origin,
                comparison,
                members,
            }
        })
        .collect()
}

fn render(reports: &[HostReport], view: View, groups: Option<&[Group<'_>]>) -> String {
    let mut out = if matches!(
        view,
        View::Checkout {
            verify_remotes: true
        }
    ) {
        String::from("Origin check requested. Ahead/behind still use cached refs.\n")
    } else {
        String::from("Ahead/behind use cached refs only; remotes not verified.\n")
    };
    if reports.is_empty() {
        out.push_str("No matching hosts.\n");
    }
    let mut grouped = std::collections::BTreeSet::new();
    let mut collapsed = 0;
    if let Some(groups) = groups {
        for group in groups {
            let _ = writeln!(
                out,
                "{}  {}",
                group.origin,
                group.comparison.replace('_', " ")
            );
            for row in &group.members {
                grouped.insert((row.host, row.path));
                let _ = writeln!(
                    out,
                    "  {}:{}  {}{}",
                    printable(row.host),
                    printable(row.path),
                    row.snapshot.summary(View::Status),
                    if row.matched_via.is_some() {
                        "  (origin alias)"
                    } else {
                        ""
                    }
                );
            }
        }
    }
    for report in reports {
        let host = printable(&report.host);
        let note = match &report.scan {
            Scan::Unconfigured => "no repo_roots configured (use --root)",
            Scan::Offline => "offline (skipped)",
            Scan::Unreachable => "unreachable",
            Scan::Auth => "SSH authentication failed",
            Scan::Timeout => "query timed out",
            Scan::NoGit => "Git not found",
            Scan::ProbeFailed => "repository probe failed",
            Scan::Scanned {
                truncated_roots,
                unavailable_roots,
                timed_out,
                checkouts,
                ..
            } => {
                for checkout in checkouts {
                    if grouped.contains(&(report.host.as_str(), checkout.path.as_str())) {
                        continue;
                    }
                    let path = printable(&checkout.path);
                    match &checkout.status {
                        Status::Error { reason } => {
                            let _ =
                                writeln!(out, "{host}:{path}  Git status unavailable: {reason}");
                        }
                        Status::Ok(row) if matches!(view, View::Status) && row.matches_cache() => {
                            collapsed += 1
                        }
                        Status::Ok(row) => {
                            let _ = writeln!(out, "{host}:{path}  {}", row.summary(view));
                            if let Some(details) = &checkout.details {
                                details.render(&mut out);
                            }
                        }
                    }
                }
                for root in unavailable_roots {
                    let _ = writeln!(out, "{host}:{}  root unavailable", printable(root));
                }
                for root in truncated_roots {
                    let _ = writeln!(
                        out,
                        "{host}:{}  Discovery truncated; narrow --root.",
                        printable(root)
                    );
                }
                if *timed_out {
                    let _ = writeln!(out, "{host}: partial scan (timed out)");
                } else if checkouts.is_empty()
                    && unavailable_roots.is_empty()
                    && truncated_roots.is_empty()
                {
                    let _ = writeln!(out, "{host}: No checkouts found.");
                }
                continue;
            }
        };
        let _ = writeln!(out, "{host}: {note}");
    }
    if collapsed > 0 {
        let _ = writeln!(out, "{collapsed} clean checkout(s) match their own cache. Use --all to list them or compare to check HEADs.");
    }
    out
}

impl Snapshot {
    fn matches_cache(&self) -> bool {
        self.dirty == Some(false)
            && !self.untracked
            && is_identity(&self.origin)
            && matches!(
                self.upstream,
                Upstream::Cached {
                    ahead: 0,
                    behind: 0,
                    ..
                }
            )
    }

    fn issues(&self) -> Vec<&'static str> {
        let mut issues = Vec::new();
        match self.origin.as_str() {
            "absent" => issues.push("no_origin"),
            "unsupported" => issues.push("unsupported_origin"),
            _ => (),
        }
        if self.verification == "failed" {
            issues.push("origin_check_failed");
        }
        match self.upstream {
            Upstream::None if self.branch.is_some() => issues.push("no_upstream"),
            Upstream::Missing { .. } => issues.push("upstream_not_cached"),
            Upstream::Cached { ahead, behind, .. } if ahead > 0 && behind > 0 => {
                issues.push("diverged_from_cache")
            }
            _ => (),
        }
        if self.dirty.is_none() {
            issues.push("worktree_unverified");
        }
        issues
    }

    fn summary(&self, view: View) -> String {
        let mut text = String::new();
        if matches!(view, View::Doctor | View::Checkout { .. }) {
            let issues = self.issues();
            let diagnosis = if issues.is_empty() {
                "no cached issues".to_owned()
            } else {
                issues.join(", ").replace('_', " ")
            };
            return format!(
                "{diagnosis}  origin: {}  verification: {}",
                self.origin,
                self.verification.replace('_', " ")
            );
        }
        if let Some(id) = &self.head {
            let _ = write!(text, "{}  ", &id[..10]);
        }
        text.push_str(self.branch.as_deref().unwrap_or("detached HEAD"));
        if self.unborn {
            text.push_str(" (unborn)");
        }
        match &self.upstream {
            Upstream::None if self.branch.is_none() => (),
            Upstream::None => text.push_str("  no upstream"),
            Upstream::Missing { name } => {
                let _ = write!(text, "  upstream missing from cache: {name}");
            }
            Upstream::Cached { ahead, behind, .. } => {
                let _ = write!(text, "  ahead {ahead} behind {behind}");
            }
        }
        match self.dirty {
            None => {
                let _ = write!(
                    text,
                    "  unverified ({})",
                    self.unverified_reason.as_deref().unwrap_or("unknown")
                );
            }
            Some(true) => text.push_str("  dirty"),
            Some(false) if !self.untracked => text.push_str("  clean"),
            _ => (),
        }
        if self.untracked {
            text.push_str(if self.dirty == Some(false) {
                "  untracked"
            } else {
                ", untracked"
            });
        }
        if let Upstream::Cached { name, commit, .. } = &self.upstream {
            let _ = write!(text, "  {name}@{}", &commit[..10]);
        }
        if !matches!(view, View::Status | View::All) {
            let _ = write!(text, "  origin: {}", self.origin);
        }
        text
    }
}

pub fn fix(
    env: &ProcessEnv,
    checkout: &str,
    from: &str,
    to: &str,
    apply: bool,
    json: bool,
) -> Result<(), FleetError> {
    validate_repo_roots(&[checkout.to_owned()])?;
    if [from, to].iter().any(|url| {
        url.len() > 2048
            || url.chars().any(char::is_control)
            || url.contains(['?', '#', '%'])
            || url
                .trim_start_matches("ssh://")
                .trim_start_matches("git@")
                .contains('@')
    }) {
        return Err(FleetError::Usage(
            "fleet: use credential-free HTTPS or SSH URLs".into(),
        ));
    }
    let action = if apply { "apply" } else { "preview" };
    let args = [checkout.trim_end_matches('/'), from, to, action]
        .map(sh_quote)
        .join(" ");
    let script = format!("set -- {args};\n{COMMON}\n{}", include_str!("repo-fix.sh"));
    let output = Runner::new(env).run(&Endpoint::Local, &script);
    let result = output.stdout.trim();
    let Some((before, after)) = result
        .split_once(' ')
        .filter(|(before, after)| output.success() && is_identity(before) && is_identity(after))
    else {
        let message = match result {
            "no_git" => "Git not found",
            "unsafe" => "use credential-free HTTPS or SSH URLs",
            "unchanged" => "the requested URLs are identical",
            "checkout" => {
                "expected a standalone local Git checkout, not a symlink or shared worktree"
            }
            "locked" => "Git configuration is locked",
            "mismatch" => "expected origin does not match the single configured origin",
            "ambiguous" => "explicit push URLs or URL rewrites require manual review",
            _ => "could not confirm the repair; check local Git configuration",
        };
        return Err(FleetError::Usage(format!("fleet: repos fix: {message}")));
    };
    let transport = |url: &str| {
        if url.starts_with("https://") {
            "https"
        } else {
            "ssh"
        }
    };
    let old_protocol = transport(from);
    let new_protocol = transport(to);
    if json {
        write_json(&serde_json::json!({
            "checkout": checkout, "remote": "origin", "applied": apply,
            "before": before, "before_protocol": old_protocol,
            "after": after, "after_protocol": new_protocol,
        }))
    } else {
        let label = if apply {
            "Applied"
        } else {
            "Preview (no change; rerun with --apply)"
        };
        write_stdout(format!(
            "{label}: {checkout}  origin: {before} ({old_protocol}) -> {after} ({new_protocol})\n"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadline_preserves_finished_rows_and_marks_the_interrupted_checkout() {
        let output = QueryOutput {
            timed_out: true,
            code: 124,
            stdout: "fleet-repos\npath /a\nmain (initial) 0 0 ok - - - - absent not_checked\npath /b\npartial".into(),
            stderr: "secret".into(),
        };
        let Scan::Scanned {
            timed_out: true,
            checkouts,
            ..
        } = scan_output(&output, false)
        else {
            panic!("lost partial scan")
        };
        assert_eq!(checkouts.len(), 2);
        assert!(matches!(checkouts[0].status, Status::Ok(_)));
        assert!(matches!(&checkouts[1].status, Status::Error { reason } if reason == "timeout"));
    }
}
