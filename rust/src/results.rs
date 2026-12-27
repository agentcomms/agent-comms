//! Shows what the agents built: src/results.ts.

use crate::error::{Error, Res};
use crate::exec;
use crate::http::{Load, decode, encode};
use crate::js::{cut, trim};
use crate::leaks::on_github;
use crate::{re, refuse};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Method, Request, Response, Server};

const TYPES: [(&str, &str); 22] = [
    ("html", "text/html"), ("js", "text/javascript"), ("mjs", "text/javascript"), ("css", "text/css"), ("json", "application/json"), ("webmanifest", "application/manifest+json"),
    ("svg", "image/svg+xml"), ("png", "image/png"), ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("gif", "image/gif"), ("webp", "image/webp"), ("ico", "image/x-icon"),
    ("mp3", "audio/mpeg"), ("ogg", "audio/ogg"), ("wav", "audio/wav"), ("mp4", "video/mp4"), ("wasm", "application/wasm"), ("glb", "model/gltf-binary"), ("woff2", "font/woff2"), ("txt", "text/plain"), ("md", "text/plain"),
];
/// Where a finished page stands in a repository, the likeliest place first.
const PLACES: [&str; 5] = ["", "dist", "build", "public", "docs"];

pub fn header(key: &str, value: &str) -> Header {
    Header::from_bytes(key, value).unwrap_or_else(|()| Header::from_bytes("x-left-out", key).expect("a plain header"))
}

/// The page that opens, as a path in the folder. A repository that holds several things has a folder for each, so `product` is looked at first, and without a page at the top the only one in a folder.
/// A page that must be built first would stay empty, so that is said.
pub fn start_page(folder: &Path, product: &str) -> Res<String> {
    let pages = |base: &str| -> Vec<String> { PLACES.iter().map(|place| [base, place, "index.html"].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("/")).filter(|path| folder.join(path).exists()).collect() };
    let mut at = if product.is_empty() { vec![] } else { pages(product) };
    at.extend(pages(""));
    if at.is_empty() {
        let mut each = Vec::new();
        for one in fs::read_dir(folder)? {
            let one = one?;
            let name = one.file_name().to_string_lossy().into_owned();
            if one.file_type()?.is_dir() && !name.starts_with('.') {
                each.push(pages(&name));
            }
        }
        each.retain(|found| !found.is_empty());
        if each.len() == 1 {
            at = each.remove(0);
        }
    }
    for path in &at {
        let words = String::from_utf8_lossy(&fs::read(folder.join(path))?).into_owned();
        if !re!(r#"(?i)<script[^>]+src=["'][^"']+\.(?:tsx?|jsx)["']"#).is_match(&words) {
            return Ok(path.clone());
        }
    }
    if !at.is_empty() {
        refuse!("This page must be built before it opens, so the board cannot show it. How to open it stands in its report.");
    }
    refuse!("There is no index.html, so this is nothing that opens in a browser by itself. How to open it stands in its report.")
}

/// Where it is what the agents built.
pub enum Made<'a> {
    /// A repository and a branch of it.
    Repository(&'a str, Option<&'a str>),
    /// Shared on the board: each path with its content.
    Files(Vec<(String, Vec<u8>)>),
}
type Shown = Arc<Mutex<HashMap<String, PathBuf>>>;
/// Gets what the agents built and shows it, so that it can be tried without publishing it or knowing Git.
pub struct Results {
    shown: Shown,
    server: Mutex<Option<Arc<Server>>>,
    home: PathBuf,
    load: Box<Load>,
}
impl Results {
    pub fn new(home: PathBuf, load: Box<Load>) -> Self {
        // They are only copies, and nobody looks at the ones from before.
        let _ = fs::remove_dir_all(&home);
        Results { shown: Shown::default(), server: Mutex::new(None), home, load }
    }

    /// Gives the address of the page. `keys` are tried one after another, because each may see other repositories.
    pub fn open(&self, id: &str, made: Made, keys: &dyn Fn() -> Vec<String>, product: &str) -> Res<String> {
        let address = match &made {
            Made::Repository(repo, branch) => {
                let Some(name) = on_github(repo) else { refuse!("The board can only open what is on GitHub.") };
                let branch = branch.map(|branch| format!("/{}", branch.split('/').map(encode).collect::<Vec<_>>().join("/"))).unwrap_or_default();
                format!("https://api.github.com/repos/{name}/tarball{branch}")
            }
            Made::Files(_) => String::new(),
        };
        let host = id.to_lowercase();
        if !re!(r"^t-\d+$").is_match(&host) {
            refuse!("There is no such task.");
        }
        let folder = self.home.join(format!("{host}-{}", SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |at| at.as_millis())));
        fs::create_dir_all(&folder)?;
        let there = match made {
            Made::Repository(..) => self.fetch(&address, keys, &folder),
            Made::Files(files) => files.iter().try_for_each(|(path, content)| {
                let file = folder.join(path);
                fs::create_dir_all(file.parent().unwrap_or(&folder))?;
                Ok(fs::write(file, content)?)
            }),
        };
        let made = there.and_then(|()| start_page(&folder, product)).and_then(|page| Ok((page, self.port()?)));
        match made {
            Ok((page, port)) => {
                if let Some(old) = self.shown.lock().insert(host.clone(), folder) {
                    let _ = fs::remove_dir_all(old);
                }
                // Each has an address of its own, away from the board: the page is no part of it, and cannot act for the leader.
                Ok(format!("http://{host}.localhost:{port}/{page}"))
            }
            Err(error) => {
                let _ = fs::remove_dir_all(folder);
                Err(error)
            }
        }
    }
    fn fetch(&self, address: &str, keys: &dyn Fn() -> Vec<String>, folder: &Path) -> Res<()> {
        let ask = |key: Option<&str>| {
            let mut headers = vec![("accept", "application/vnd.github+json".to_string()), ("user-agent", "agent-comms".into())];
            headers.extend(key.map(|key| ("authorization", format!("Bearer {key}"))));
            (self.load)(address, &headers, Duration::from_secs(120)).map_err(Error::Other)
        };
        let mut answer = ask(None)?;
        if !answer.ok() {
            for key in keys() {
                answer = ask(Some(&key))?;
                if answer.ok() {
                    break;
                }
            }
        }
        if !answer.ok() {
            if [401, 403, 404].contains(&answer.status) {
                refuse!("GitHub does not show this branch. Is there a GitHub key that may read the repository?");
            }
            refuse!("GitHub answered {}. Try again in a moment.", answer.status);
        }
        let tar = if cfg!(windows) { format!("{}\\System32\\tar.exe", std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())) } else { "tar".into() };
        let mut command = exec::command(&tar);
        command.args(["-xzf", "-", "-C"]).arg(folder).arg("--strip-components=1");
        let done = exec::run(command, Some(&answer.body), Duration::from_secs(300));
        // A link that Windows cannot make is no reason to show nothing.
        if fs::read_dir(folder)?.next().is_none() {
            let words = done.err().map(|failed| failed.stderr).unwrap_or_default();
            refuse!("What GitHub sent could not be unpacked. {}", cut(trim(&words), 200));
        }
        Ok(())
    }
    fn port(&self) -> Res<u16> {
        let mut server = self.server.lock();
        if server.is_none() {
            let made = Arc::new(Server::http("127.0.0.1:0").map_err(|error| Error::Other(error.to_string()))?);
            let (listener, shown) = (made.clone(), self.shown.clone());
            thread::spawn(move || {
                while let Ok(request) = listener.recv() {
                    let shown = shown.clone();
                    thread::spawn(move || answer(&shown, request));
                }
            });
            *server = Some(made);
        }
        Ok(server.as_ref().and_then(|server| server.server_addr().to_ip()).map_or(0, |at| at.port()))
    }
    pub fn close(&self) {
        if let Some(server) = self.server.lock().take() {
            server.unblock();
        }
        let _ = fs::remove_dir_all(&self.home);
    }
}
fn answer(shown: &Shown, request: Request) {
    let host = request.headers().iter().find(|header| header.field.equiv("host")).map(|header| header.value.to_string()).unwrap_or_default();
    let folder = re!(r"^(t-\d+)\.localhost:\d+$").captures(&host).and_then(|found| shown.lock().get(&found[1]).cloned());
    let look = |folder: &Path| -> Option<(Vec<u8>, &'static str)> {
        let root = folder.canonicalize().ok()?;
        let path = decode(url::Url::parse("http://x").ok()?.join(request.url()).ok()?.path())?;
        let path = if path.ends_with('/') { format!("{path}index.html") } else { path };
        // A link in the repository may point at any file of this PC.
        let file = folder.join(path.trim_start_matches(['/', '\\'])).canonicalize().ok()?;
        if !file.starts_with(&root) || file == root {
            return None;
        }
        let kind = file.extension().map(|ext| ext.to_string_lossy().to_lowercase()).and_then(|ext| TYPES.iter().find(|(known, _)| *known == ext)).map_or("application/octet-stream", |(_, kind)| kind);
        Some((fs::read(file).ok()?, kind))
    };
    let text = |status: u16, words: &str| (status, words.as_bytes().to_vec(), "text/plain");
    let (status, body, kind) = match folder {
        None => text(404, "This is not open any more. Press \"Playtest it\" on the board again."),
        Some(_) if !matches!(request.method(), Method::Get | Method::Head) => text(405, "This only shows files."),
        Some(folder) => look(&folder).map_or_else(|| text(404, "Not found."), |(body, kind)| (200, body, kind)),
    };
    let kind = if kind.starts_with("text/") { format!("{kind}; charset=utf-8") } else { kind.into() };
    let answer = Response::from_data(body).with_status_code(status).with_header(header("content-type", &kind)).with_header(header("cache-control", "no-store")).with_header(header("x-content-type-options", "nosniff"));
    let _ = request.respond(answer);
}
