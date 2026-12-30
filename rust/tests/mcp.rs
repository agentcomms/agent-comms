//! test/mcp.test.ts
mod common;
use agent_comms::error::Res;
use agent_comms::mcp::{Followed, McpUpdates, commands, from_repository, newer, read, repository, set_up_for, wire};
use common::*;
use serde_json::{Map, Value, json};

fn short(text: &str) -> Value {
    let read = read(text).unwrap_or_else(|error| panic!("{text}: {error}"));
    json!([read.name, read.run, read.env])
}
#[test]
fn an_mcp_server_is_read_from_whatever_its_page_offers() {
    let plain = json!(["freecg", "freecg mcp", {}]);
    for text in [
        r#"{"mcpServers": {"freecg": {"command": "freecg", "args": ["mcp"]}}}"#,
        r#""freecg": {"command": "freecg", "args": ["mcp"]},"#,
        r#"{"servers": {"freecg": {"type": "stdio", "command": "freecg", "args": ["mcp"],}}}"#,
        r#"{"mcp": {"servers": {"freecg": {"type": "local", "command": ["freecg", "mcp"]}}}}"#,
        "```toml\n[mcp_servers.freecg]\ncommand = \"freecg\"\nargs = [\"mcp\"]\nstartup_timeout_sec = 30\n```",
        "[[mcp_servers]]\nname = \"freecg\"\ntransport = \"stdio\"\ncommand = \"freecg\"\nargs = [\n  \"mcp\",\n]",
        "claude mcp add --scope user freecg -- freecg mcp",
        "codex mcp add freecg -- freecg mcp",
        "freecg mcp",
    ] {
        assert_eq!(short(text), plain, "{text}");
    }
    eq!(short("npx -y @playwright/mcp@1.2.0 --headless"), json!(["playwright", "npx -y @playwright/mcp@1.2.0 --headless", {}]));
    eq!(short("npx -y @modelcontextprotocol/server-memory"), json!(["memory", "npx -y @modelcontextprotocol/server-memory", {}]));
    eq!(short("https://mcp.sentry.dev/mcp"), json!(["sentry", "https://mcp.sentry.dev/mcp", {}]));
    eq!(short(r#"claude mcp add --transport http notion https://mcp.notion.com/mcp --header "Authorization: Bearer x""#), json!(["notion", "https://mcp.notion.com/mcp", { "Authorization": "Bearer x" }]));
    eq!(short("claude mcp add airtable --env AIRTABLE_API_KEY=k -- npx -y airtable-mcp-server"), json!(["airtable", "npx -y airtable-mcp-server", { "AIRTABLE_API_KEY": "k" }]));
    eq!(short("[mcp_servers.docs]\ncommand = \"npx\"\nargs = [\"-y\", \"docs\", \"two words\"]\n[mcp_servers.docs.env]\nKEY = \"v\""), json!(["docs", "npx -y docs 'two words'", { "KEY": "v" }]));
    throws(read(r#"{"mcpServers": {"#), "missing");
    throws(read("two\nlines"), "no MCP server");
}
#[test]
fn an_agent_gets_a_command_as_its_words_and_an_address_with_its_headers() {
    let env = json!({ "K": "v" }).as_object().unwrap().clone();
    eq!(wire("a", "npx -y a 'two words'", &env), json!({ "name": "a", "command": "npx", "args": ["-y", "a", "two words"], "env": [{ "name": "K", "value": "v" }] }));
    eq!(wire("a", "https://a.example/mcp", &Map::new()), json!({ "type": "http", "name": "a", "url": "https://a.example/mcp", "headers": [] }));
}
#[test]
fn a_link_to_a_repository_is_enough_when_it_has_a_plugin_or_a_readme_that_says_how() {
    assert_eq!(repository("https://github.com/getfreecg/freeCG/tree/main/plugin").as_deref(), Some("getfreecg/freeCG"));
    assert_eq!(repository("freecg mcp"), None);
    let hosts = "https://raw.githubusercontent.com/some/graph/HEAD/";
    let sum = format!("sha256:{}", "a".repeat(64));
    let files = [
        (format!("{hosts}.claude-plugin/marketplace.json"), r#"{"plugins":[{"name":"graph","source":"./plugin"}]}"#.to_string()),
        (format!("{hosts}plugin/.claude-plugin/plugin.json"), r#"{"mcpServers":{"graph":{"command":"graph","args":["mcp"]}}}"#.into()),
        (format!("{hosts}plugin/skills/graph/SKILL.md"), "---\nname: graph\ndescription: >-\n  Ask it first,\n  before grep.\nlicense: MIT\n---\n# Graph\n".into()),
        (
            "https://api.github.com/repos/some/graph/releases/latest".into(),
            json!({ "tag_name": "v1.0", "assets": [
                { "name": "graph-1.0-aarch64-linux.tar.gz", "browser_download_url": "https://x/arm" },
                { "name": "graph-1.0-x86_64-linux.tar.gz", "browser_download_url": "https://github.com/some/graph/releases/download/v1.0/graph.tar.gz", "digest": sum }] })
            .to_string(),
        ),
    ];
    let load = move |url: &str| -> Res<Option<String>> { Ok(files.iter().find(|(at, _)| at == url).map(|(_, words)| words.clone())) };
    let found = from_repository("some/graph", &load).unwrap();
    assert_eq!((found.name.as_str(), found.run.as_str(), found.rule.as_str()), ("graph", "graph mcp", "Ask it first, before grep."));
    let install: Value = serde_json::from_str(&found.install).unwrap();
    eq!([&install["program"], &install["version"]], ["graph", "1.0"]);
    matches(&commands(&found.install).unwrap(), "releases/download/v1\\.0/graph\\.tar\\.gz\necho \"a{64} ");
    // It passes through the page, so nothing else may slip in with it.
    for bad in [json!({ "program": "a; rm -rf ~" }), json!({ "url": "https://evil.example/graph.tar.gz" }), json!({ "url": "https://github.com/other/graph/releases/download/v1/graph.tar.gz" }), json!({ "sum": "$(id)" })] {
        throws(commands(&merge(&[&install, &bad]).to_string()), "does not know");
    }
    let readme = |url: &str| -> Res<Option<String>> { Ok(url.ends_with("README.md").then(|| "Add it:\n```json\n{\"mcpServers\": {\"memo\": {\"command\": \"npx\", \"args\": [\"-y\", \"memo\"]}}}\n```\n".into())) };
    let memo = from_repository("some/memo", &readme).unwrap();
    assert_eq!((memo.run.as_str(), memo.install.as_str()), ("npx -y memo", ""));
    throws(from_repository("some/none", &|_| Ok(None)), "does not say how");
}
fn at(version: &'static str) -> impl Fn(&str) -> Res<Option<String>> + Send + Sync {
    move |url| {
        Ok(match url {
            "https://api.github.com/repos/some/graph/releases/latest" => {
                Some(json!({ "tag_name": format!("v{version}"), "assets": [{ "name": "graph-x86_64-linux.tar.gz", "browser_download_url": format!("https://github.com/some/graph/releases/download/v{version}/graph.tar.gz") }] }).to_string())
            }
            "https://registry.npmjs.org/@some/memo/latest" => Some(json!({ "version": version }).to_string()),
            _ => None,
        })
    }
}
#[test]
fn a_newer_version_is_found_at_github_or_npm_and_waits_for_the_leader() {
    let install = json!({ "program": "graph", "version": "2.9.0", "repo": "some/graph", "url": "https://github.com/some/graph/releases/download/v2.9.0/graph.tar.gz", "sum": "" }).to_string();
    let found = newer("graph mcp", &install, &at("2.10.0")).unwrap().unwrap();
    assert_eq!(found.version, "2.10.0");
    matches(&commands(&found.install).unwrap(), r"v2\.10\.0");
    assert_eq!(newer("graph mcp", &install, &at("2.9.0")).unwrap(), None);
    assert_eq!(newer("graph mcp", &install, &at("2.8.1")).unwrap(), None, "never back");
    assert_eq!(newer("npx -y @some/memo@1.2.0 --flag", "", &at("1.3.0")).unwrap().unwrap().run, "npx -y @some/memo@1.3.0 --flag");
    assert_eq!(newer("npx -y @some/memo", "", &at("1.3.0")).unwrap(), None);
    let server = Followed { id: "U-1".into(), run: "graph mcp".into(), install };
    let listed = server.clone();
    let updates = McpUpdates::new(move || vec![listed.clone()], |s| newer(&s.run, &s.install, &at("2.10.0")));
    updates.check();
    assert_eq!(updates.of(&server).unwrap().version, "2.10.0");
    assert_eq!(updates.of(&Followed { install: found.install, ..server.clone() }), None, "it is installed now");
    eq!(updates.looked()["failed"], json!([]));
    let away = McpUpdates::new(move || vec![server.clone()], |_| Err(agent_comms::error::Error::Other("No network.".into())));
    assert!(away.looked().is_null());
    away.check();
    eq!(away.looked()["failed"], json!([{ "id": "U-1", "why": "No network." }]));
}
#[test]
fn freecg_is_set_up_for_vibe_from_the_version_that_can() {
    let install = |version: &str, repo: &str| json!({ "program": "freecg", "version": version, "repo": repo, "url": "", "sum": "" }).to_string();
    let own = "getfreecg/freeCG";
    assert_eq!(set_up_for(&install("3.0.3", own), "vibe"), "freecg setup vibe");
    for (install, agent) in [(install("3.0.2", own), "vibe"), (install("3.1.0", own), "claude"), (install("4.0.0", "some/graph"), "vibe"), (String::new(), "vibe")] {
        assert_eq!(set_up_for(&install, agent), "");
    }
    // The leader can say no, and an update keeps that.
    let no = json!({ "program": "freecg", "version": "3.0.3", "repo": own, "url": "", "sum": "", "vibe": false }).to_string();
    assert_eq!(set_up_for(&no, "vibe"), "");
    let load = |_: &str| -> Res<Option<String>> { Ok(Some(json!({ "tag_name": "v3.1.0", "assets": [{ "name": "freecg-x86_64-linux.tar.gz", "browser_download_url": "https://x" }] }).to_string())) };
    let update = newer("freecg mcp", &no, &load).unwrap().unwrap();
    assert_eq!((update.version.as_str(), set_up_for(&update.install, "vibe")), ("3.1.0", ""));
}
