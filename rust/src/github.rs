//! How a pull request or an issue on GitHub stands: src/github.ts.

use crate::error::{Error, Res};
use crate::http::Load;
use crate::js::{Fields, trim, truthy};
use crate::re;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

/// An issue that is closed as completed counts as merged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    Open,
    Failing,
    Merged,
    Closed,
    Invalid,
    Unseen,
}
impl Standing {
    pub fn name(self) -> &'static str {
        match self {
            Standing::Open => "open",
            Standing::Failing => "failing",
            Standing::Merged => "merged",
            Standing::Closed => "closed",
            Standing::Invalid => "invalid",
            Standing::Unseen => "unseen",
        }
    }
    pub fn from_name(name: &str) -> Option<Self> {
        [Self::Open, Self::Failing, Self::Merged, Self::Closed, Self::Invalid, Self::Unseen].into_iter().find(|one| one.name() == name)
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub repo: String,
    pub number: u64,
}

const TURNED_DOWN: [&str; 3] = ["invalid", "duplicate", "wontfix"];
const FAILED: [&str; 4] = ["failure", "timed_out", "startup_failure", "action_required"];

/// Reads the link of a pull request or an issue.
pub fn place(link: &str) -> Option<Place> {
    let found = re!(r"(?i)^https://github\.com/([\w.-]+/[\w.-]+)/(?:pull|issues)/(\d{1,10})(?:[/?#]\S*)?$").captures(trim(link))?;
    Some(Place { repo: found[1].to_string(), number: found[2].parse().ok()? })
}

/// Asks GitHub. It remembers the last answers, because an unchanged one costs nothing of what GitHub allows for each hour.
pub struct GitHub {
    known: Mutex<HashMap<String, (String, Value)>>,
    load: Box<Load>,
}
impl GitHub {
    pub fn new(load: Box<Load>) -> Self {
        GitHub { known: Mutex::default(), load }
    }

    /// Gives null for something that is not there, or that this key may not see.
    fn get(&self, path: &str, key: Option<&str>) -> Res<Value> {
        let old = self.known.lock().unwrap().get(path).cloned();
        let mut headers = vec![("accept", "application/vnd.github+json".to_string()), ("user-agent", "agent-comms".into())];
        headers.extend(key.map(|key| ("authorization", format!("Bearer {key}"))));
        headers.extend(old.as_ref().map(|(tag, _)| ("if-none-match", tag.clone())));
        let answer = (self.load)(&format!("https://api.github.com/repos/{path}"), &headers, Duration::from_secs(15)).map_err(Error::Other)?;
        if let (304, Some((_, body))) = (answer.status, old) {
            return Ok(body);
        }
        // A key for other repositories is refused, also for a public one.
        if key.is_some() && [401, 403, 404].contains(&answer.status) && answer.header("x-ratelimit-remaining") != Some("0") {
            return self.get(path, None);
        }
        if [404, 410, 451].contains(&answer.status) {
            return Ok(Value::Null);
        }
        if !answer.ok() {
            return Err(Error::Other(format!("GitHub answered {}.", answer.status)));
        }
        let body: Value = serde_json::from_slice(&answer.body)?;
        if let Some(tag) = answer.header("etag") {
            self.known.lock().unwrap().insert(path.into(), (tag.into(), body.clone()));
        }
        Ok(body)
    }

    /// `checks` also looks at the checks of a pull request that is open. That takes more questions.
    pub fn standing(&self, Place { repo, number }: &Place, key: Option<&str>, checks: bool) -> Res<Standing> {
        let mut issue = self.get(&format!("{repo}/issues/{number}"), key)?;
        if !truthy(&issue) {
            // A key that may open pull requests, but not see issues, gets an answer only here.
            issue = self.get(&format!("{repo}/pulls/{number}"), key)?;
            if !truthy(&issue) {
                return Ok(Standing::Unseen);
            }
            issue["pull_request"] = json!({ "merged_at": issue.at("merged_at") });
        }
        let merged = if issue.truthy("pull_request") { issue["pull_request"].truthy("merged_at") } else { issue["state"] == "closed" && issue["state_reason"] == "completed" };
        if merged {
            return Ok(Standing::Merged);
        }
        if issue["state"] == "closed" {
            return Ok(Standing::Closed);
        }
        let labels = issue["labels"].as_array().cloned().unwrap_or_default();
        if labels.iter().any(|label| TURNED_DOWN.contains(&label.as_str().or(label.at("name").as_str()).unwrap_or("").to_lowercase().as_str())) {
            return Ok(Standing::Invalid);
        }
        if !checks || !issue.truthy("pull_request") {
            return Ok(Standing::Open);
        }
        let pull = self.get(&format!("{repo}/pulls/{number}"), key)?;
        if !truthy(&pull) {
            return Ok(Standing::Open);
        }
        let sha = pull["head"].words("sha");
        let runs = self.get(&format!("{repo}/commits/{sha}/check-runs?per_page=100"), key)?;
        let older = self.get(&format!("{repo}/commits/{sha}/status"), key)?;
        let all = runs["check_runs"].as_array().cloned().unwrap_or_default();
        // While some still run, the result can change.
        if all.iter().any(|run| run["status"] != "completed") || (older.truthy("total_count") && older["state"] == "pending") {
            return Ok(Standing::Open);
        }
        let failed = all.iter().any(|run| FAILED.contains(&run["conclusion"].as_str().unwrap_or(""))) || (older.truthy("total_count") && ["failure", "error"].contains(&older["state"].as_str().unwrap_or("")));
        Ok(if failed { Standing::Failing } else { Standing::Open })
    }
}
