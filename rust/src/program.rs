//! The agent programs that a member can run on. For another one: its name here, a file such as claude.rs, and one line in programs.rs.

use std::collections::HashMap;
use std::hash::Hash;
use std::io::Write;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProgramId {
    Vibe,
    Claude,
    Codex,
}
impl ProgramId {
    pub const ALL: [ProgramId; 3] = [ProgramId::Vibe, ProgramId::Claude, ProgramId::Codex];
    pub fn id(self) -> &'static str {
        match self {
            ProgramId::Vibe => "vibe",
            ProgramId::Claude => "claude",
            ProgramId::Codex => "codex",
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            ProgramId::Vibe => "Mistral Vibe",
            ProgramId::Claude => "Claude Code",
            ProgramId::Codex => "Codex",
        }
    }
    pub fn of(id: &str) -> Option<ProgramId> {
        Self::ALL.into_iter().find(|one| one.id() == id)
    }
}

/// What a program calls the shortening of a full conversation is up to it. The page knows it by a `tool_call` with this title, and a `tool_call_update` that ends it.
pub const COMPACTING: &str = "Compacting conversation history...";

/// Why a call to a program failed.
#[derive(Clone, Debug, PartialEq)]
pub struct Wrong {
    pub message: String,
    /// Because nobody is signed in.
    pub signed_out: bool,
}
impl Wrong {
    pub fn new(message: impl Into<String>) -> Wrong {
        Wrong { message: crate::js::cut(&message.into(), 500).into(), signed_out: false }
    }
    pub fn signed_out(message: impl Into<String>) -> Wrong {
        Wrong { signed_out: true, ..Wrong::new(message) }
    }
}
pub type Answer = Result<Value, Wrong>;
pub type OnUpdate = Box<dyn Fn(Value) + Send + Sync>;

/// A running program, as the board talks to it. The calls and updates are those of the Agent Client Protocol, which Vibe speaks by itself (acp.rs).
/// A program with a protocol of its own translates (claude.rs, codex.rs). All of this runs beside the program, in its VM: see hold.rs.
///
/// Its calls:
/// - `initialize`: comes first.
/// - `session/new` { cwd, mcpServers }: starts a conversation. Gives { sessionId, configOptions }.
/// - `session/resume` { sessionId, cwd, mcpServers }: opens an earlier one, or fails, and then `session/new` follows in the same process. Gives { configOptions }.
/// - `session/set_config_option` { configId: "model" | "thinking" | "mode", value }: gives { configOptions }. These are the models, and the levels of the chosen one.
/// - `session/prompt` { sessionId, prompt }: sends a message. It answers when the turn is over, with { stopReason }.
///
/// Its updates: agent_message_chunk, agent_thought_chunk, tool_call, tool_call_update, plan and usage_update (how full the conversation is).
pub trait Talk: Send + Sync {
    /// Waits for the answer. Without a limit that is as long as it takes, as for a whole turn.
    fn request(&self, method: &str, params: &Value, limit: Option<Duration>) -> Answer;
    /// Stops the turn. Its prompt then answers with the stopReason "cancelled".
    fn cancel(&self, session: &str);
    /// One line that the program wrote.
    fn read(&self, line: &str);
    /// Ends every open question when the process is gone.
    fn fail(&self, why: &str);
    /// How much of the plan is used: { plan, windows }, or null when the program does not say. None for a program whose plan does not belong to a sign-in.
    fn plan(&self) -> Option<Answer> {
        None
    }
}

/// What a process is started with.
#[derive(Clone, Debug, Default)]
pub struct Start {
    /// The project's folder in ~/src, or "" for ~/src itself.
    pub folder: String,
    /// The conversation to open again, if there is one.
    pub session: Option<String>,
    /// A new UUID, for a program that wants to be told the name of a new conversation.
    pub fresh: String,
}
/// One of the program's own ways to sign in. It runs in a terminal in the VM that is connected straight to the leader's page.
pub struct Way {
    pub id: &'static str,
    pub name: &'static str,
    pub about: &'static str,
    pub command: &'static str,
    /// The program shows a code for the leader to type in on its page.
    pub code: bool,
}
/// For a program where the user signs in inside the VM, and not with a key of the board.
pub struct SignIn {
    /// Says whether somebody is signed in. `signed_in` reads its answer, and nothing else of it is kept. It ends with code 0 in both cases.
    pub status: &'static str,
    pub signed_in: fn(&str) -> Result<bool, String>,
    /// Signs out, and takes the login out of the VM.
    pub out: &'static str,
    pub ways: &'static [Way],
}
pub struct Program {
    /// The shell command that starts it in the VM, in ~/src. No key goes in here. GH_TOKEN and PATH are set.
    pub command: fn(&Start) -> String,
    pub talk: fn(Box<dyn Write + Send>, Start, OnUpdate) -> std::sync::Arc<dyn Talk>,
    /// A shell script that installs it in the VM of an agent that uses it, as the user "agent". It runs at every connection, so it does nothing when all is there. Vibe is in every VM.
    pub install: Option<&'static str>,
    pub sign_in: Option<SignIn>,
}

/// The input of a program, one JSON message on each line.
pub struct Input(Mutex<Box<dyn Write + Send>>);
impl Input {
    pub fn new(to: Box<dyn Write + Send>) -> Input {
        Input(Mutex::new(to))
    }
    /// A program that is gone is noticed at its output.
    pub fn write(&self, message: &Value) {
        let mut to = self.0.lock();
        let _ = to.write_all(format!("{message}\n").as_bytes()).and_then(|()| to.flush());
    }
}
/// Questions that wait for their answer.
pub struct Asked<K>(Mutex<HashMap<K, Sender<Answer>>>);
impl<K: Hash + Eq + Clone> Default for Asked<K> {
    fn default() -> Self {
        Asked(Mutex::default())
    }
}
impl<K: Hash + Eq + Clone> Asked<K> {
    /// Must come before the question goes out, or the answer could be first.
    pub fn add(&self, id: K) -> Receiver<Answer> {
        let (tell, heard) = channel();
        self.0.lock().insert(id, tell);
        heard
    }
    pub fn wait(&self, id: &K, heard: &Receiver<Answer>, limit: Option<Duration>) -> Answer {
        let Some(limit) = limit else { return heard.recv().unwrap_or_else(|_| Err(Wrong::new("Stopped."))) };
        heard.recv_timeout(limit).unwrap_or_else(|why| {
            self.0.lock().remove(id);
            Err(Wrong::new(if why == RecvTimeoutError::Timeout { format!("The agent did not answer in {} seconds.", limit.as_secs()) } else { "Stopped.".into() }))
        })
    }
    pub fn answer(&self, id: &K, answer: Answer) {
        if let Some(waiting) = self.0.lock().remove(id) {
            let _ = waiting.send(answer);
        }
    }
    pub fn fail(&self, why: &str) {
        for (_, waiting) in self.0.lock().drain() {
            let _ = waiting.send(Err(Wrong::new(why)));
        }
    }
}
/// `mcpServers` hold names and values as a list. The programs with a protocol of their own want an object.
pub fn pairs(list: &Value) -> Value {
    list.as_array().into_iter().flatten().map(|one| (one["name"].as_str().unwrap_or_default().to_string(), one["value"].clone())).collect::<serde_json::Map<_, _>>().into()
}
/// A choice as the page knows it, from (value, name).
pub fn option(id: &str, name: &str, now: &str, values: impl IntoIterator<Item = (String, String)>) -> Value {
    let options: Vec<Value> = values.into_iter().map(|(value, name)| serde_json::json!({ "value": value, "name": name })).collect();
    serde_json::json!({ "id": id, "name": name, "type": "select", "currentValue": now, "options": options })
}
/// The levels of thinking, with the one that the program takes by itself first.
pub fn levels(all: &[String]) -> Vec<(String, String)> {
    let shown = |level: &String| if level == "xhigh" { "Extra high".to_string() } else { capital(level) };
    std::iter::once((String::new(), "Default".to_string())).chain(all.iter().map(|level| (level.clone(), shown(level)))).collect()
}
pub fn capital(words: &str) -> String {
    let mut all = words.chars();
    all.next().map_or_else(String::new, |first| first.to_uppercase().chain(all).collect())
}
