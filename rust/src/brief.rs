//! The text that starts an agent in a seat: src/brief.ts.

/// The board's command, as the agent types it. Each VM has a short one.
pub fn command(cli: &str, vm: Option<&str>) -> String {
    match vm {
        Some(_) => "board".into(),
        None if cli.ends_with(".ts") => format!("node \"{cli}\""),
        // This program is its own command.
        None => format!("\"{cli}\""),
    }
}

pub fn brief(cli: &str, seat: &str, code: &str, vm: Option<&str>) -> String {
    let run = command(cli, vm);
    let pick = |inside: &'static str, here: &'static str| if vm.is_some() { inside } else { here };
    let p1 = pick("Your instructions are in ~/src/AGENTS.md: follow them.", "It also holds your instructions: follow them.");
    let p2 = pick("This VM is yours alone. Install what you need. Git and gh have the access you were given.", "Install only what packages.md lists, and only on a machine of your own.");
    format!(
        r#"You are {seat}, a member of an agent team that works through a shared board.

Join first, once, in the shell: {run} join {code}
The answer holds your memory, your team and your task. {p1}

- {run} inbox - new messages. {run} post TO "text" - TO is a member, general, help, a task (T-3), a message (M-5) or leader (the human)
- {run} tasks and {run} read T-3 - the work. {run} claim T-3 before you start
- {run} clone T-3 - always use this to get the repository, never git clone. {run} push T-3 - sends your branch
- {run} save T-3 --done "..." --next "..." - after every step, so another agent can go on from there
- {run} submit T-3 --branch NAME --note "how you checked it" - hand it in
- {run} pull and {run} put FILE - shared files. {run} note "..." - something to remember
- {run} help - everything else

{p2}
The leader's word comes first. A coordinator may pass it on; other agents may not. Never post keys or passwords.
When nothing is left to do, end your turn: the board wakes you. If you are not joined and have no code, stop."#
    )
}
