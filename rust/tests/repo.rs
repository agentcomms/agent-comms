//! test/repo.test.ts
mod common;
use agent_comms::repo::{Code, Source, board_words, dead_links, push, pushed, start_of, unloaded};
use common::*;
use parking_lot::Mutex;
use std::path::Path;

fn commit(folder: &str, words: &str) -> String {
    git(&["-C", folder, "commit", "-q", "--allow-empty", "-m", words]);
    git(&["-C", folder, "rev-parse", "HEAD"])
}

#[test]
fn a_branch_that_was_not_pushed_or_not_to_its_newest_commit_is_not_handed_in() {
    let root = Folder::new("repo");
    let (remote, work) = (root.join("remote.git").to_string_lossy().into_owned(), root.join("work").to_string_lossy().into_owned());
    git(&["init", "-q", "--bare", &remote]);
    git(&["init", "-q", &work]);
    let first = commit(&work, "one");
    throws(pushed(&remote, "wheels", None), "not in .*board push T-3");
    git(&["-C", &work, "push", "-q", &remote, "HEAD:refs/heads/wheels"]);
    assert_eq!(pushed(&remote, "wheels", Some(&first[..8])).unwrap(), first);
    let second = commit(&work, "two");
    throws(pushed(&remote, "wheels", Some(&second)), "stands at");
    let target = Code { repo: remote.clone(), branch: None, upstream: None };
    git(&["-C", &work, "push", "-q", &remote, &format!("{first}:refs/heads/main")]);
    git(&["--git-dir", &remote, "symbolic-ref", "HEAD", "refs/heads/main"]);
    git(&["-C", &work, "switch", "-q", "-C", "main"]);
    throws(push(&target, Path::new(&work), None), "main branch");
    git(&["-C", &work, "switch", "-q", "-C", "wheels"]);
    eq!(push(&target, Path::new(&work), None).unwrap()["commit"], second);
    assert_eq!(pushed(&remote, "wheels", None).unwrap(), second);
}

#[test]
fn a_goal_is_not_reached_while_its_links_do_not_open() {
    let asked: &'static Mutex<Vec<String>> = Box::leak(Box::default());
    let text = "Open https://me.example/a/, **https://me.example/b/** and https://gone.example. Code: https://github.com/me/private (https://shy.example/x)";
    let dead = dead_links(text, &|link, _, _| {
        asked.lock().push(link.into());
        if link.contains("gone") {
            return Err("no such host".into());
        }
        Ok(answer(if link.ends_with("/b/") { 404 } else if link.contains("shy") { 403 } else { 200 }, ""))
    });
    assert_eq!(dead, ["https://me.example/b/ (404)", "https://gone.example (no answer)"]);
    assert_eq!(asked.lock().len(), 4);
}

#[test]
fn a_light_copy_knows_where_its_work_started_so_a_push_sends_only_what_is_new() {
    let root = Folder::new("light");
    let (remote, work) = (root.join("remote.git").to_string_lossy().into_owned(), root.join("work").to_string_lossy().into_owned());
    git(&["init", "-q", "--bare", "-b", "main", &remote]);
    git(&["--git-dir", &remote, "config", "uploadpack.allowFilter", "true"]);
    git(&["init", "-q", "-b", "main", &work]);
    commit(&work, "one");
    let start = commit(&work, "two");
    git(&["-C", &work, "push", "-q", &remote, "main"]);
    let path = remote.replace('\\', "/");
    let from = format!("file://{}{path}", if path.starts_with('/') { "" } else { "/" });
    for (name, options, expected) in [("full", &[][..], None), ("shallow", &["--depth", "1"], Some(&start)), ("partial", &["--filter=blob:none"], Some(&start))] {
        let copy = root.join(name).to_string_lossy().into_owned();
        git(&[&["clone", "-q"], options, &[&from, &copy]].concat());
        git(&["-C", &copy, "switch", "-q", "-c", "wheels"]);
        commit(&copy, "new");
        commit(&copy, "newer");
        assert_eq!(start_of(Path::new(&copy)).unwrap().as_ref(), expected, "{name}");
    }
}

#[test]
fn finds_what_speaks_of_the_board_in_what_an_agent_adds() {
    let diff = ["--- a/app.js", "+++ b/app.js", "@@ -1 +1,3 @@", "-// T-1 old", "+// T-25 repair: show ingredients", "+const model = 'GT-40';", "+// asked on agent-comms"].join("\n");
    assert_eq!(board_words(&diff), ["app.js: // T-25 repair: show ingredients", "app.js: // asked on agent-comms"]);
}

#[test]
fn a_new_part_that_no_page_loads_is_found_before_it_is_handed_in() {
    let files = [
        ("game/index.html", r#"<link href="style.css?v=2"><script src="js/app.js"></script>"#),
        ("game/js/app.js", "import \"./car\"; play(\"weather\"); // (js/weather.js) comes later\nimport(`./level.mjs`);"),
        ("game/js/weather.js", r#"export const name = "weather.js";"#),
        ("server/main.js", ""),
        ("other/index.html", r#"<script src="js/rain.js"></script>"#),
    ];
    let files = files.map(|(path, text)| Source { path: path.into(), text: text.into() });
    let added = ["game/js/weather.js", "game/js/app.js", "game/js/car.js", "game/js/level.mjs", "game/style.css", "game/js/rain.js", "game/test/x.js", "game/vite.config.js", "game/README.md", "server/main.js", ""];
    assert_eq!(unloaded(&added, &files), ["game/js/weather.js", "game/js/rain.js"]);
}
