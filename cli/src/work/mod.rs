//! Local work never resolves a host or reads the host inventory.
mod checkout;
mod inbox;
mod jobs;
mod worker;

use crate::remote::printable;
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::PathBuf;

#[derive(Debug, Subcommand)]
pub enum Work {
    /// Start and inspect local, non-interactive background jobs.
    #[command(visible_alias = "jobs")]
    Job {
        #[command(subcommand)]
        command: Option<jobs::Command>,
        #[arg(long, global = true)]
        json: bool,
    },
    /// Show local jobs, Fleet hooks and the current Herdr session by urgency.
    Inbox {
        /// Interactive view. Use arrows, Enter, a to acknowledge a job, and q to quit.
        #[arg(long, conflicts_with = "json")]
        watch: bool,
        #[arg(long)]
        json: bool,
    },
    /// List or explicitly run local steps from a trusted TOML file.
    Workflow {
        #[command(subcommand)]
        command: Workflow,
        #[arg(long, global = true, default_value = "fleet-workflows.toml")]
        file: PathBuf,
        #[arg(long, global = true)]
        json: bool,
    },
    /// Print an editable local handoff with checkout and job evidence.
    Handoff {
        #[arg(long)]
        goal: Option<String>,
        #[arg(long)]
        constraint: Vec<String>,
        #[arg(long)]
        next: Option<String>,
        #[arg(long)]
        json: bool,
    },
    #[command(hide = true)]
    JobWorker,
}

#[derive(Debug, Subcommand)]
pub enum Workflow {
    /// Show workflow names and step counts without running commands.
    List,
    /// Run in the current directory. Stops at the first failing step.
    Run { name: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    workflows: BTreeMap<String, Vec<Vec<String>>>,
}

impl Work {
    pub fn run(self) -> io::Result<u8> {
        match self {
            Self::JobWorker => worker::run()?,
            Self::Job { command, json } => {
                return jobs::run(command.unwrap_or(jobs::Command::List), json)
            }
            Self::Inbox { watch, json } => inbox::run(watch, json)?,
            Self::Handoff {
                goal,
                constraint,
                next,
                json,
            } => checkout::handoff(goal, constraint, next, json)?,
            Self::Workflow {
                file,
                command,
                json,
            } => {
                let text = std::fs::read_to_string(&file).map_err(|e| {
                    io::Error::other(format!("cannot read {}: {e}", file.display()))
                })?;
                let mut file: File = toml::from_str(&text).map_err(|e| {
                    io::Error::other(format!("invalid workflow file: {}", e.message()))
                })?;
                match command {
                    Workflow::List => {
                        let counts: BTreeMap<_, _> = file
                            .workflows
                            .iter()
                            .map(|(name, steps)| (name, steps.len()))
                            .collect();
                        if json {
                            output(&counts)?;
                        } else {
                            for (name, count) in counts {
                                writeln!(io::stdout(), "{}  {count} steps", printable(name))?;
                            }
                        }
                    }
                    Workflow::Run { name } => {
                        let steps = file.workflows.remove(&name).ok_or_else(|| {
                            io::Error::other("unknown workflow; use fleet workflow list")
                        })?;
                        jobs::start(name, steps, json)?;
                    }
                }
            }
        }
        Ok(0)
    }
}

fn output(value: &impl Serialize) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, value)?;
    writeln!(out)
}
