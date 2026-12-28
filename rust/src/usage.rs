//! How much of each plan is used: src/usage.ts.

use crate::error::{Error, Res};
use crate::http::Load;
use crate::js::{cut, parse_date};
use crate::timer::{Timer, every};
use crate::waker::Shared;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::thread;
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
/// One plan of one account, with the keys that use it, or the members that are signed in to it. The provider is mistral, which has the name of its keys, or the id of every other program.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Usage {
    pub provider: String,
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

/// The members whose program tells how much of its plan is used, and what it says. It is called without holding the board.
pub trait Members: Send + Sync {
    fn planned(&self) -> Vec<String>;
    /// None when there is no plan.
    fn plan(&self, seat: &str) -> Res<Option<Plan>>;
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

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |at| at.as_millis() as i64)
}
/// Two keys or sign-ins of one account share its plan. Their windows then end at the same time, give or take a moment.
fn add(all: &mut Vec<Usage>, one: Usage) {
    let ends = |windows: &[Window]| -> Vec<(String, Option<Option<i64>>)> { windows.iter().map(|w| (w.name.clone(), w.resets_at.as_ref().map(|at| parse_date(at).map(|at| (at + 30_000).div_euclid(60_000))))).collect() };
    let told = one.windows.iter().any(|w| w.resets_at.is_some() && w.name != "month");
    match all.iter_mut().find(|u| told && u.provider == one.provider && u.plan == one.plan && ends(&u.windows) == ends(&one.windows)) {
        Some(same) => {
            same.keys.extend(one.keys);
            if one.at > same.at {
                (same.windows, same.at) = (one.windows, one.at);
            }
        }
        None => all.push(one),
    }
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

    pub fn round(&self, board: &Shared, unseal: &dyn Fn(&str) -> Res<String>, load: &Load, members: Option<&dyn Members>) -> Res<()> {
        let known = self.list();
        let mut next: Vec<Usage> = Vec::new();
        let keys = board.lock().used_keys("mistral")?;
        for (name, sealed) in keys {
            match unseal(&sealed).and_then(|key| read_mistral(&key, load)) {
                Ok(None) => {}
                Ok(Some(found)) => add(&mut next, Usage { provider: "mistral".into(), keys: vec![name], plan: found.plan, windows: found.windows, at: now() }),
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
        let planned = members.map(Members::planned).unwrap_or_default();
        let seats: Vec<_> = board.lock().seats()?.into_iter().filter(|seat| seat.program != "vibe" && seat.vm.is_some()).collect();
        let told: Vec<Res<Option<Plan>>> = thread::scope(|scope| {
            let asked: Vec<_> = seats.iter().map(|seat| members.filter(|_| planned.contains(&seat.name)).map(|members| scope.spawn(|| members.plan(&seat.name)))).collect();
            let silent = || Err(Error::Other("it does not say".into()));
            asked.into_iter().map(|one| one.map_or_else(silent, |one| one.join().unwrap_or_else(|_| silent()))).collect()
        });
        for (seat, found) in seats.into_iter().zip(told) {
            match found {
                Ok(Some(found)) => add(&mut next, Usage { provider: seat.program, keys: vec![seat.name], plan: found.plan, windows: found.windows, at: now() }),
                // It said that there is no plan.
                Ok(None) => {}
                Err(_) => {
                    // Its program does not run now. What it said last holds until that part of the plan starts again.
                    let Some(old) = known.iter().find(|u| u.provider == seat.program && u.keys.contains(&seat.name)) else { continue };
                    let windows: Vec<Window> = old.windows.iter().filter(|w| w.resets_at.as_deref().and_then(parse_date).is_some_and(|at| at > now())).cloned().collect();
                    if !windows.is_empty() {
                        add(&mut next, Usage { keys: vec![seat.name], windows, ..old.clone() });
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

    pub fn start(self: &Arc<Self>, board: Arc<Shared>, unseal: fn(&str) -> Res<String>, members: Option<Arc<dyn Members>>) -> Timer {
        let watch = self.clone();
        let mut keys = None;
        let mut last: Option<Instant> = None;
        // Another key is looked at within seconds, the others every few minutes.
        every(Duration::from_secs(5), Duration::from_secs(5), move || {
            let planned = members.as_ref().map(|members| members.planned());
            let now = {
                let board = board.lock();
                Some((board.used_keys("mistral").unwrap_or_default(), planned, board.seats().unwrap_or_default().into_iter().map(|s| s.program).collect::<Vec<_>>()))
            };
            if now == keys && last.is_some_and(|last| last.elapsed() < EVERY) {
                return;
            }
            keys = now;
            last = Some(Instant::now());
            if let Err(error) = watch.round(&board, &unseal, &crate::http::load, members.as_deref()) {
                eprintln!("Reading the usage failed: {error}");
            }
        })
    }
}
