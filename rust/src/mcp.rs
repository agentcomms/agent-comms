//! MCP servers, read from whatever their page offers: src/mcp.ts.

use crate::error::{Error, Res};
use crate::js::{Fields, slice, string, trim, truthy};
use crate::refuse;
use crate::re;
use crate::timer::{Timer, every};
use parking_lot::Mutex;
use regex::Captures;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

/// An MCP server as people write it down: a command line or a web address, and the keys and settings it needs.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct McpServer {
    pub name: String,
    pub run: String,
    pub env: Map<String, Value>,
    pub install: String,
    pub rule: String,
}

/// The words of a command line, as a shell would split them.
pub fn split(line: &str) -> Vec<String> {
    let plain = |found: &Captures| match (found.get(1), found.get(2)) {
        (_, Some(single)) => single.as_str().to_string(),
        (Some(double), _) => re!(r#"\\(["\\$`])"#).replace_all(double.as_str(), "$1").into_owned(),
        _ => String::new(),
    };
    re!(r#"(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+"#).find_iter(line).map(|word| re!(r#""((?:\\.|[^"\\])*)"|'([^']*)'"#).replace_all(word.as_str(), plain).into_owned()).collect()
}
fn join<S: AsRef<str>>(words: &[S]) -> String {
    let one = |word: &str| if re!(r"^[\w@%+=:,./~-]+$").is_match(word) { word.to_string() } else { format!("'{}'", word.replace('\'', r#"'"'"'"#)) };
    words.iter().map(|word| one(word.as_ref())).collect::<Vec<_>>().join(" ")
}
pub fn is_address(run: &str) -> bool {
    re!(r"(?i)^https?://").is_match(run)
}

/// How the Agent Client Protocol wants to hear of it.
pub fn wire(name: &str, run: &str, env: &Map<String, Value>) -> Value {
    let pairs: Vec<Value> = env.iter().map(|(key, value)| json!({ "name": key, "value": value })).collect();
    if is_address(run) {
        return json!({ "type": "http", "name": name, "url": run, "headers": pairs });
    }
    let words = split(run);
    json!({ "name": name, "command": words.first(), "args": words.iter().skip(1).collect::<Vec<_>>(), "env": pairs })
}

fn server(name: &str, run: &str, env: Map<String, Value>) -> McpServer {
    let name = name.to_lowercase();
    let name = re!(r"[^a-z0-9_-]+").replace_all(&name, "-");
    McpServer { name: slice(name.trim_matches('-'), 0, 40).into(), run: run.into(), env, install: String::new(), rule: String::new() }
}
/// A name for a command that has none, such as "playwright" for npx -y @playwright/mcp@1.2.0.
fn name_of(run: &str) -> String {
    if is_address(run) {
        let host = url::Url::parse(run).ok().and_then(|url| url.host_str().map(String::from)).unwrap_or_default();
        return re!(r"^(mcp|www|api)\.").replace(&host, "").split('.').next().unwrap_or("").into();
    }
    let words: Vec<String> = split(run).into_iter().filter(|word| !word.starts_with('-')).collect();
    let first = words.first().map_or("", String::as_str);
    let what = if re!(r"^(npx|uvx|bunx|pnpx|node|python3?|docker)$").is_match(first) { words.iter().rfind(|word| !re!(r"^(run|exec)$").is_match(word)).map_or(first, String::as_str) } else { first };
    let what = re!(r"^(.+?)@[^/]*$").replace(what, "$1");
    let what = re!(r"\.\w+$").replace(&what, "").into_owned();
    let parts: Vec<&str> = what.split('/').map(|part| part.strip_prefix('@').unwrap_or(part)).collect();
    let name = parts.iter().rfind(|part| !re!(r"^(mcp|server|mcp-server)$").is_match(part)).unwrap_or(&first);
    re!(r"^(mcp-server|server|mcp)-|-(mcp|server|mcp-server)$").replace_all(name, "").into_owned()
}
fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}
fn from_json(all: &Value) -> Vec<McpServer> {
    let first = |from: &Value, keys: &[&str]| keys.iter().map(|key| from.at(key)).find(|value| !value.is_null()).cloned();
    let list = first(all, &["mcpServers", "mcp_servers", "context_servers", "servers"])
        .or_else(|| first(all.at("mcp"), &["servers"]))
        .or_else(|| first(all, &["mcp"]))
        .unwrap_or_else(|| if all.at("command").is_string() || all.truthy("url") { json!({ all.words("name"): all }) } else { all.clone() });
    let mut found = Vec::new();
    for (name, one) in object(&list) {
        if !one.is_object() {
            continue;
        }
        let named = |run: &str| if name.is_empty() { name_of(run) } else { name.clone() };
        if let Some(address) = first(&one, &["url", "serverUrl", "httpUrl"]).filter(truthy) {
            let address = string(&address);
            found.push(server(&named(&address), &address, object(one.at("headers"))));
            continue;
        }
        let flat = |value: &Value| value.as_array().cloned().unwrap_or_else(|| vec![value.clone()]);
        let mut words = flat(one.at("command"));
        words.extend(one.at("args").as_array().into_iter().flatten().flat_map(flat));
        if words.first().is_some_and(truthy) {
            let run = join(&words.iter().map(string).collect::<Vec<_>>());
            found.push(server(&named(&run), &run, object(&first(&one, &["env", "environment"]).unwrap_or_default())));
        }
    }
    found
}
/// The few lines of TOML in which Codex and Vibe write a server.
fn from_toml(text: &str) -> Vec<McpServer> {
    let mut servers: Map<String, Value> = Map::new();
    let mut now: Option<(String, Option<String>)> = None;
    let whole = re!(r"\[\s*\n([^\]]*)\]").replace_all(text, |found: &Captures| found[0].replace('\n', " "));
    for line in whole.split('\n') {
        if let Some(head) = re!(r"^\s*\[\[?\s*(.+?)\s*\]\]?\s*$").captures(line) {
            if !head[1].starts_with("mcp_servers") {
                now = None;
                continue;
            }
            let named = re!(r#"^mcp_servers(?:\."?([^".]+)"?)?(?:\.(\w+))?$"#).captures(&head[1]);
            let part = |at: usize| named.as_ref().and_then(|found| found.get(at)).map(|part| part.as_str().to_string());
            let name = part(1).unwrap_or_else(|| format!("#{}", servers.len()));
            let one = servers.entry(name.clone()).or_insert_with(|| json!({}));
            let inner = part(2).map(|inner| if inner == "http_headers" { "headers".into() } else { inner });
            if let Some(inner) = &inner
                && one.at(inner).is_null()
            {
                one[inner] = json!({});
            }
            now = Some((name, inner));
        } else if let (Some(pair), Some((name, inner))) = (re!(r#"^\s*"?([\w-]+)"?\s*=\s*(.+?)\s*$"#).captures(line), &now) {
            let value = re!(r",\s*\]$").replace(&pair[2], "]");
            let value = re!(r"'([^']*)'").replace_all(&value, |found: &Captures| json!(found[1]).to_string());
            // Otherwise it is not a value that a server needs.
            if let Ok(value) = serde_json::from_str::<Value>(&value) {
                let one = &mut servers[name];
                let into = match inner {
                    Some(inner) => &mut one[inner],
                    None => one,
                };
                if let Some(into) = into.as_object_mut() {
                    into.insert(pair[1].into(), value);
                }
            }
        }
    }
    let named: Map<String, Value> = servers.into_iter().map(|(name, one)| (if one.at("name").is_null() { name } else { one.words("name") }, one)).collect();
    from_json(&json!({ "mcpServers": named }))
}
/// claude mcp add, codex mcp add, gemini mcp add and vibe mcp add.
fn from_add(line: &str) -> Vec<McpServer> {
    let words: Vec<String> = split(&line.replace("\\\n", " ")).into_iter().skip(3).collect();
    let mut env = Map::new();
    let mut rest: Vec<String> = Vec::new();
    let mut i = 0;
    while i < words.len() {
        let word = words[i].as_str();
        if word == "--" {
            rest.extend_from_slice(&words[i + 1..]);
            break;
        }
        if ["-e", "--env", "-H", "--header"].contains(&word) {
            i += 1;
            if let Some(found) = re!(r"(?s)^([^=:]+)[=:]\s*(.*)$").captures(words.get(i).map_or("", String::as_str)) {
                env.insert(found[1].into(), found[2].into());
            }
        } else if ["-s", "--scope", "-t", "--transport", "--url"].contains(&word) {
            i += 1;
            if word == "--url" {
                rest.extend(words.get(i).cloned());
            }
        } else if !(word.starts_with('-') && rest.len() < 2) {
            // What comes after the name and the command belongs to the command.
            rest.push(word.into());
        }
        i += 1;
    }
    match rest.split_first() {
        Some((name, run)) if !name.is_empty() && !run.is_empty() => vec![server(name, &if is_address(&run[0]) { run[0].clone() } else { join(run) }, env)],
        _ => vec![],
    }
}

/// Reads one server from what somebody pasted: a snippet from the page of the server, a line that adds it, a command, or an address.
pub fn read(text: &str) -> Res<McpServer> {
    let words = re!(r"^```\w*\n|\n```$").replace_all(trim(text), "").into_owned();
    let words = trim(&words);
    let mut found = Vec::new();
    if words.starts_with('{') || re!(r#"^"[^"]+"\s*:\s*\{"#).is_match(words) {
        let whole = if words.starts_with('{') { words.to_string() } else { format!("{{{}}}", re!(r",\s*$").replace(words, "")) };
        let whole = re!(r"(?m)^\s*//.*$").replace_all(&whole, "");
        let whole = re!(r",(\s*[}\]])").replace_all(&whole, "$1");
        match serde_json::from_str(&whole) {
            Ok(all) => found = from_json(&all),
            Err(_) => refuse!("Something is missing in these settings: a bracket, a comma or a quote."),
        }
    } else if re!(r"(?m)^\s*\[\[?mcp_servers").is_match(words) {
        found = from_toml(words);
    } else if re!(r"^(claude|codex|gemini|vibe) mcp add\b").is_match(words) {
        found = from_add(words);
    } else if !words.is_empty() && !words.contains('\n') {
        let run = words.strip_prefix("$ ").unwrap_or(words);
        found = vec![server(&name_of(run), run, Map::new())];
    }
    match found.into_iter().next() {
        Some(first) => Ok(first),
        None => refuse!("There is no MCP server in this. Paste the settings from its page, its command, or a link to it on GitHub."),
    }
}

pub fn repository(text: &str) -> Option<String> {
    let found = re!(r"^(?:https?://)?(?:www\.)?github\.com/([\w.-]+)/([\w.-]+?)(?:\.git)?(?:[/#?]\S*)?$").captures(trim(text))?;
    Some(format!("{}/{}", &found[1], &found[2]))
}
/// Gets a text from the web, or None when it is not there.
pub type Get = dyn Fn(&str) -> Res<Option<String>> + Send + Sync;
pub fn get(url: &str) -> Res<Option<String>> {
    let answer = crate::http::load(url, &vec![("user-agent", "mcp-setup".into())], Duration::from_secs(15)).map_err(Error::Other)?;
    match answer.status {
        404 => Ok(None),
        _ if answer.ok() => Ok(Some(answer.text())),
        403 | 429 => refuse!("GitHub wants a pause. Try again in some minutes, or paste the settings from its page."),
        status => refuse!("GitHub answered {status}."),
    }
}
/// Reads what a repository says about itself: the plugin it has for other agents, or else the settings in its README, and its newest release.
pub fn from_repository(repo: &str, load: &Get) -> Res<McpServer> {
    let file = |path: &str| {
        let path = re!(r"^(\.?/)+").replace(path, "").into_owned();
        load(&format!("https://raw.githubusercontent.com/{repo}/HEAD/{}", re!(r"/{2,}").replace_all(&path, "/")))
    };
    let json = |path: &str| -> Value { file(path).ok().flatten().and_then(|words| serde_json::from_str(&words).ok()).unwrap_or_default() };
    let mut market = json(".claude-plugin/marketplace.json");
    if market.is_null() {
        market = json(".agents/plugins/marketplace.json");
    }
    let source = &market["plugins"][0]["source"];
    let folder = source.as_str().or_else(|| source["path"].as_str()).unwrap_or(".");
    let mut found = None;
    for path in [".claude-plugin/plugin.json", "mcp.json", ".mcp.json", "server.json"] {
        let plugin = json(&format!("{folder}/{path}"));
        let servers = match plugin.at("mcpServers") {
            Value::String(other) => json(&format!("{folder}/{other}")),
            list if truthy(list) => plugin.clone(),
            _ => Value::Null,
        };
        found = if truthy(&servers) { from_json(&servers).into_iter().next() } else { None };
        if found.is_some() {
            break;
        }
    }
    if found.is_none() {
        for block in re!(r"```(?:jsonc?|toml)?\s*\n([\s\S]*?)```").captures_iter(&file("README.md")?.unwrap_or_default()) {
            // When one is not whole, the next one may be.
            if re!(r#"mcpServers|mcp_servers|"servers""#).is_match(&block[1])
                && let Ok(one) = read(&block[1])
            {
                found = Some(one);
                break;
            }
        }
    }
    let Some(mut found) = found else { refuse!("{repo} does not say how to add it. Look on its page for the command or the settings, and paste those.") };
    if re!(r"\$\{|\.\./").is_match(&found.run) {
        refuse!("{repo} brings its own program along with its plugin. Look on its page for a command that starts it, and paste that.");
    }
    let skill = file(&format!("{folder}/skills/{}/SKILL.md", found.name))?.unwrap_or_default();
    let head = re!(r"(?m)^---\s*$").split(&skill).nth(1).unwrap_or("").to_string();
    if let Some(about) = re!(r"(?m)^description:\s*(?:[>|][+-]?\s*\n)?((?:.+\n)(?:[ \t]+.+\n)*)").captures(&head) {
        let words = re!(r"\s+").replace_all(&about[1], " ").into_owned();
        let words = trim(&words);
        let quoted = |mark: char| words.len() > 1 && words.starts_with(mark) && words.ends_with(mark);
        found.rule = if quoted('"') || quoted('\'') { words[1..words.len() - 1].into() } else { words.into() };
    }
    found.install = release(repo, &found.run, load)?;
    Ok(found)
}
/// A program from the releases of a repository. The page shows its name, version and source, and the board does the installing.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Release {
    program: String,
    version: String,
    repo: String,
    url: String,
    sum: String,
    /// Whether the leader wants it set up for Vibe. Yes, as long as nothing was said.
    #[serde(skip_serializing_if = "Option::is_none")]
    vibe: Option<bool>,
}
fn release(repo: &str, run: &str, load: &Get) -> Res<String> {
    let program = split(run).into_iter().next().unwrap_or_default();
    if is_address(run) || re!(r"[/\\]").is_match(&program) || re!(r"^(npx|uvx|bunx|pnpx|node|python3?|docker|deno|bun)$").is_match(&program) {
        return Ok(String::new());
    }
    let newest: Value = serde_json::from_str(&load(&format!("https://api.github.com/repos/{repo}/releases/latest"))?.unwrap_or_else(|| "{}".into()))?;
    let mut assets: Vec<&Value> = newest["assets"].as_array().into_iter().flatten().collect();
    assets.retain(|asset| {
        let name = asset.words("name");
        re!("(?i)linux").is_match(&name) && re!("(?i)x86_64|amd64|x64").is_match(&name) && re!(r"\.(tar\.gz|tgz|zip)$").is_match(&name)
    });
    assets.sort_by_key(|asset| asset.words("name").contains("musl"));
    let Some(asset) = assets.first() else { return Ok(String::new()) };
    let tag = newest.words("tag_name");
    let version = tag.strip_prefix('v').filter(|rest| rest.starts_with(|c: char| c.is_ascii_digit())).unwrap_or(&tag).to_string();
    let sum = re!(r"^sha256:([0-9a-f]{64})$").captures(&asset.words("digest")).map(|found| found[1].to_string()).unwrap_or_default();
    Ok(serde_json::to_string(&Release { program, version, repo: repo.into(), url: asset.words("browser_download_url"), sum, vibe: None })?)
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Update {
    pub version: String,
    pub run: String,
    pub install: String,
}
/// Compares two versions, with 2.10 after 2.9.
fn order(a: &str, b: &str) -> Ordering {
    let parts = |words: &str| re!(r"\d+|\D").find_iter(&words.to_lowercase()).map(|part| part.as_str().to_string()).collect::<Vec<_>>();
    for (a, b) in parts(a).iter().zip(&parts(b)) {
        let one = match (a.parse::<u128>(), b.parse::<u128>()) {
            (Ok(a), Ok(b)) => a.cmp(&b),
            _ => a.cmp(b),
        };
        if one.is_ne() {
            return one;
        }
    }
    parts(a).len().cmp(&parts(b).len())
}
/// A newer version of a server, from the releases of its repository or from npm. One without a fixed version is always the newest already.
pub fn newer(run: &str, install: &str, load: &Get) -> Res<Option<Update>> {
    let above = |a: &str, b: &str| order(a, b).is_gt();
    if !install.is_empty() {
        let now: Release = serde_json::from_str(install)?;
        let found = release(&now.repo, run, load)?;
        let next = if found.is_empty() { Release::default() } else { Release { vibe: now.vibe, ..serde_json::from_str(&found)? } };
        if !above(&next.version, &now.version) {
            return Ok(None);
        }
        return Ok(Some(Update { run: run.into(), install: serde_json::to_string(&next)?, version: next.version }));
    }
    let Some(found) = re!(r"^(?:npx|bunx|pnpx)\s.*?((?:@[\w.-]+/)?[\w.-]+)@(\d[\w.-]*)(?:\s|$)").captures(run) else { return Ok(None) };
    let (name, now) = (&found[1], &found[2]);
    let latest: Value = serde_json::from_str(&load(&format!("https://registry.npmjs.org/{name}/latest"))?.unwrap_or_else(|| "{}".into()))?;
    let version = latest.words("version");
    if !re!(r"^\d[\w.-]*$").is_match(&version) || !above(&version, now) {
        return Ok(None);
    }
    Ok(Some(Update { run: run.replacen(&format!("{name}@{now}"), &format!("{name}@{version}"), 1), version, install: install.into() }))
}
/// A server of which the board looks for newer versions.
#[derive(Clone, Debug, PartialEq)]
pub struct Followed {
    pub id: String,
    pub run: String,
    pub install: String,
}
impl Followed {
    pub fn of(server: &Value) -> Self {
        Followed { id: server.words("id"), run: server.words("run"), install: server.words("install") }
    }
}
type Servers = Box<dyn Fn() -> Vec<Followed> + Send + Sync>;
type Look = Box<dyn Fn(&Followed) -> Res<Option<Update>> + Send + Sync>;
/// Looks for newer versions once a day, and when the leader asks. The leader decides when agents get one, because it can work differently.
pub struct McpUpdates {
    found: Mutex<HashMap<String, (Followed, Update)>>,
    /// When it looked last, and for which servers that failed.
    looked: Mutex<Value>,
    servers: Servers,
    look: Look,
}
impl McpUpdates {
    pub fn new(servers: impl Fn() -> Vec<Followed> + Send + Sync + 'static, look: impl Fn(&Followed) -> Res<Option<Update>> + Send + Sync + 'static) -> Self {
        McpUpdates { found: Mutex::default(), looked: Mutex::default(), servers: Box::new(servers), look: Box::new(look) }
    }
    pub fn check(&self) {
        let mut failed = Vec::new();
        for server in (self.servers)() {
            // Without an answer from there, what was found before still counts.
            match (self.look)(&server) {
                Ok(Some(update)) => drop(self.found.lock().insert(server.id.clone(), (server, update))),
                Ok(None) => drop(self.found.lock().remove(&server.id)),
                Err(error) => failed.push(json!({ "id": server.id, "why": error.to_string() })),
            }
        }
        *self.looked.lock() = json!({ "at": crate::away::now(), "failed": failed });
    }
    pub fn looked(&self) -> Value {
        self.looked.lock().clone()
    }
    pub fn of(&self, server: &Followed) -> Option<Update> {
        self.found.lock().get(&server.id).filter(|(from, _)| from == server).map(|(_, update)| update.clone())
    }
    pub fn start(self: &Arc<Self>) -> Timer {
        let updates = self.clone();
        every(Duration::from_secs(60), Duration::from_secs(24 * 60 * 60), move || updates.check())
    }
}
/// What a program still needs after installing it, for an agent on `agent`: freeCG writes how to call it into the instructions of Vibe,
/// which hardly uses it otherwise. The versions up to 3.0.2 cannot do that.
pub fn set_up_for(install: &str, agent: &str) -> &'static str {
    let Release { repo, version, vibe, .. } = serde_json::from_str(install).unwrap_or_default();
    if repo == "getfreecg/freeCG" && agent == "vibe" && vibe != Some(false) && order(&version, "3.0.2").is_gt() { "freecg setup vibe" } else { "" }
}
/// How to install such a release. It comes back from the page, so every part of it is checked.
pub fn commands(install: &str) -> Res<String> {
    if install.is_empty() {
        return Ok(String::new());
    }
    let Ok(Release { program, repo, url, sum, .. }) = serde_json::from_str(install) else { refuse!("The board does not know this program.") };
    let plain = re!(r"^[\w-][\w.-]*$").is_match(&program)
        && re!(r"^[\w.-]+/[\w.-]+$").is_match(&repo)
        && re!(r"^[0-9a-f]{0,64}$").is_match(&sum)
        && re!(r"^https://github\.com/[\w.+%/-]+\.(tar\.gz|tgz|zip)$").is_match(&url)
        && url.starts_with(&format!("https://github.com/{repo}/releases/download/"));
    if !plain {
        refuse!("The board does not know this program.");
    }
    let (file, home) = (format!("/tmp/{program}-download"), format!("/opt/{program}"));
    let mut lines = vec![format!("curl -fsSL -o {file} {url}")];
    if !sum.is_empty() {
        lines.push(format!("echo \"{sum}  {file}\" | sha256sum -c"));
    }
    lines.extend([
        format!("sudo rm -rf {home}"),
        format!("sudo mkdir -p {home}"),
        if url.ends_with(".zip") { format!("sudo unzip -q {file} -d {home}") } else { format!("sudo tar -xzf {file} -C {home}") },
        format!("sudo ln -sf \"$(find {home} -type f -name {program} | head -n 1)\" /usr/local/bin/{program}"),
        format!("rm {file}"),
    ]);
    Ok(lines.join("\n"))
}
