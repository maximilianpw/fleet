//! Resolve a project across the selected inventory before asking for details.
//! No file names from unrelated repositories should cross the SSH boundary.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::path::Path;

use serde::Serialize;

use super::{
    canonical, is_identity, oid, render, snapshots, Checkout, HostReport, Scan, Snapshot, Status,
    Upstream, View, COMMON, WORKTREE,
};
use crate::agents::{now_secs, repo_activity, AgentEnv, AgentState, RepoActivity};
use crate::remote::{
    fan_out, printable, sh_quote, validate_script_value, Endpoint, Runner, REMOTE_PATH_SETUP,
};
use crate::{write_json, write_stdout, FleetConfig, FleetError};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Detail {
    Inspect,
    Diff { files: bool },
}

#[derive(Serialize)]
pub(super) struct Details {
    matched_via: &'static str,
    risks: Vec<&'static str>,
    changes: Option<Changes>,
    #[serde(skip_serializing_if = "Option::is_none")]
    inspection: Option<Inspection>,
}

#[derive(Serialize)]
struct Changes {
    staged: usize,
    unstaged: usize,
    conflicts: usize,
    untracked: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    files: Option<Vec<FileChange>>,
    truncated: bool,
}

#[derive(Serialize)]
struct FileChange {
    xy: String,
    path: String,
}

#[derive(Default, Serialize)]
struct Inspection {
    branches: Vec<Branch>,
    branches_truncated: bool,
    repository_stashes: Option<usize>,
    operations: Vec<String>,
    reported_agents: Option<Vec<Agent>>,
}

#[derive(Serialize)]
struct Branch {
    name: String,
    head: String,
    upstream: Option<String>,
    tracking: String,
}

#[derive(Serialize)]
struct Agent {
    agent: String,
    state: AgentState,
    updated_at: u64,
}

fn resolve(config: &FleetConfig, reports: &[HostReport], name: &str) -> Result<String, FleetError> {
    if is_identity(name) {
        return Ok(canonical(config, name).to_owned());
    }
    let mut candidates = BTreeSet::new();
    for (_, _, row) in snapshots(reports) {
        if !is_identity(&row.origin) {
            continue;
        }
        let id = canonical(config, &row.origin);
        if [id, &row.origin]
            .iter()
            .any(|id| id.rsplit('/').next() == Some(name))
        {
            candidates.insert(id);
        }
    }
    match candidates.len() {
        0 => Err(FleetError::Usage(
            "fleet: no matching origin observed; check fleet repos --all and unavailable hosts"
                .into(),
        )),
        1 => Ok(candidates.first().unwrap().to_string()),
        _ => Err(FleetError::Usage(format!(
            "fleet: ambiguous repository; specify one of: {}",
            candidates.into_iter().collect::<Vec<_>>().join(", ")
        ))),
    }
}

pub(super) fn show(
    config: &FleetConfig,
    runner: &Runner,
    mut reports: Vec<HostReport>,
    name: &str,
    detail: Detail,
    json: bool,
    roots: &[String],
) -> Result<(), FleetError> {
    let id = resolve(config, &reports, name)?;
    let mut inventory_complete = !reports.is_empty();
    for report in &mut reports {
        if let Scan::Scanned {
            checkouts,
            timed_out,
            truncated,
            unavailable_roots,
            ..
        } = &mut report.scan
        {
            inventory_complete &= !*timed_out && !*truncated && unavailable_roots.is_empty();
            checkouts.retain(|row| match &row.status {
                Status::Error { .. } => {
                    inventory_complete = false;
                    true
                }
                Status::Ok(s) => {
                    inventory_complete &= is_identity(&s.origin);
                    canonical(config, &s.origin) == id
                }
            });
        } else {
            inventory_complete = false;
        }
    }
    let probes = fan_out(&reports, |report| query(config, runner, report, detail));
    let mut touches = BTreeMap::<String, BTreeSet<(&str, &str)>>::new();
    let mut actions = Vec::new();
    let mut risks = BTreeSet::new();
    let mut heads = BTreeSet::new();
    let mut observed = 0;
    for (report, probe) in reports.iter_mut().zip(probes) {
        let Scan::Scanned { checkouts, .. } = &mut report.scan else {
            continue;
        };
        let mut rows = probe.rows.into_iter();
        let mut matched = false;
        for checkout in checkouts {
            let Status::Ok(snapshot) = &checkout.status else {
                continue;
            };
            matched = true;
            observed += 1;
            if let Some(head) = &snapshot.head {
                heads.insert(head.as_str());
            }
            let mut details = rows.next().flatten().unwrap_or_else(|| {
                inventory_complete = false;
                Details {
                    matched_via: "origin",
                    changes: None,
                    inspection: None,
                    risks: vec!["detail_unavailable"],
                }
            });
            if snapshot.origin != id {
                details.matched_via = "alias";
            }
            if let Some(inspection) = &mut details.inspection {
                inspection.reported_agents = probe.agents.as_deref().map(|agents| {
                    agents
                        .iter()
                        .filter(|a| Path::new(&a.cwd).starts_with(&checkout.path))
                        .map(|a| Agent {
                            agent: printable(&a.agent),
                            state: a.state,
                            updated_at: a.updated_at,
                        })
                        .collect()
                });
            }
            details.assess(snapshot);
            risks.extend(details.risks.iter().copied());
            if let Some(files) = details.changes.as_ref().and_then(|c| c.files.as_ref()) {
                for file in files {
                    touches
                        .entry(file.path.clone())
                        .or_default()
                        .insert((&report.host, &checkout.path));
                }
            }
            checkout.details = Some(details);
        }
        if matched && !matches!(detail, Detail::Diff { files: true }) {
            let mut argv = vec!["fleet", "repos", "diff", &id, "--host", &report.host];
            for path in roots {
                argv.extend(["--root", path]);
            }
            if detail != Detail::Inspect {
                argv.push("--files");
            }
            argv.push("--json");
            actions.push(serde_json::json!({"argv":argv,"mutates":false}));
        }
    }
    if !inventory_complete {
        risks.insert("incomplete_inventory");
    }
    if observed == 0 {
        risks.insert("not_observed");
    }
    if heads.len() > 1 {
        risks.insert("different_heads");
    }
    let overlaps: Vec<_> = touches
        .into_iter()
        .filter_map(|(path, rows)| (rows.len() > 1).then_some(path))
        .collect();
    if !overlaps.is_empty() {
        risks.insert("possible_overlap");
    }
    if json {
        write_json(&serde_json::json!({
            "repository": id, "observed_at": now_secs(), "remote_verified": false,
            "inventory_complete": inventory_complete, "matched_checkouts": observed,
            "hosts": reports, "risks": risks, "possible_overlaps": overlaps, "next_actions": actions,
        }))
    } else {
        let mut text = format!("{id}  ({observed} observed)\n");
        text.push_str(&render(&reports, View::All, None));
        for file in overlaps {
            let _ = writeln!(text, "Possible overlap: {}", printable(&file));
        }
        if !risks.is_empty() {
            let _ = writeln!(
                text,
                "Attention: {}",
                risks.into_iter().collect::<Vec<_>>().join(", ")
            );
        }
        if !actions.is_empty() {
            let flag = if detail == Detail::Inspect {
                ""
            } else {
                " --files"
            };
            let _ = writeln!(
                text,
                "Next: fleet repos diff {id}{flag} (use the same host and root selection)"
            );
        }
        write_stdout(text)
    }
}

impl Details {
    fn assess(&mut self, snapshot: &Snapshot) {
        self.risks.extend(snapshot.issues());
        if snapshot.branch.is_none() {
            self.risks.push("detached_head");
        }
        if let Upstream::Cached { ahead, behind, .. } = snapshot.upstream {
            if ahead > 0 {
                self.risks.push("ahead_of_cache");
            }
            if behind > 0 {
                self.risks.push("behind_cache");
            }
        }
        if let Some(c) = &self.changes {
            if c.staged > 0 || c.unstaged > 0 {
                self.risks.push("tracked_changes");
            }
            if c.untracked > 0 {
                self.risks.push("untracked_files");
            }
            if c.conflicts > 0 {
                self.risks.push("unmerged_paths");
            }
            if c.truncated {
                self.risks.push("files_truncated");
            }
        } else {
            self.risks.push("changes_unknown");
        }
        if let Some(info) = &self.inspection {
            if !info.operations.is_empty() {
                self.risks.push("operation_in_progress");
            }
            if info.branches_truncated {
                self.risks.push("branches_truncated");
            }
            if info
                .branches
                .iter()
                .any(|branch| branch.tracking.contains("ahead "))
            {
                self.risks.push("branch_ahead_of_cache");
            }
            if info
                .branches
                .iter()
                .any(|branch| branch.upstream.is_none() || branch.tracking == "gone")
            {
                self.risks.push("branch_without_cached_upstream");
            }
            match info.repository_stashes {
                None => self.risks.push("stash_count_unknown"),
                Some(0) => (),
                Some(_) => self.risks.push("repository_stashes"),
            }
            match &info.reported_agents {
                Some(agents) if agents.iter().any(|a| a.state.is_busy()) => {
                    self.risks.push("agent_reported_busy")
                }
                None => self.risks.push("agent_activity_unknown"),
                _ => (),
            }
        }
    }

    pub(super) fn render(&self, out: &mut String) {
        if self.matched_via == "alias" {
            out.push_str("  Matched by configured origin alias\n");
        }
        if let Some(c) = &self.changes {
            let _ = writeln!(
                out,
                "  staged {}  unstaged {}  unmerged {}  untracked {}",
                c.staged, c.unstaged, c.conflicts, c.untracked
            );
            for file in c.files.iter().flatten() {
                let _ = writeln!(out, "  {}  {}", file.xy, printable(&file.path));
            }
        } else {
            out.push_str("  Changes unknown\n");
        }
        if let Some(info) = &self.inspection {
            for op in &info.operations {
                let _ = writeln!(out, "  In progress: {op}");
            }
            for b in &info.branches {
                let _ = writeln!(
                    out,
                    "  {} {}  {}  {}",
                    &b.head[..10],
                    b.name,
                    b.upstream.as_deref().unwrap_or("upstream"),
                    b.tracking
                );
            }
            if let Some(count) = info.repository_stashes {
                let _ = writeln!(out, "  Repository stashes: {count}");
            }
            for a in info.reported_agents.iter().flatten() {
                let _ = writeln!(
                    out,
                    "  {} reported {} at {}",
                    a.agent,
                    a.state.label(),
                    a.updated_at
                );
            }
        }
        if !self.risks.is_empty() {
            let _ = writeln!(out, "  {}", self.risks.join(", "));
        }
    }
}

#[derive(Default)]
struct Probe {
    rows: Vec<Option<Details>>,
    agents: Option<Vec<RepoActivity>>,
}

fn query(config: &FleetConfig, runner: &Runner, report: &HostReport, detail: Detail) -> Probe {
    let Scan::Scanned { checkouts, .. } = &report.scan else {
        return Probe::default();
    };
    let local = report.host == config.current_host;
    let endpoint = if local {
        Endpoint::Local
    } else {
        Endpoint::Ssh {
            target: config.hosts[&report.host].ssh_target.clone(),
        }
    };
    let mode = match detail {
        Detail::Inspect => "inspect",
        Detail::Diff { files: false } => "diff",
        Detail::Diff { files: true } => "files",
    };
    let mut args = String::new();
    for Checkout { path, status, .. } in checkouts {
        let Status::Ok(row) = status else { continue };
        if validate_script_value(path).is_err()
            || path.contains('\u{fffd}')
            || path.split('/').any(|p| matches!(p, "." | ".."))
        {
            break;
        }
        let next = [path, &row.origin, row.head.as_deref().unwrap_or("-")]
            .map(sh_quote)
            .join(" ");
        if args.len() + next.len() > 49152 {
            break;
        }
        args.push(' ');
        args.push_str(&next);
    }
    if args.is_empty() {
        return Probe::default();
    }
    let activity = if local { "local" } else { "remote" };
    let script = format!(": fleet-project; {REMOTE_PATH_SETUP}; mode={mode}; activity={activity}; set --{args};\n{COMMON}\n{WORKTREE}\n{}", include_str!("project.sh"));
    let output = runner.run(&endpoint, &script);
    let Some(body) = output.stdout.strip_prefix("fleet-project\n") else {
        return Probe::default();
    };
    let mut rows = Vec::new();
    let mut remaining = body;
    while let Some((row, rest)) = remaining
        .strip_prefix("begin\n")
        .and_then(|s| s.split_once("\nend\n"))
    {
        rows.push(parse_details(row, detail));
        remaining = rest;
    }
    let agents = if detail != Detail::Inspect {
        None
    } else if local {
        repo_activity(&AgentEnv::from_os())
    } else {
        remaining
            .strip_prefix("agents\n")
            .and_then(|json| serde_json::from_str(json).ok())
    };
    Probe { rows, agents }
}

fn parse_details(row: &str, detail: Detail) -> Option<Details> {
    let mut changes = None;
    let mut inspection = Inspection::default();
    let mut history = false;
    let mut files = Vec::new();
    for line in row.split('\n') {
        let (tag, value) = line.split_once(' ').unwrap_or((line, ""));
        match tag {
            "file" if matches!(detail, Detail::Diff { files: true }) && files.len() < 128 => {
                let (xy, path) = value.split_once(' ')?;
                if xy.len() != 2 || !xy.bytes().all(|b| b".MADUT?!".contains(&b)) {
                    return None;
                }
                files.push(FileChange {
                    xy: xy.into(),
                    path: decode_path(path)?,
                });
            }
            "counts" => {
                let [staged, unstaged, conflicts, untracked, truncated]: [usize; 5] = value
                    .split(' ')
                    .map(str::parse)
                    .collect::<Result<Vec<_>, _>>()
                    .ok()?
                    .try_into()
                    .ok()?;
                changes = Some(Changes {
                    staged,
                    unstaged,
                    conflicts,
                    untracked,
                    truncated: truncated != 0,
                    files: matches!(detail, Detail::Diff { files: true })
                        .then(|| std::mem::take(&mut files)),
                });
            }
            "unknown" => (),
            "operation"
                if matches!(
                    value,
                    "rebase-merge"
                        | "rebase-apply"
                        | "MERGE_HEAD"
                        | "CHERRY_PICK_HEAD"
                        | "REVERT_HEAD"
                        | "BISECT_START"
                        | "sequencer"
                ) =>
            {
                inspection.operations.push(value.into())
            }
            "stashes" => inspection.repository_stashes = Some(value.parse().ok()?),
            "branch" if inspection.branches.len() < 64 => {
                let mut fields = value.splitn(4, ' ');
                let name = fields.next()?;
                let head = oid(fields.next()?)?;
                let upstream = fields.next()?;
                let tracking = fields.next()?;
                if value.contains(':') || value.chars().any(char::is_control) {
                    return None;
                }
                inspection.branches.push(Branch {
                    name: name.into(),
                    head,
                    upstream: (!upstream.is_empty()).then(|| upstream.into()),
                    tracking: match (upstream, tracking) {
                        ("", _) => "none",
                        (_, "") => "matches_cache",
                        (_, value) => value,
                    }
                    .into(),
                });
            }
            "branches_truncated" => inspection.branches_truncated = true,
            "history" => history = true,
            _ => return None,
        }
    }
    let mut risks = Vec::new();
    if detail == Detail::Inspect && !history {
        risks.push("history_unknown");
    }
    Some(Details {
        matched_via: "origin",
        changes,
        inspection: history.then_some(inspection),
        risks,
    })
}

// With core.quotePath=true, Git C-quotes non-ASCII bytes and control characters.
fn decode_path(raw: &str) -> Option<String> {
    if !raw.starts_with('"') {
        return Some(raw.to_owned());
    }
    let mut bytes = raw.strip_prefix('"')?.strip_suffix('"')?.bytes();
    let mut path = Vec::new();
    while let Some(byte) = bytes.next() {
        if byte != b'\\' {
            path.push(byte);
            continue;
        }
        path.push(match bytes.next()? {
            b'a' => 7,
            b'b' => 8,
            b't' => 9,
            b'n' => 10,
            b'v' => 11,
            b'f' => 12,
            b'r' => 13,
            b @ (b'"' | b'\\') => b,
            first @ b'0'..=b'3' => {
                let octal = [first, bytes.next()?, bytes.next()?];
                u8::from_str_radix(std::str::from_utf8(&octal).ok()?, 8).ok()?
            }
            _ => return None,
        });
    }
    String::from_utf8(path).ok()
}
