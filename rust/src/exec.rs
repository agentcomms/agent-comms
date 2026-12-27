//! Running other programs, without a window and with a limit. The TypeScript uses `execFile` for this.

use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

/// Why a program did not do its work: what `execFile` says, and what the program wrote to stderr.
#[derive(Clone, Debug)]
pub struct Failed {
    pub message: String,
    pub stderr: String,
    /// The number that it ended with. None when it did not start or was stopped.
    pub code: Option<i32>,
}
impl Failed {
    /// What the program wrote, or else what went wrong.
    pub fn words(&self) -> &str {
        if self.stderr.is_empty() { &self.message } else { &self.stderr }
    }
}
/// The file of this program. Linux calls it "(deleted)" once a newer one took its place, which is there under the old name.
pub fn this_program() -> std::io::Result<std::path::PathBuf> {
    std::env::current_exe().map(|path| in_place(&path))
}
pub fn in_place(path: &std::path::Path) -> std::path::PathBuf {
    path.to_str().and_then(|path| path.strip_suffix(" (deleted)")).map_or_else(|| path.into(), Into::into)
}
/// A program that shows no window, also when the board itself has none.
pub fn command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    command
}
/// Waits for the end of a program, and stops it when the time is up.
pub fn wait(child: &mut Child, limit: Duration) -> Option<i32> {
    let end = Instant::now() + limit;
    let mut pause = 2;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.code(),
            Ok(None) if Instant::now() < end => {
                thread::sleep(Duration::from_millis(pause));
                pause = (pause * 2).min(50);
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}
/// Runs a program to its end and gives what it wrote.
pub fn run(mut command: Command, input: Option<&[u8]>, limit: Duration) -> Result<Vec<u8>, Failed> {
    let name = command.get_program().to_string_lossy().into_owned();
    let line = std::iter::once(name.clone()).chain(command.get_args().map(|arg| arg.to_string_lossy().into_owned())).collect::<Vec<_>>().join(" ");
    let failed = |message: String| Failed { message, stderr: String::new(), code: None };
    command.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| failed(if error.kind() == std::io::ErrorKind::NotFound { format!("spawn {name} ENOENT") } else { error.to_string() }))?;
    let (stdin, mut stdout, mut stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    thread::scope(|scope| {
        let out = scope.spawn(move || {
            let mut all = Vec::new();
            stdout.as_mut().map(|from| from.read_to_end(&mut all));
            all
        });
        let wrong = scope.spawn(move || {
            let mut all = Vec::new();
            stderr.as_mut().map(|from| from.read_to_end(&mut all));
            all
        });
        if let (Some(mut to), Some(input)) = (stdin, input) {
            scope.spawn(move || to.write_all(input));
        }
        let code = wait(&mut child, limit);
        let (out, wrong) = (out.join().unwrap_or_default(), wrong.join().unwrap_or_default());
        if code == Some(0) {
            return Ok(out);
        }
        let stderr = String::from_utf8_lossy(&wrong).into_owned();
        Err(Failed { message: format!("Command failed: {line}\n{stderr}"), stderr, code })
    })
}
