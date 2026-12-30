//! Commands that the user runs in a pane, which no agent status reports: a build, a server, an editor.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, PoisonError};

use crate::core_client::{CoreClient, CoreTerminal, is_shell_program, parse_terminal};
use crate::domain::agents::detect_agent_kind;
use crate::domain::session::CommandHold;

/// Sleeping keeps only the last lines of one pane, so the output of an ended command stays for this long.
const KEEP_OUTPUT_MS: i64 = 3_600_000;
/// Not that of a command that ran for less: prompts and startup files run such commands, and an agent can look like
/// one until its first status report.
const SHORT_COMMAND_MS: i64 = 5_000;

/// Whether a command is in front in the terminal: neither an agent nor a shell that waits for input. The process ids do
/// not tell, because agents and shells also run below a wrapper. Core does not report jobs in the background.
pub fn runs_command(term: &CoreTerminal) -> bool {
    if term.term_state == "finished"
        || term.reported
        || term.has_live_agent_status
        || term.program_is_agent == Some(true)
    {
        return false;
    }
    let program = term.fg_argv.first().unwrap_or(&term.program).as_str();
    if program.trim().is_empty() || is_agent(program) || is_agent(&term.program) {
        return false;
    }
    let args = term.fg_argv.get(1..).unwrap_or_default();
    // The flag can be that of the shell which the program in front was started from.
    let is_flagged_shell = term.fg_argv.is_empty() && term.program_is_shell == Some(true);
    if is_shell_program(program) || is_flagged_shell {
        return match shell_job(program, args) {
            ShellJob::Prompt => false,
            ShellJob::Command => true,
            ShellJob::Script(script) => !is_agent(script),
        };
    }
    // Some agents are scripts of node, bun or python.
    !args
        .iter()
        .find(|a| !a.starts_with('-'))
        .is_some_and(|script| is_interpreter(program) && is_agent(script))
}

/// Asks Core again, because the snapshot can be a moment old. A terminal that Core does not know runs nothing, but one
/// that it could not be asked about may run something.
pub async fn any_runs_command_now(core_client: &CoreClient, terminals: &[String]) -> bool {
    for addr in terminals {
        let detail = match core_client.get_terminal(addr).await {
            Ok(detail) => detail,
            Err(error) if error.contains("no terminal") => continue,
            Err(error) => {
                tracing::debug!(%error, terminal = %addr, "a terminal stays open: Core did not tell what runs in it");
                return true;
            }
        };
        let record = ["terminal", "record"]
            .iter()
            .find_map(|k| detail.get(*k).filter(|v| v.is_object()))
            .unwrap_or(&detail);
        if parse_terminal(record).is_some_and(|t| runs_command(&t)) {
            return true;
        }
    }
    false
}

fn is_agent(raw: &str) -> bool {
    let kind = detect_agent_kind(raw);
    !kind.is_empty() && kind != "shell"
}

fn program_name(raw: &str) -> String {
    let leaf = raw.trim().rsplit(['/', '\\']).next().unwrap_or("");
    let name = leaf.trim_start_matches('-').to_ascii_lowercase();
    name.strip_suffix(".exe")
        .map(str::to_string)
        .unwrap_or(name)
}

fn is_interpreter(program: &str) -> bool {
    let name = program_name(program);
    matches!(name.as_str(), "node" | "bun" | "deno") || name.starts_with("python")
}

#[derive(Debug, PartialEq)]
enum ShellJob<'a> {
    Prompt,
    Command,
    Script(&'a str),
}

fn shell_job<'a>(shell: &str, args: &'a [String]) -> ShellJob<'a> {
    match program_name(shell).as_str() {
        // Closing a tmux client only detaches it.
        "tmux" | "login" => ShellJob::Prompt,
        "cmd" => {
            let switch = args.iter().find_map(|a| {
                let a = a.to_ascii_lowercase();
                ["/c", "/r", "/k"].into_iter().find(|s| a.starts_with(s))
            });
            match switch {
                Some("/c" | "/r") => ShellJob::Command,
                _ => ShellJob::Prompt,
            }
        }
        "pwsh" | "powershell" => powershell_job(args),
        name => unix_shell_job(name, args),
    }
}

fn powershell_job(args: &[String]) -> ShellJob<'_> {
    let mut args = args.iter();
    let mut job = ShellJob::Prompt;
    while let Some(arg) = args.next() {
        match arg.to_ascii_lowercase().as_str() {
            "-noexit" | "-noe" => return ShellJob::Prompt,
            "-command" | "-c" | "-encodedcommand" | "-enc" | "-ec" | "-e" => {
                job = ShellJob::Command
            }
            "-file" | "-f" => {
                return args
                    .next()
                    .map_or(ShellJob::Command, |s| ShellJob::Script(s));
            }
            "-executionpolicy" | "-ex" | "-ep" | "-workingdirectory" | "-wd" | "-windowstyle"
            | "-w" | "-version" | "-v" | "-configurationname" | "-config" | "-settingsfile"
            | "-settings" | "-inputformat" | "-outputformat" | "-psconsolefile"
            | "-custompipename" => {
                args.next();
            }
            flag if flag.starts_with('-') => {}
            _ if job == ShellJob::Prompt => return ShellJob::Script(arg),
            _ => {}
        }
    }
    job
}

fn unix_shell_job<'a>(shell: &str, args: &'a [String]) -> ShellJob<'a> {
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" || arg == "-" {
            return args
                .next()
                .map_or(ShellJob::Prompt, |s| ShellJob::Script(s));
        }
        if let Some(long) = arg.strip_prefix("--") {
            match long {
                "command" | "commands" => return ShellJob::Command,
                _ if long.starts_with("command=") || long.starts_with("commands=") => {
                    return ShellJob::Command;
                }
                "rcfile" | "init-file" | "init-command" | "config" | "env-config"
                | "plugin-config" | "execute" | "features" | "profile" | "debug" => {
                    args.next();
                }
                _ => {}
            }
        } else if let Some(short) = arg.strip_prefix(['-', '+']) {
            if short.contains('c') {
                return ShellJob::Command;
            }
            if short.contains('s') {
                return ShellJob::Prompt;
            }
            // These take a value: `-o vi`, `-O extglob`, and `fish -C 'set x 1'`, `nu -e 'cd src'`.
            let takes_value = match shell {
                "fish" => short.ends_with(['C', 'd', 'D', 'f', 'o', 'p']),
                "nu" => short.ends_with('e'),
                _ => short.ends_with(['o', 'O']),
            };
            if takes_value {
                args.next();
            }
        } else {
            return ShellJob::Script(arg);
        }
    }
    ShellJob::Prompt
}

/// The last command of each tab.
#[derive(Default)]
pub struct CommandWatch {
    tabs: Mutex<HashMap<String, Command>>,
}

#[derive(Clone, Copy)]
enum Command {
    Running {
        since: i64,
        /// Until when the output of an earlier one stays.
        output_until: i64,
    },
    Ended {
        at: i64,
        output_until: i64,
    },
}

impl CommandWatch {
    fn tabs(&self) -> std::sync::MutexGuard<'_, HashMap<String, Command>> {
        self.tabs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Notes whether a command runs in `tab` now.
    pub fn observe(&self, tab: &str, running: bool, now: i64) -> CommandHold {
        let mut tabs = self.tabs();
        let next = match (tabs.get(tab).copied(), running) {
            (None, false) => return CommandHold::default(),
            (None, true) => Command::Running {
                since: now,
                output_until: 0,
            },
            (Some(Command::Ended { output_until, .. }), true) => Command::Running {
                since: now,
                output_until,
            },
            (Some(Command::Running { since, .. }), false) if now - since >= SHORT_COMMAND_MS => {
                Command::Ended {
                    at: now,
                    output_until: now + KEEP_OUTPUT_MS,
                }
            }
            (Some(Command::Running { output_until, .. }), false) => Command::Ended {
                at: now,
                output_until,
            },
            (Some(same), _) => same,
        };
        tabs.insert(tab.to_string(), next);
        match next {
            Command::Running { .. } => CommandHold::Running,
            Command::Ended { at, output_until } => CommandHold::Ended { at, output_until },
        }
    }

    /// Whether the output of a command in `tab` has to stay now. One that was seen running is not over long.
    pub fn keeps_output(&self, tab: &str, now: i64) -> bool {
        self.tabs().get(tab).is_some_and(|command| match *command {
            Command::Running {
                since,
                output_until,
            } => now - since >= SHORT_COMMAND_MS || now < output_until,
            Command::Ended { output_until, .. } => now < output_until,
        })
    }

    /// Forgets the tabs that are closed or asleep.
    pub fn retain(&self, awake: &HashSet<&str>) {
        self.tabs().retain(|tab, _| awake.contains(tab.as_str()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn runs(argv: &[&str]) -> bool {
        let name = program_name(argv[0]);
        let record = json!({
            "address": "t1", "pid": 7, "state": "live", "status": null, "reported": false,
            "foreground": { "pid": 9, "name": name, "argv": argv }
        });
        runs_command(&parse_terminal(&record).unwrap())
    }

    #[test]
    fn idle_shells_and_agents_are_no_commands() {
        for argv in [
            &["bash"][..],
            &["-zsh"],
            &["/bin/zsh", "-l"],
            &["/bin/bash", "-i"],
            &["bash", "--rcfile", "/tmp/nix-shell.rc"],
            &["bash", "--init-file", "/opt/direnv/rc", "-i"],
            &["bash", "-O", "extglob", "-o", "vi"],
            &["sh"],
            &["dash"],
            &["ksh"],
            &["tcsh"],
            &["fish", "-C", "set x 1"],
            &["nu", "-e", "cd src"],
            &["login", "-fp", "me"],
            &["tmux", "new", "-s", "work"],
            &["pwsh", "-NoLogo"],
            &[
                r"C:\Program Files\PowerShell\7\pwsh.exe",
                "-WorkingDirectory",
                "~",
            ],
            &[
                "powershell.exe",
                "-ExecutionPolicy",
                "Bypass",
                "-NoExit",
                "-Command",
                "init",
            ],
            &["cmd.exe"],
            &["cmd.exe", "/K", "vcvars64.bat"],
            &["bash.exe", "--login", "-i"],
            &["omp"],
            &["claude", "--resume", "x"],
            &["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"],
            &["node", "--no-warnings", "/usr/bin/gemini"],
            &["python3", "/home/me/.local/bin/hermes"],
            &["/bin/sh", "/usr/local/bin/opencode"],
        ] {
            assert!(!runs(argv), "{argv:?}");
        }
        let term = |record| runs_command(&parse_terminal(&record).unwrap());
        // The shell flag tells nothing about another program in front.
        let shell = json!({ "key": "shell", "name": "bash", "shell": true });
        for (argv, is_command) in [(None, false), (Some("bash"), false), (Some("make"), true)] {
            let argv: Vec<_> = argv.into_iter().collect();
            let record = json!({ "address": "t1", "program": shell, "foreground": { "pid": 9, "argv": argv } });
            assert_eq!(term(record), is_command, "{argv:?}");
        }
        // An agent that Keep does not know, but that reports a status.
        let status = json!({ "app": "mine", "state": "idle" });
        let fg = json!({ "pid": 9, "name": "mine", "argv": ["mine"] });
        assert!(!term(
            json!({ "address": "t1", "status": status, "foreground": fg })
        ));
        assert!(!term(
            json!({ "address": "t1", "state": "finished", "foreground": fg })
        ));
        assert!(!term(
            json!({ "address": "t1", "state": "live", "foreground": null })
        ));
    }

    #[test]
    fn programs_and_scripts_are_commands() {
        for argv in [
            &["sleep", "600"][..],
            &["vim", "claude.md"],
            &["tail", "-f", "codex.log"],
            &["ssh", "box"],
            &["node", "server.js"],
            &["python3", "-m", "http.server"],
            &["python3"],
            &["bash", "build.sh"],
            &["/bin/bash", "./build.sh"],
            &["bash", "-euo", "pipefail", "build.sh"],
            &["bash", "--rcfile", "rc", "build.sh"],
            &["bash", "-lc", "make"],
            &["zsh", "-c", "make"],
            &["fish", "--command=make"],
            &["pwsh", "-File", "build.ps1"],
            &["pwsh", "build.ps1"],
            &[
                "powershell.exe",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "make",
            ],
            &["cmd.exe", "/c", "build.bat"],
        ] {
            assert!(runs(argv), "{argv:?}");
        }
    }

    #[test]
    fn the_output_of_an_ended_command_stays_for_an_hour() {
        let watch = CommandWatch::default();
        let ended = |at, output_until| CommandHold::Ended { at, output_until };
        assert_eq!(watch.observe("tb", false, 1_000), ended(0, 0));
        assert_eq!(watch.observe("tb", true, 2_000), CommandHold::Running);
        assert_eq!(watch.observe("tb", false, 60_000), ended(60_000, 3_660_000));
        // A short command, such as one of the prompt, neither ends nor extends that.
        assert_eq!(watch.observe("tb", true, 100_000), CommandHold::Running);
        assert_eq!(
            watch.observe("tb", false, 101_000),
            ended(101_000, 3_660_000)
        );
        assert!(watch.keeps_output("tb", 3_659_999));
        assert!(!watch.keeps_output("tb", 3_660_000));
        assert_eq!(watch.observe("tb-2", true, 100_000), CommandHold::Running);
        assert_eq!(watch.observe("tb-2", false, 101_000), ended(101_000, 0));
        assert!(!watch.keeps_output("tb-2", 101_000));
    }
}
