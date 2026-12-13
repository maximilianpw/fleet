//! One detached worker per job. Only the worker signals the child it owns.
//! Clients request cancellation through a file and never act on stored PIDs.
use super::{
    checkout::Checkout,
    jobs::{allocate, now_ms, Job, Launch, State},
};
use crate::process::{exit_status_code, send_group_signal};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::{net::UnixStream, process::CommandExt};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub(super) fn launch(plan: Launch) -> io::Result<String> {
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg("job-worker")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // SAFETY: setsid is async-signal-safe and only affects the new child.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut worker = cmd.spawn()?;
    serde_json::to_writer(worker.stdin.take().unwrap(), &plan)?;
    let mut id = String::new();
    BufReader::new(worker.stdout.take().unwrap()).read_line(&mut id)?;
    if id.is_empty() {
        worker.wait()?;
        return Err(io::Error::other(
            "job worker could not start; check your state directory",
        ));
    }
    Ok(id.trim_end().to_owned())
}

pub(super) fn run() -> io::Result<()> {
    let plan: Launch = serde_json::from_reader(io::stdin().lock())?;
    let (id, dir) = allocate()?;
    let owner = File::create_new(dir.join("owner"))?;
    owner.lock()?;
    let mut job = Job {
        id,
        name: plan.name,
        cwd: std::env::current_dir()?,
        started_ms: now_ms(),
        finished_ms: None,
        step: 1,
        steps: plan.steps.len(),
        state: State::Running,
        checkout: None,
        seen: false,
    };
    let mut log = Log::open(&dir)?;
    job.save(&dir)?;
    // The launcher reads one line. Each child has its own output stream.
    writeln!(io::stdout(), "{}", job.id)?;
    io::stdout().flush()?;
    job.checkout = Checkout::current();
    for (i, argv) in plan.steps.iter().enumerate() {
        job.step = i + 1;
        job.save(&dir)?;
        if dir.join("stop").try_exists()? {
            job.state = State::Stopped;
            break;
        }
        if job.steps > 1 {
            log.append(format!("\n── Step {} of {} ──\n", job.step, job.steps).as_bytes())?;
        }
        let result = execute(argv, &mut log);
        match result {
            Ok(State::Exited { code: 0 }) if job.step < job.steps => continue,
            Ok(state) => job.state = state,
            Err(e) => {
                log.append(format!("fleet: step {} failed: {e}\n", job.step).as_bytes())?;
                job.state = State::Exited {
                    code: if e.kind() == io::ErrorKind::NotFound {
                        127
                    } else {
                        1
                    },
                };
            }
        }
        break;
    }
    job.finished_ms = Some(now_ms());
    job.save(&dir)
}

// Keep the current and previous half MiB. Concurrent readers never need
// to lock the worker or buffer an unbounded stream.
pub(super) const CHUNK: usize = 512 * 1024;
struct Log<'a> {
    dir: &'a Path,
    file: File,
    used: usize,
    chunk: u64,
}
impl<'a> Log<'a> {
    fn open(dir: &'a Path) -> io::Result<Self> {
        Ok(Self {
            dir,
            file: File::create_new(dir.join("0.log"))?,
            chunk: 0,
            used: 0,
        })
    }
    fn append(&mut self, mut bytes: &[u8]) -> io::Result<()> {
        while !bytes.is_empty() {
            if self.used == CHUNK {
                self.chunk += 1;
                self.file = File::create_new(self.dir.join(format!("{}.log", self.chunk)))?;
                self.used = 0;
                if self.chunk >= 2 {
                    fs::remove_file(self.dir.join(format!("{}.log", self.chunk - 2)))?;
                }
            }
            let n = bytes.len().min(CHUNK - self.used);
            self.file.write_all(&bytes[..n])?;
            self.used += n;
            bytes = &bytes[n..];
        }
        Ok(())
    }
}

fn execute(argv: &[String], log: &mut Log<'_>) -> io::Result<State> {
    let (mut reader, writer) = UnixStream::pair()?;
    reader.set_nonblocking(true)?;
    let Some((exe, args)) = argv.split_first() else {
        return Err(io::Error::other("empty step"));
    };
    let mut child = Command::new(exe)
        .args(args)
        .env("FLEET_UNATTENDED", "1")
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(OwnedFd::from(writer.try_clone()?))
        .stderr(OwnedFd::from(writer))
        .spawn()?;
    let mut stopping = None;
    let mut finished = None;
    let mut buf = [0; 32768];
    let result = (|| loop {
        let n = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => 0,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if n > 0 {
            log.append(&buf[..n])?;
        }
        if let Some((state, deadline)) = finished {
            if n == 0 || Instant::now() >= deadline {
                return Ok(state);
            }
        } else if let Some(deadline) = stopping {
            // Keep the leader unreaped through escalation so its process
            // group ID cannot be reused, even if a grandchild ignores TERM.
            if Instant::now() >= deadline {
                send_group_signal(child.id(), libc::SIGKILL);
                child.wait()?;
                finished = Some((State::Stopped, Instant::now() + Duration::from_secs(1)));
                continue;
            }
        } else if let Some(status) = child.try_wait()? {
            finished = Some((
                State::Exited {
                    code: exit_status_code(status) as u8,
                },
                Instant::now() + Duration::from_secs(1),
            ));
            continue;
        } else if log.dir.join("stop").try_exists()? {
            send_group_signal(child.id(), libc::SIGTERM);
            stopping = Some(Instant::now() + Duration::from_secs(1));
        }
        if n == 0 {
            std::thread::sleep(Duration::from_millis(30));
        }
    })();
    if result.is_err() && finished.is_none() {
        send_group_signal(child.id(), libc::SIGKILL);
        let _ = child.wait();
    }
    result
}
