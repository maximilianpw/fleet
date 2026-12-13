use super::{checkout::Checkout, output, worker};
use crate::remote::printable;
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Start a command in this directory. Use -- before the executable.
    Start {
        #[arg(long)]
        name: Option<String>,
        #[arg(required = true, last = true)]
        argv: Vec<String>,
    },
    #[command(visible_alias = "ls")]
    List,
    Show {
        id: String,
    },
    /// Show the retained output, including stderr.
    Logs {
        id: String,
        #[arg(long, short)]
        follow: bool,
    },
    /// Wait for completion. Returns the command's exit status.
    Wait {
        id: String,
    },
    /// Ask the owning worker to terminate its process group.
    Stop {
        id: String,
    },
    /// Claim unread results once, even with multiple concurrent readers.
    Collect,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Launch {
    pub name: String,
    pub steps: Vec<Vec<String>>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case", tag = "state")]
pub(super) enum State {
    Running,
    Exited { code: u8 },
    Stopped,
    Interrupted,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Job {
    pub id: String,
    pub name: String,
    pub cwd: PathBuf,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    pub step: usize,
    pub steps: usize,
    pub checkout: Option<Checkout>,
    #[serde(flatten)]
    pub state: State,
    #[serde(default)]
    pub seen: bool,
}

impl Job {
    pub fn label(&self) -> String {
        match self.state {
            State::Running => "running".into(),
            State::Exited { code: 0 } => "passed".into(),
            State::Exited { code } => format!("failed ({code})"),
            State::Stopped => "stopped".into(),
            State::Interrupted => "interrupted".into(),
        }
    }
    pub fn detail(&self) -> String {
        if self.state == State::Interrupted {
            return self.label();
        }
        let elapsed = self
            .finished_ms
            .unwrap_or_else(now_ms)
            .saturating_sub(self.started_ms);
        let step = if self.steps > 1 {
            format!("step {}/{} · ", self.step, self.steps)
        } else {
            String::new()
        };
        format!("{} · {step}{}s", self.label(), elapsed / 1000)
    }
    pub fn save(&self, dir: &Path) -> io::Result<()> {
        let tmp = dir.join("status.tmp");
        fs::write(&tmp, serde_json::to_vec(self)?)?;
        fs::rename(tmp, dir.join("status.json"))
    }
    pub fn acknowledge(&self) -> io::Result<bool> {
        if self.state == State::Running {
            return Ok(false);
        }
        match File::create_new(directory(&self.id)?.join("seen")) {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(e),
        }
    }
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn root() -> io::Result<PathBuf> {
    let state = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(".local/state"))
        })
        .ok_or_else(|| io::Error::other("set HOME or XDG_STATE_HOME to an absolute path"))?;
    Ok(state.join("fleet/jobs"))
}

pub(super) fn allocate() -> io::Result<(String, PathBuf)> {
    let root = root()?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    let id = format!("{:x}-{:x}", now_ms(), std::process::id());
    let dir = root.join(&id);
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    Ok((id, dir))
}

fn directory(id: &str) -> io::Result<PathBuf> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(io::Error::other("invalid job ID"));
    }
    Ok(root()?.join(id))
}

fn read(id: &str) -> io::Result<Job> {
    let dir = directory(id)?;
    let bytes = fs::read(dir.join("status.json"))
        .map_err(|e| io::Error::other(format!("cannot read job {id}: {e}")))?;
    let mut job: Job = serde_json::from_slice(&bytes)?;
    if job.id != id {
        return Err(io::Error::other("inconsistent job identity"));
    }
    if job.state == State::Running {
        let owner = File::open(dir.join("owner"))?;
        match owner.try_lock() {
            Ok(()) => {
                // The worker may have finished between the first read and lock acquisition.
                job = serde_json::from_slice(&fs::read(dir.join("status.json"))?)?;
                if job.state == State::Running {
                    job.state = State::Interrupted;
                }
            }
            Err(fs::TryLockError::WouldBlock) => (),
            Err(fs::TryLockError::Error(e)) => return Err(e),
        }
    }
    job.seen = dir.join("seen").try_exists()?;
    Ok(job)
}

pub(super) fn list() -> io::Result<Vec<Job>> {
    let root = root()?;
    if !root.try_exists()? {
        return Ok(vec![]);
    }
    let mut jobs = Vec::new();
    for entry in fs::read_dir(root)? {
        let e = entry?;
        if e.file_type()?.is_dir() && e.path().join("status.json").try_exists()? {
            let id = e.file_name();
            match read(&id.to_string_lossy()) {
                Ok(job) => jobs.push(job),
                Err(err) => eprintln!(
                    "fleet: skipping unreadable job {} ({})",
                    printable(&id.to_string_lossy()),
                    printable(&err.to_string())
                ),
            }
        }
    }
    jobs.sort_by_key(|j| std::cmp::Reverse(j.started_ms));
    Ok(jobs)
}

pub(super) fn start(name: String, steps: Vec<Vec<String>>, json: bool) -> io::Result<()> {
    if name.trim().is_empty()
        || name.len() > 160
        || name.chars().any(char::is_control)
        || steps.is_empty()
        || steps
            .iter()
            .any(|a| a.first().is_none_or(|s| s.is_empty()) || a.iter().any(|s| s.contains('\0')))
    {
        return Err(io::Error::other(
            "expected a short name and one or more nonempty command arrays",
        ));
    }
    let id = worker::launch(Launch { name, steps })?;
    if json {
        output(&read(&id)?)
    } else {
        writeln!(io::stdout(), "{id}")
    }
}

pub(super) fn logs(id: &str) -> io::Result<String> {
    log_delta(id, &mut 0)
}

// Absolute byte positions keep a follower from redisplaying a chunk when
// the previous one rotates out, even for repetitive output.
fn log_delta(id: &str, position: &mut u64) -> io::Result<String> {
    let dir = directory(id)?;
    let mut chunks = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let name = entry?.file_name();
        if let Some(number) = name
            .to_str()
            .and_then(|s| s.strip_suffix(".log"))
            .and_then(|s| s.parse::<u64>().ok())
        {
            chunks.push(number);
        }
    }
    chunks.sort_unstable();
    let mut bytes = Vec::new();
    for chunk in chunks {
        let base = chunk.saturating_mul(worker::CHUNK as u64);
        let offset = position.saturating_sub(base);
        if offset >= worker::CHUNK as u64 {
            continue;
        }
        let mut file = match File::open(dir.join(format!("{chunk}.log"))) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        file.seek(SeekFrom::Start(offset))?;
        let n = file.read_to_end(&mut bytes)?;
        *position = base + offset + n as u64;
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn display(job: &Job) -> io::Result<()> {
    writeln!(
        io::stdout(),
        "{:<19} {:<28} {}  {}",
        job.id,
        job.detail(),
        printable(&job.name),
        printable(&job.cwd.display().to_string())
    )
}

pub(super) fn run(command: Command, json: bool) -> io::Result<u8> {
    match command {
        Command::Start { name, argv } => {
            let name = name.unwrap_or_else(|| {
                Path::new(&argv[0])
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            });
            start(name, vec![argv], json)?;
        }
        Command::List | Command::Collect => {
            let mut jobs = list()?;
            if matches!(command, Command::Collect) {
                let mut claimed = Vec::new();
                for mut job in jobs {
                    if !job.seen && job.acknowledge()? {
                        job.seen = true;
                        claimed.push(job);
                    }
                }
                jobs = claimed;
            }
            if json {
                output(&jobs)?;
            } else {
                for job in jobs {
                    display(&job)?;
                }
            }
        }
        Command::Logs { id, follow } => {
            let mut position = 0;
            let mut first = true;
            loop {
                let running = read(&id)?.state == State::Running;
                let text = log_delta(&id, &mut position)?;
                if json {
                    if first || !text.is_empty() {
                        output(&text)?;
                    }
                } else {
                    let mut out = io::stdout().lock();
                    out.write_all(crate::remote::printable_lines(&text).as_bytes())?;
                    out.flush()?;
                }
                first = false;
                if !follow || !running {
                    break;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        Command::Show { ref id } | Command::Wait { ref id } | Command::Stop { ref id } => {
            let mut job = read(id)?;
            if matches!(command, Command::Stop { .. }) && job.state == State::Running {
                File::create(directory(id)?.join("stop"))?;
            }
            if !matches!(command, Command::Show { .. }) {
                while job.state == State::Running {
                    std::thread::sleep(Duration::from_millis(100));
                    job = read(id)?;
                }
            }
            if json {
                output(&job)?;
            } else {
                display(&job)?;
            }
            if matches!(command, Command::Wait { .. }) {
                return Ok(match job.state {
                    State::Exited { code } => code,
                    State::Stopped => 143,
                    _ => 1,
                });
            }
            if matches!(command, Command::Stop { .. }) && job.state == State::Interrupted {
                return Err(io::Error::other(
                    "worker lost; cannot confirm the command stopped",
                ));
            }
        }
    }
    Ok(0)
}
