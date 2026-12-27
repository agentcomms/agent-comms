//! How much of each Mistral plan is used: src/usage.ts.

use crate::error::{Error, Res};
use crate::http::Load;
use crate::js::cut;
use crate::timer::{Timer, every};
use crate::waker::Shared;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const EVERY: Duration = Duration::from_secs(5 * 60);
const API: &str = "https://api.mistral.ai/v1/billing/";

/// One part of what a plan includes, such as the week or the month, and how much of it is gone.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Window {
    pub name: String,
    pub percent: Value,
    pub resets_at: Option<String>,
}
/// One plan of one account, with the keys that use it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Usage {
    pub provider: &'static str,
    pub keys: Vec<String>,
    pub plan: Option<String>,
    pub windows: Vec<Window>,
    pub at: i64,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Plan {
    pub plan: Option<String>,
    pub windows: Vec<Window>,
}

fn count(value: &Value) -> Option<Value> {
    value.as_f64().map(|n| if n < 0.0 { json!(0) } else { value.clone() })
}
fn words(value: &Value) -> Option<String> {
    value.as_str().filter(|words| !words.is_empty()).map(|words| cut(words, 60).to_string())
}

/// Asks Mistral, as Vibe does, how much of the plan of this key is used. Gives None when it has no such plan, or does not tell this key.
pub fn read_mistral(key: &str, load: &Load) -> Res<Option<Plan>> {
    let ask = |path: &str| -> Res<Value> {
        let answer = load(&format!("{API}{path}"), &vec![("authorization", format!("Bearer {key}"))], Duration::from_secs(10)).map_err(Error::Other)?;
        if [401, 403, 404].contains(&answer.status) {
            return Ok(Value::Null);
        }
        if !answer.ok() {
            return Err(Error::Other(format!("Mistral answered {}.", answer.status)));
        }
        Ok(serde_json::from_slice(&answer.body)?)
    };
    let budget = ask("budget")?["vibe_budget"].take();
    if budget.is_null() || budget["included"] == false {
        return Ok(None);
    }
    let plan = words(&ask("subscription").unwrap_or_default()["plan_name"]);
    let mut windows: Vec<Window> = budget["windows"].as_array().into_iter().flatten().filter_map(|w| Some(Window { name: words(&w["name"])?, percent: count(&w["usage_percentage"])?, resets_at: words(&w["resets_at"]) })).collect();
    if let (true, Some(percent)) = (windows.is_empty(), count(&budget["usage_percentage"])) {
        windows.push(Window { name: "month".into(), percent, resets_at: words(&budget["reset_at"]) });
    }
    // The shortest one runs out first.
    windows.sort_by_key(|w| ["day", "week", "month"].iter().position(|name| *name == w.name).map_or(-1, |at| at as i64));
    Ok(if windows.is_empty() { None } else { Some(Plan { plan, windows }) })
}

type Listener = Box<dyn Fn() + Send + Sync>;
/// Keeps how much of each plan is used. A key that does not tell is left out.
#[derive(Default)]
pub struct UsageWatch {
    known: Mutex<Vec<Usage>>,
    listeners: Mutex<Vec<Listener>>,
}
impl UsageWatch {
    pub fn list(&self) -> Vec<Usage> {
        self.known.lock().clone()
    }
    pub fn on_change(&self, listener: impl Fn() + Send + Sync + 'static) {
        self.listeners.lock().push(Box::new(listener));
    }

    pub fn round(&self, board: &Shared, unseal: &dyn Fn(&str) -> Res<String>, load: &Load) -> Res<()> {
        let known = self.list();
        let mut next: Vec<Usage> = Vec::new();
        let keys = board.lock().used_keys("mistral")?;
        for (name, sealed) in keys {
            match unseal(&sealed).and_then(|key| read_mistral(&key, load)) {
                Ok(None) => {}
                Ok(Some(found)) => {
                    // Two keys of one account share its plan. Their windows then end at the same second.
                    let ends = |windows: &[Window]| windows.iter().map(|w| (w.name.clone(), w.resets_at.clone())).collect::<Vec<_>>();
                    let told = found.windows.iter().any(|w| w.resets_at.is_some() && w.name != "month");
                    match next.iter_mut().find(|u| told && u.plan == found.plan && ends(&u.windows) == ends(&found.windows)) {
                        Some(same) => same.keys.push(name),
                        None => next.push(Usage { provider: "mistral", keys: vec![name], plan: found.plan, windows: found.windows, at: SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |at| at.as_millis() as i64) }),
                    }
                }
                Err(_) => {
                    // Mistral or the network is away. The last answer stays, with its time.
                    if let Some(old) = known.iter().find(|u| u.keys.contains(&name))
                        && !next.iter().any(|u| u.keys.contains(&name))
                    {
                        next.push(old.clone());
                    }
                }
            }
        }
        *self.known.lock() = next;
        for listener in self.listeners.lock().iter() {
            listener();
        }
        Ok(())
    }

    pub fn start(self: &Arc<Self>, board: Arc<Shared>, unseal: fn(&str) -> Res<String>) -> Timer {
        let watch = self.clone();
        let mut keys = Vec::new();
        let mut last: Option<Instant> = None;
        // Another key is looked at within seconds, the others every few minutes.
        every(Duration::from_secs(5), Duration::from_secs(5), move || {
            let now = board.lock().used_keys("mistral").unwrap_or_default();
            if now == keys && last.is_some_and(|last| last.elapsed() < EVERY) {
                return;
            }
            keys = now;
            last = Some(Instant::now());
            if let Err(error) = watch.round(&board, &unseal, &crate::http::load) {
                eprintln!("Reading the usage failed: {error}");
            }
        })
    }
}
