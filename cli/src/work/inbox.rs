use super::{
    jobs::{self, Job, State},
    output,
};
use crate::{
    agents::{self, AgentEnv, AgentState},
    process::run_with_deadline,
    remote::printable,
};
use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEventKind, KeyModifiers},
    execute,
    style::{Color, ResetColor, SetForegroundColor},
    terminal::{self, Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen},
};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, IsTerminal, Write},
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

#[derive(Serialize, PartialEq, Eq, PartialOrd, Ord, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
enum Group {
    NeedsYou,
    Review,
    Working,
    Unknown,
    Idle,
}

impl Group {
    fn title(self) -> &'static str {
        match self {
            Self::NeedsYou => "NEEDS YOU",
            Self::Review => "READY FOR REVIEW",
            Self::Working => "WORKING",
            Self::Unknown => "UNVERIFIED",
            Self::Idle => "IDLE",
        }
    }
    fn color(self) -> Color {
        match self {
            Self::NeedsYou => Color::Yellow,
            Self::Review => Color::Green,
            Self::Working => Color::Cyan,
            _ => Color::DarkGrey,
        }
    }
}

#[derive(Serialize)]
struct Row {
    group: Group,
    source: &'static str,
    id: String,
    name: String,
    directory: String,
    detail: String,
    #[serde(skip)]
    job: Option<Job>,
    #[serde(skip)]
    terminal: Option<(String, Option<Session>)>,
}

#[derive(Deserialize)]
struct HerdrReply {
    result: HerdrList,
}
#[derive(Deserialize)]
struct HerdrList {
    agents: Vec<Pane>,
}
#[derive(Deserialize)]
struct Pane {
    pane_id: String,
    terminal_id: String,
    agent: String,
    agent_status: String,
    cwd: Option<String>,
    foreground_cwd: Option<String>,
    agent_session: Option<Session>,
}
#[derive(Deserialize, PartialEq, Eq)]
struct Session {
    kind: String,
    value: String,
}

fn herdr(args: &[&str]) -> io::Result<Vec<u8>> {
    let result = run_with_deadline(
        Command::new("herdr").args(args),
        Duration::from_secs(2),
        Duration::from_millis(100),
        Duration::from_millis(20),
    )?;
    if result.code != 0 {
        return Err(io::Error::other("Herdr did not respond successfully"));
    }
    Ok(result.stdout)
}

fn panes() -> io::Result<Vec<Pane>> {
    if std::env::var("HERDR_ENV").as_deref() != Ok("1") {
        return Ok(vec![]);
    }
    Ok(
        serde_json::from_slice::<HerdrReply>(&herdr(&["agent", "list"])?)?
            .result
            .agents,
    )
}

#[derive(Serialize)]
struct Snapshot {
    rows: Vec<Row>,
    warnings: Vec<String>,
}

fn snapshot() -> io::Result<Snapshot> {
    let mut warnings = Vec::new();
    let mut rows = Vec::new();
    for job in jobs::list()?.into_iter().filter(|j| !j.seen) {
        rows.push(Row {
            group: match job.state {
                State::Exited { code: 0 } => Group::Review,
                State::Running => Group::Working,
                State::Interrupted => Group::Unknown,
                _ => Group::NeedsYou,
            },
            source: "job",
            id: job.id.clone(),
            name: job.name.clone(),
            directory: job.cwd.display().to_string(),
            detail: job.detail(),
            job: Some(job),
            terminal: None,
        });
    }
    let panes = panes().unwrap_or_else(|_| {
        warnings.push("Herdr unavailable; showing other sources".into());
        vec![]
    });
    let hooks = AgentEnv::from_os()
        .state_dir()
        .and_then(|dir| {
            if !dir.exists() {
                return Ok(vec![]);
            }
            agents::local_agents(&dir, &agents::tmux_panes(), agents::now_secs())
        })
        .unwrap_or_else(|_| {
            warnings.push("Fleet hook records unavailable".into());
            vec![]
        });
    for p in panes {
        let group = match p.agent_status.as_str() {
            "working" => Group::Working,
            "blocked" => Group::NeedsYou,
            "done" => Group::Review,
            "idle" => Group::Idle,
            _ => Group::Unknown,
        };
        rows.push(Row {
            group,
            source: "herdr",
            id: p.pane_id,
            name: p.agent,
            directory: p.foreground_cwd.or(p.cwd).unwrap_or_default(),
            detail: p.agent_status,
            job: None,
            terminal: Some((p.terminal_id, p.agent_session)),
        });
    }
    let now = agents::now_secs();
    for hook in hooks {
        let age = now.saturating_sub(hook.updated_at);
        let group = match hook.state {
            AgentState::Gone => continue,
            AgentState::NeedsInput => Group::NeedsYou,
            AgentState::Running if age > 3600 => Group::Unknown,
            AgentState::Running => Group::Working,
            AgentState::Done => Group::Review,
            AgentState::Idle => Group::Idle,
        };
        let detail = format!(
            "{} · {} ago",
            hook.state.label(),
            agents::age_label(now, hook.updated_at)
        );
        if let Some(row) = rows.iter_mut().find(|row| {
            row.name == hook.agent
                && matches!(&row.terminal, Some((_,Some(s))) if
                !s.value.is_empty() && ((s.kind=="id" && hook.session_id.as_ref()==Some(&s.value))
                    || (s.kind=="path" && hook.transcript.as_ref()==Some(&s.value))))
        }) {
            // The Rex bridge may report only that an agent is present.
            // Keep its focus target while showing the explicit hook signal.
            if row.group == Group::Unknown {
                row.group = group;
                row.detail = format!("hook {detail}");
            }
            continue;
        }
        rows.push(Row {
            group,
            source: "hook",
            id: hook.key,
            name: hook.agent,
            directory: hook.cwd.unwrap_or_default(),
            detail,
            job: None,
            terminal: None,
        });
    }
    rows.sort_by_key(|row| row.group);
    Ok(Snapshot { rows, warnings })
}

fn line(row: &Row) -> String {
    let dir = Path::new(&row.directory)
        .file_name()
        .and_then(|d| d.to_str())
        .unwrap_or("—");
    printable(&format!(
        "{dir:<16.16} {:<19.19} {:<27} {} {}",
        row.name, row.detail, row.source, row.id
    ))
}

pub(super) fn run(watch: bool, json: bool) -> io::Result<()> {
    if watch {
        return watch_inbox();
    }
    let data = snapshot()?;
    if json {
        return output(&data);
    }
    let mut out = io::stdout().lock();
    for warning in data.warnings {
        writeln!(out, "{warning}")?;
    }
    if data.rows.is_empty() {
        writeln!(out, "No local work reported.")?;
    }
    let mut group = None;
    for row in data.rows {
        if group != Some(row.group) {
            writeln!(out, "\n{}", row.group.title())?;
            group = Some(row.group);
        }
        writeln!(out, "  {}", line(&row))?;
    }
    Ok(())
}

struct Screen;
impl Drop for Screen {
    fn drop(&mut self) {
        let _ = execute!(io::stdout(), ResetColor, cursor::Show, LeaveAlternateScreen);
        let _ = terminal::disable_raw_mode();
    }
}

fn draw(data: &Snapshot, selected: usize, log: Option<&str>, message: &str) -> io::Result<()> {
    let (width, height) = terminal::size()?;
    let mut buf = Vec::new();
    let mut line_at = |y: u16, color: Color, text: &str| -> io::Result<()> {
        if y >= height {
            return Ok(());
        }
        execute!(
            buf,
            cursor::MoveTo(0, y),
            SetForegroundColor(color),
            Clear(ClearType::CurrentLine)
        )?;
        write!(
            buf,
            "{}",
            printable(text)
                .chars()
                .take(width.saturating_sub(1) as usize)
                .collect::<String>()
        )
    };
    line_at(
        0,
        Color::Cyan,
        &format!("  FLEET   /   LOCAL INBOX     {} items", data.rows.len()),
    )?;
    let space = height.saturating_sub(4) as usize;
    let mut lines = Vec::new();
    let mut scroll = 0;
    if let Some(id) = log {
        let text = jobs::logs(id)?;
        lines.push((Color::Green, format!("  Job {id}  ·  recent output")));
        let mut tail: Vec<_> = text.lines().rev().take(space.saturating_sub(1)).collect();
        tail.reverse();
        lines.extend(tail.into_iter().map(|s| (Color::Reset, s.to_owned())));
    } else {
        let mut group = None;
        let mut cursor = 0;
        for (i, row) in data.rows.iter().enumerate() {
            if group != Some(row.group) {
                group = Some(row.group);
                lines.push((row.group.color(), format!("  {}", row.group.title())));
            }
            if selected == i {
                cursor = lines.len();
            }
            let (prefix, color) = if selected == i {
                ("› ", Color::Cyan)
            } else {
                ("  ", Color::Reset)
            };
            lines.push((color, format!("{prefix}{}", line(row))));
        }
        if lines.is_empty() {
            lines.push((Color::Reset, "  No local work reported.".into()));
        }
        scroll = (cursor + 1).saturating_sub(space);
    }
    for i in 0..space {
        let (color, text) = lines
            .get(i + scroll)
            .map(|(c, s)| (*c, s.as_str()))
            .unwrap_or((Color::Reset, ""));
        line_at(1 + i as u16, color, text)?;
    }
    if height >= 4 {
        line_at(
            height - 3,
            Color::Reset,
            data.rows.get(selected).map_or("", |r| &r.directory),
        )?;
        line_at(
            height - 2,
            Color::Yellow,
            if message.is_empty() {
                data.warnings.first().map_or("", String::as_str)
            } else {
                message
            },
        )?;
        line_at(
            height - 1,
            Color::Cyan,
            if log.is_some() {
                "  Esc back   q quit"
            } else {
                "  ↑↓ move   Enter logs / focus   a mark read   q quit"
            },
        )?;
    }
    let mut out = io::stdout().lock();
    out.write_all(&buf)?;
    out.flush()
}

fn watch_inbox() -> io::Result<()> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(io::Error::other("--watch needs a terminal"));
    }
    terminal::enable_raw_mode()?;
    let _screen = Screen;
    execute!(
        io::stdout(),
        EnterAlternateScreen,
        cursor::Hide,
        Clear(ClearType::All)
    )?;
    let mut index: usize = 0;
    let mut log = None;
    let mut data = snapshot()?;
    let mut refresh = Instant::now();
    let mut message = String::new();
    loop {
        if refresh.elapsed() >= Duration::from_secs(1) {
            let previous = data.rows.get(index);
            let fresh = snapshot()?;
            index = previous
                .and_then(|selected| {
                    fresh
                        .rows
                        .iter()
                        .position(|r| r.source == selected.source && r.id == selected.id)
                })
                .unwrap_or(index)
                .min(fresh.rows.len().saturating_sub(1));
            data = fresh;
            refresh = Instant::now();
        }
        draw(&data, index, log.as_deref(), &message)?;
        if !event::poll(Duration::from_secs(1))? {
            continue;
        }
        let Event::Key(key) = event::read()? else {
            continue;
        };
        if key.kind == KeyEventKind::Release {
            continue;
        }
        message.clear();
        let row = data.rows.get(index);
        match key.code {
            KeyCode::Char('q') => break,
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => break,
            KeyCode::Esc if log.is_some() => log = None,
            KeyCode::Esc => break,
            _ if log.is_some() => (),
            KeyCode::Up | KeyCode::Char('k') => index = index.saturating_sub(1),
            KeyCode::Down | KeyCode::Char('j') => {
                index = (index + 1).min(data.rows.len().saturating_sub(1))
            }
            KeyCode::Char('a') => {
                if let Some(job) = row.and_then(|r| r.job.as_ref()) {
                    if job.acknowledge()? {
                        data.rows.remove(index);
                        index = index.min(data.rows.len().saturating_sub(1));
                    }
                }
            }
            KeyCode::Enter => {
                if let Some(row) = row {
                    if row.job.is_some() {
                        log = Some(row.id.clone());
                    } else if let Some((terminal, session)) = &row.terminal {
                        if panes().is_ok_and(|ps| {
                            ps.iter().any(|p| {
                                p.pane_id == row.id
                                    && &p.terminal_id == terminal
                                    && &p.agent_session == session
                                    && p.agent == row.name
                            })
                        }) && herdr(&["agent", "focus", &row.id]).is_ok()
                        {
                            break;
                        }
                        message = "Agent no longer available".into();
                    } else {
                        message = "Hook only · no Herdr pane".into();
                    }
                }
            }
            _ => (),
        }
    }
    Ok(())
}
