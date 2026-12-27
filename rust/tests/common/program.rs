//! Plays an agent program for a translator: takes what it writes, and answers calls.
#![allow(dead_code)]

use agent_comms::program::{OnUpdate, Talk};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::io::Write;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::Duration;

struct To(Sender<Value>, Vec<u8>);
impl Write for To {
    fn write(&mut self, part: &[u8]) -> std::io::Result<usize> {
        self.1.extend_from_slice(part);
        while let Some(end) = self.1.iter().position(|one| *one == b'\n') {
            let line: Vec<u8> = self.1.drain(..=end).collect();
            let _ = self.0.send(serde_json::from_slice(&line).unwrap());
        }
        Ok(part.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
pub struct Fake {
    pub talk: Arc<dyn Talk>,
    sent: Arc<Mutex<Vec<Value>>>,
    updates: Arc<Mutex<Vec<Value>>>,
}
impl Fake {
    /// `reply` gives what the program writes when it reads a message.
    pub fn new(make: impl FnOnce(Box<dyn Write + Send>, OnUpdate) -> Arc<dyn Talk>, reply: impl Fn(&Value) -> Option<Value> + Send + 'static) -> Fake {
        let (tell, heard) = channel();
        let (sent, updates) = (Arc::<Mutex<Vec<Value>>>::default(), Arc::<Mutex<Vec<Value>>>::default());
        let list = updates.clone();
        let talk = make(Box::new(To(tell, vec![])), Box::new(move |update| list.lock().push(update)));
        let (all, back) = (sent.clone(), Arc::downgrade(&talk));
        let known: Arc<OnceLock<()>> = Arc::default();
        let _ = known.set(());
        thread::spawn(move || {
            for message in heard {
                let answer = reply(&message);
                all.lock().push(message);
                if let (Some(answer), Some(talk)) = (answer, back.upgrade()) {
                    talk.read(&answer.to_string());
                }
            }
        });
        Fake { talk, sent, updates }
    }
    pub fn ask(&self, method: &str, params: Value) -> Result<Value, String> {
        self.talk.request(method, &params, Some(Duration::from_secs(20))).map_err(|wrong| if wrong.signed_out { format!("signed out: {}", wrong.message) } else { wrong.message })
    }
    /// Asks in a thread of its own, and waits until the program has it.
    pub fn begin(&self, method: &'static str, params: Value) -> thread::JoinHandle<Result<Value, String>> {
        let before = self.sent().len();
        let talk = self.talk.clone();
        let asked = thread::spawn(move || talk.request(method, &params, Some(Duration::from_secs(20))).map_err(|wrong| if wrong.signed_out { format!("signed out: {}", wrong.message) } else { wrong.message }));
        while self.sent().len() == before {
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(5));
        asked
    }
    pub fn say(&self, messages: &[Value]) {
        messages.iter().for_each(|message| self.talk.read(&message.to_string()));
        thread::sleep(Duration::from_millis(5));
    }
    pub fn sent(&self) -> Vec<Value> {
        self.sent.lock().clone()
    }
    pub fn last(&self) -> Value {
        // What was written just now is on its way.
        thread::sleep(Duration::from_millis(20));
        self.sent().last().cloned().unwrap_or_default()
    }
    pub fn updates(&self) -> Vec<Value> {
        std::mem::take(&mut *self.updates.lock())
    }
}
/// The choices that it offers: the id, what is chosen, and the values.
pub fn choices(answer: &Value) -> Value {
    let values = |one: &Value| one["options"].as_array().unwrap().iter().map(|one| one["value"].as_str().unwrap().to_string()).collect::<Vec<_>>().join(",");
    answer["configOptions"].as_array().unwrap().iter().map(|one| json!([one["id"], one["currentValue"], values(one)])).collect()
}
/// Compares with something that is written as JSON.
#[macro_export]
macro_rules! same {
    ($left:expr, $right:tt $(, $note:literal)?) => { assert_eq!(serde_json::json!($left), serde_json::json!($right) $(, $note)?) };
}
