//! Wakes the agents that have something to do: src/waker.ts.

use crate::board::{Board, COPIES, CodeCopy, SILENT, Seat, Unfinished};
use crate::brief::command;
use crate::error::{Error, Res};
use crate::re;
use crate::timer::{Timer, every};
use parking_lot::ReentrantMutex;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

/// The board, for several threads. Whoever holds it may take it again.
pub type Shared = ReentrantMutex<Board>;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum State {
    Idle,
    Busy,
}
/// What runs the agents, by the name of the member. It is called without holding the board, because it can take long.
pub trait Runner: Send + Sync {
    fn state(&self, seat: &str) -> Res<State>;
    fn send(&self, seat: &str, message: &str) -> Res<()>;
    /// Whether it is in a turn that can be cut into. Right after a start of the board, the way to its VM is not there yet.
    fn hears(&self, seat: &str) -> Res<bool> {
        Ok(self.state(seat)? == State::Busy)
    }
    /// Says this during its turn, which goes on with it.
    fn cut_in(&self, _seat: &str, _message: &str) -> Res<()> {
        Ok(())
    }
    /// Whether there is a 3D machine that the agents can use.
    fn has_3d(&self) -> bool {
        false
    }
    /// Whether its last turn broke off before the end.
    fn cut_off(&self, _seat: &str) -> bool {
        false
    }
    /// Whether `restart` does something.
    fn restarts(&self) -> bool {
        false
    }
    /// Ends its process and opens the same conversation again.
    fn restart(&self, _seat: &str) -> Res<()> {
        Ok(())
    }
    /// What it runs right now.
    fn doing(&self, _seat: &str) -> String {
        String::new()
    }
    /// Whether its program is installed and signed in. Until then there is nobody to wake.
    fn reachable(&self, _seat: &str) -> bool {
        true
    }
    /// Ends the sleep commands in its VM that run longer than a minute. What follows them goes on.
    fn end_sleep(&self, _vm: &str) -> Res<()> {
        Ok(())
    }
    /// Pushes what is in the folder of this project in its VM to the branch of a task. It fails when that cannot be done safely.
    fn push_work(&self, _work: &Unfinished) -> Res<()> {
        Err(Error::Other("nothing here can push it".into()))
    }
    /// Brings a copy of the code up to date. True: it was not there before.
    fn renew_copy(&self, _copy: &CodeCopy) -> Res<bool> {
        Ok(false)
    }
}
/// What is pushed before an agent moves. Without a clone it has nothing yet that could stay behind.
pub fn push_if_there(folder: &str, branch: &str) -> String {
    format!("[ -d ~/src/'{}' ] || exit 0; {}", folder.replace('\'', r"'\''"), push_command(folder, branch))
}
/// What `push_work` runs in the VM. With another branch checked out, only a clean folder is safe: the changes may belong to something else.
pub fn push_command(folder: &str, branch: &str) -> String {
    let quote = |words: &str| format!("'{}'", words.replace('\'', r"'\''"));
    format!(
        r#"set -e; cd ~/src/{}; b={}
if [ "$(git branch --show-current)" = "$b" ]; then git add -A; git diff --cached --quiet || git commit -qm "Unfinished work, saved by the board"; elif [ -n "$(git status --porcelain)" ]; then echo "other work is open there" >&2; exit 3; fi
if git rev-parse -q --verify "refs/heads/$b" >/dev/null; then git push -q origin "refs/heads/$b:refs/heads/$b"; fi"#,
        quote(folder),
        quote(branch)
    )
}
/// What `renew_copy` runs in the VM. It says "new" when it made the copy. The .new folder is a clone that was broken off.
pub fn copy_command(copy: &CodeCopy) -> String {
    let quote = |words: &str| format!("'{}'", words.replace('\'', r"'\''"));
    format!(
        r#"set -e; export GIT_TERMINAL_PROMPT=0; mkdir -p ~/src/{COPIES}; cd ~/src/{COPIES}; d={}; r={}; b={}
if [ "$(git -C "./$d" config remote.origin.url 2>/dev/null)" = "$r" ]; then
  cd "./$d"; rm -f .git/index.lock; git fetch -q --no-tags origin "${{b:-HEAD}}"; git reset -q --hard FETCH_HEAD; git clean -fdq
else
  rm -rf "./$d.new"; git clone -q --filter=blob:none --single-branch --no-tags ${{b:+--branch "$b"}} -- "$r" "./$d.new"
  git -C "./$d.new" remote set-url --push origin read-only; rm -rf "./$d"; mv "./$d.new" "./$d"; echo new
fi"#,
        quote(&copy.folder),
        quote(&copy.repo),
        quote(&copy.branch)
    )
}
/// Brings the code that the coordinators look things up in up to date. One that fails is tried again the next time.
pub fn renew_copies(shared: &Shared, runner: &dyn Runner) -> Res<()> {
    let copies = {
        let board = shared.lock();
        if board.paused()? { vec![] } else { board.copies()? }
    };
    for copy in copies.iter().filter(|copy| runner.reachable(&copy.seat)) {
        match runner.renew_copy(copy) {
            Ok(true) => shared.lock().copy_made(copy)?,
            Ok(false) => {}
            Err(error) => eprintln!("The copy of {} for {} is not renewed: {error}", copy.project, copy.seat),
        }
    }
    Ok(())
}
/// Apart from the wake-ups, because a big repository can take minutes.
pub fn start_copies(board: Arc<Shared>, runner: Arc<dyn Runner>) -> Timer {
    every(Duration::from_secs(20), Duration::from_secs(180), move || {
        if let Err(error) = renew_copies(&board, &*runner) {
            eprintln!("The copies of the code are not renewed: {error}");
        }
    })
}

const SECOND: i64 = 1000;
const MINUTE: i64 = 60 * SECOND;
/// An agent that spoke to the board this recently is awake.
const AWAKE: i64 = 20 * SECOND;
const RECHECK: i64 = MINUTE;
/// Wake-ups with no contact afterwards before the seat counts as stuck.
const MAX_SILENT: i64 = 2;
/// Wake-ups to continue a task without any saved progress.
const MAX_WORK: i64 = 4;
const BUSY_TOO_LONG: i64 = 45 * MINUTE;
/// This passes by itself. The others need a new agent.
const LONG_BUSY: &str = "it is busy but nothing came from it for 45 minutes";
const RECLAIM: &str = "Look with: check NAME. Then restart NAME, or give its seat to a new agent: seat NAME. The leader can also press Restart or Start over on its page.";

#[derive(Clone, Debug)]
pub struct WakerOptions {
    pub browse_minutes: f64,
    pub cli: String,
}
struct Why {
    words: String,
    for_work: bool,
}

/// Why this seat should be awake now, or None to leave it asleep.
fn reason(board: &Board, runner: &dyn Runner, seat: &Seat, options: &WakerOptions) -> Res<Option<Why>> {
    let run = command(&options.cli, seat.vm.as_deref());
    let why = |for_work: bool, words: String| Ok(Some(Why { words, for_work }));
    let waiting = board.waiting(&seat.name)?;
    let review = board.to_review(&seat.name)?;
    if waiting > 0 {
        // The newest hand-in is in the inbox, and the review that waits the longest is not.
        let then = review.first().map_or(String::new(), |first| format!(" Then review {first}, which waits the longest."));
        return why(false, format!("You have {waiting} new board item{}. Run: {run} inbox - and act on it.{then}", if waiting == 1 { "" } else { "s" }));
    }
    if runner.cut_off(&seat.name) {
        return why(false, format!("You stopped in the middle of your work. Run: {run} me - then go on from there."));
    }
    // Others wait for a review, so it goes before the own work.
    if let Some(first) = review.first() {
        return why(true, format!("{} {} for your review{}. Run: {run} read {first}", review.join(", "), if review.len() > 1 { "wait" } else { "waits" }, if review.len() > 1 { ", the oldest first" } else { "" }));
    }
    let task = board.current(&seat.name)?;
    if let Some(task) = &task
        && task.status == "claimed"
        && task.blocked_by.is_none()
        && board.waits_for(task)?.is_empty()
    {
        return why(true, format!("You still hold T-{}. Run: {run} me - then continue from your last checkpoint, and save, submit or report a blocker.", task.id));
    }
    if task.is_none()
        && let Some(ready) = board.ready(&seat.name)?
    {
        return why(true, format!("T-{} is assigned to you and can start now. Run: {run} claim T-{}", ready.id, ready.id));
    }
    let last = seat.last_seen.unwrap_or(0).max(seat.last_wake.unwrap_or(0));
    if options.browse_minutes > 0.0 && task.is_none() && (board.now() - last) as f64 >= options.browse_minutes * MINUTE as f64 && board.open_chat_since(&seat.name, last)? > 0 {
        return why(false, format!("Somebody asks for help. Run: {run} read help. Reply only if you can help, then stop."));
    }
    Ok(None)
}

fn vm_state(board: &Board, name: &str) -> Res<Option<String>> {
    Ok(board.vms()?.into_iter().find(|v| v.name == name).map(|v| v.state))
}
/// An agent that waits with one long sleep would sleep on after the thing it waits for is there, and hears nobody meanwhile.
fn rouse(board: &Shared, runner: &dyn Runner, seat: &Seat) -> Res<()> {
    let Some(vm) = &seat.vm else { return Ok(()) };
    if !re!(r"\bsleep\s+\d").is_match(&runner.doing(&seat.name)) {
        return Ok(());
    }
    let state = vm_state(&board.lock(), vm)?;
    if state.as_deref() == Some("ready") { runner.end_sleep(vm) } else { Ok(()) }
}

fn visit(shared: &Shared, runner: &dyn Runner, seat: &Seat, options: &WakerOptions) -> Res<()> {
    let name = seat.name.as_str();
    let (now, why) = {
        let board = shared.lock();
        let now = board.now();
        let Some(vm) = &seat.vm else { return Ok(()) };
        if seat.duty == "off" || seat.thread_id.is_none() || now < seat.next_check || seat.alert.as_ref().is_some_and(|alert| alert != LONG_BUSY) || now - seat.last_seen.unwrap_or(0) < AWAKE {
            return Ok(());
        }
        let Some(why) = reason(&board, runner, seat, options)? else { return Ok(()) };
        // The board starts the VM of a member on duty by itself: see vm-keeper.ts.
        if vm_state(&board, vm)?.is_some_and(|state| state != "ready") {
            return Ok(());
        }
        (now, why)
    };
    if !runner.reachable(name) {
        return Ok(());
    }
    shared.lock().check_again(name, now + RECHECK)?;

    let state = runner.state(name)?;
    let board = shared.lock();
    // Anything may have changed during that wait: look again before acting on it.
    let fresh = board.seat(name)?;
    if fresh.duty == "off" || fresh.thread_id != seat.thread_id || fresh.last_seen != seat.last_seen {
        return Ok(());
    }
    if state == State::Busy {
        // It may only be starting, so look again in the next round.
        board.check_again(name, now)?;
        if now - seat.last_seen.unwrap_or(0).max(board.last_output(name)?) > BUSY_TOO_LONG {
            board.raise(name, LONG_BUSY, "Look with: check NAME. A long command is normal. The leader can open the member in Chat.")?;
        }
        return Ok(());
    }
    if fresh.silent_wakes >= MAX_SILENT {
        // A fresh process in the same conversation helps most of the time. Only when it does not is it something for others.
        if runner.restarts() && board.revive(name)? {
            drop(board);
            return runner.restart(name);
        }
        return board.raise(name, SILENT, RECLAIM);
    }
    if why.for_work && fresh.work_wakes >= MAX_WORK {
        return board.raise(name, "it keeps stopping without saving progress", RECLAIM);
    }
    board.note_wake(name, why.for_work)?;
    drop(board);
    runner.send(name, &format!("[agent-comms board] You are {name}. {} All commands: {} help", why.words, command(&options.cli, seat.vm.as_deref())))
}

/// Who used up its plan for a while hands its task to somebody who is free, with what is only in its VM.
fn hand_over(shared: &Shared, runner: &dyn Runner) -> Res<()> {
    let all = shared.lock().unfinished()?;
    for work in all {
        // Pushing takes a moment, so it does not hold the board.
        let pushed = runner.push_work(&work);
        shared.lock().let_go(&work, pushed.err().map(|error| error.to_string()).as_deref())?;
    }
    Ok(())
}

fn interject(shared: &Shared, runner: &dyn Runner, seat: &Seat) -> Res<()> {
    if seat.vm.is_none() || seat.duty == "off" || !runner.hears(&seat.name)? {
        return Ok(());
    }
    let has_3d = runner.has_3d();
    let words = shared.lock().interjection(&seat.name, has_3d)?;
    words.map_or(Ok(()), |words| runner.cut_in(&seat.name, &words))
}

/// One round over all seats. One seat's failure does not stop the others.
pub fn wake_round(shared: &Shared, runner: &dyn Runner, options: &WakerOptions) -> Res<()> {
    let (paused, seats) = {
        let board = shared.lock();
        let paused = board.paused()?;
        // These ask the same things about every task and every seat. Everybody else waits for the board meanwhile.
        board.reading(|| -> Res<()> {
            if paused {
                return Ok(());
            }
            board.raise_quiet_tasks()?;
            board.check_teams()?;
            board.reopen_goals()?;
            board.bring_shared()?;
            board.end_limits()?;
            board.pass_on_work()?;
            board.untangle()?;
            board.tell_new_keys()?;
            board.offer_tasks()?;
            board.lend_release()?;
            board.remind_checks()?;
            board.share_reviews()?;
            board.remind_merges()?;
            board.check_together()?;
            board.ask_for_versions()?;
            board.remind_versions()?;
            board.close_versions()?;
            board.ask_for_tests()?;
            board.ask_for_work()?;
            board.ask_to_set_up()?;
            board.ask_to_tidy()
        })?;
        (paused, board.seats()?)
    };
    if !paused {
        hand_over(shared, runner)?;
    }
    for seat in &seats {
        // Whoever sleeps could not stop for the pause.
        let roused = rouse(shared, runner, seat);
        if paused {
            continue;
        }
        if let Err(error) = roused.and_then(|()| interject(shared, runner, seat)).and_then(|()| visit(shared, runner, seat, options)) {
            shared.lock().log("board", "wake.failed", &json!({ "seat": seat.name, "error": error.to_string() }))?;
        }
    }
    Ok(())
}

pub fn start_waker(board: Arc<Shared>, runner: Arc<dyn Runner>, options: WakerOptions) -> Timer {
    every(Duration::from_secs(1), Duration::from_secs(10), move || {
        if let Err(error) = wake_round(&board, &*runner, &options) {
            eprintln!("Wake round failed: {error}");
        }
    })
}
