//! test/results.test.ts
mod common;
use agent_comms::exec;
use agent_comms::results::{Made, Results, start_page};
use common::*;
use parking_lot::Mutex;
use std::fs;
use std::sync::Arc;
use std::time::Duration;

#[test]
fn what_the_agents_built_opens_from_its_branch_and_nothing_else_does() {
    let place = Folder::new("results");
    fs::create_dir_all(place.join("repo/js")).unwrap();
    fs::write(place.join("repo/index.html"), "<h1>Bricks</h1>").unwrap();
    fs::write(place.join("repo/js/car.js"), "go()").unwrap();
    fs::write(place.join("secret.txt"), "secret").unwrap();
    let mut tar = exec::command("tar");
    tar.args(["-czf", "repo.tgz", "repo"]).current_dir(&*place);
    exec::run(tar, None, Duration::from_secs(60)).unwrap();
    let packed = fs::read(place.join("repo.tgz")).unwrap();
    let asked: Arc<Mutex<Vec<(String, Option<String>)>>> = Arc::default();
    let note = asked.clone();
    let results = Results::new(
        place.join("results"),
        Box::new(move |address, headers, _| {
            let key = key_of(headers, "authorization");
            note.lock().push((address.into(), key.clone()));
            Ok(if key.as_deref() == Some("Bearer good") { answer(200, packed.clone()) } else { answer(404, "") })
        }),
    );
    let repo = "https://github.com/me/game";
    throws(results.open("T-1", Made::Repository(repo, Some("main")), &|| vec!["bad".into()], ""), "GitHub does not show this branch");
    let url = results.open("T-1", Made::Repository(repo, Some("brick/racer")), &|| vec!["bad".into(), "good".into(), "later".into()], "").unwrap();
    matches(&url, r"^http://t-1\.localhost:\d+/index\.html$");
    let address = "https://api.github.com/repos/me/game/tarball/brick/racer";
    let asked = asked.lock().clone();
    eq!(asked[asked.len() - 3..], [(address, None), (address, Some("Bearer bad")), (address, Some("Bearer good"))]);
    let host = url.trim_start_matches("http://").split('/').next().unwrap().to_string();
    let port: u16 = host.split(':').nth(1).unwrap().parse().unwrap();
    assert_eq!(ask(port, "/index.html", &host).2, "<h1>Bricks</h1>");
    matches(&ask(port, "/js/car.js", &host).1, "^text/javascript");
    for path in ["/../../secret.txt", "/..%2f..%2fsecret.txt", "/..%5c..%5csecret.txt", "/nothing"] {
        assert_eq!(ask(port, path, &host).0, 404, "{path}");
    }
    for host in ["localhost", "127.0.0.1", "t-2.localhost", "evil.example"] {
        assert_eq!(ask(port, "/index.html", &format!("{host}:{port}")).0, 404, "{host}");
    }
    throws(results.open("T-1", Made::Repository("https://gitlab.com/me/game", None), &Vec::new, ""), "only open what is on GitHub");
    // Without GitHub, it is what they share on the board.
    let url = results.open("T-2", Made::Files(vec![("game/index.html".into(), b"<h1>Boat</h1>".to_vec()), ("game/js/boat.js".into(), b"row()".to_vec())]), &Vec::new, "").unwrap();
    let host = url.trim_start_matches("http://").split('/').next().unwrap().to_string();
    matches(&url, "/game/index.html$");
    assert_eq!(ask(port, "/game/js/boat.js", &host).2, "row()");
    results.close();
}

#[test]
fn a_page_that_must_be_built_first_is_not_shown_empty() {
    let folder = Folder::new("start");
    throws(start_page(&folder, ""), r"no index\.html");
    fs::write(folder.join("index.html"), r#"<script type="module" src="/src/main.tsx"></script>"#).unwrap();
    throws(start_page(&folder, ""), "must be built");
    fs::create_dir(folder.join("dist")).unwrap();
    fs::write(folder.join("dist/index.html"), r#"<script src="a.js"></script>"#).unwrap();
    assert_eq!(start_page(&folder, "").unwrap(), "dist/index.html");
    let several = folder.join("several");
    for name in ["golf", "race"] {
        fs::create_dir_all(several.join(name)).unwrap();
        fs::write(several.join(name).join("index.html"), "").unwrap();
    }
    assert_eq!(start_page(&several, "race").unwrap(), "race/index.html");
    // Nobody knows which one.
    throws(start_page(&several, ""), r"no index\.html");
    fs::remove_dir_all(several.join("golf")).unwrap();
    assert_eq!(start_page(&several, "other").unwrap(), "race/index.html");
}
