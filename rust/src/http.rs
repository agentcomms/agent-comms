//! Asking other servers. The TypeScript passes `fetch` along, so that a test can answer in its place, and so does this.

use std::io::Read;
use std::sync::LazyLock;
use std::time::Duration;

pub struct Answer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl Answer {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}
pub type Headers = Vec<(&'static str, String)>;
/// Asks for an address. An error means that nobody answered.
pub type Load = dyn Fn(&str, &Headers, Duration) -> Result<Answer, String> + Send + Sync;
pub type Post = dyn Fn(&str, &Headers, &[u8], Duration) -> Result<Answer, String> + Send + Sync;

/// One for all, because it reads the certificates when it is made.
static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| ureq::Agent::config_builder().http_status_as_error(false).build().into());
fn answer(got: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Answer, String> {
    let mut got = got.map_err(|error| error.to_string())?;
    let headers = got.headers().iter().map(|(key, value)| (key.to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned())).collect();
    let body = got.body_mut().with_config().limit(1 << 30).read_to_vec().map_err(|error| error.to_string())?;
    Ok(Answer { status: got.status().as_u16(), headers, body })
}
pub fn load(url: &str, headers: &Headers, timeout: Duration) -> Result<Answer, String> {
    let mut ask = AGENT.get(url).config().timeout_global(Some(timeout)).build();
    for (key, value) in headers {
        ask = ask.header(*key, value);
    }
    answer(ask.call())
}
pub fn post(url: &str, headers: &Headers, body: &[u8], timeout: Duration) -> Result<Answer, String> {
    send(AGENT.post(url), headers, body, timeout)
}
pub fn put(url: &str, headers: &Headers, body: &[u8], timeout: Duration) -> Result<Answer, String> {
    send(AGENT.put(url), headers, body, timeout)
}
pub fn patch(url: &str, headers: &Headers, body: &[u8], timeout: Duration) -> Result<Answer, String> {
    send(AGENT.patch(url), headers, body, timeout)
}
fn send(ask: ureq::RequestBuilder<ureq::typestate::WithBody>, headers: &Headers, body: &[u8], timeout: Duration) -> Result<Answer, String> {
    let mut ask = ask.config().timeout_global(Some(timeout)).build();
    for (key, value) in headers {
        ask = ask.header(*key, value);
    }
    answer(ask.send(body))
}
/// An answer that is still on its way.
pub struct Flow {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Box<dyn Read + Send>,
}
/// Passes a call on, of any size, and leaves it to the asker to follow a new address: the key belongs to this one only.
pub fn pass(method: &str, url: &str, headers: &Headers, body: Option<&mut dyn Read>) -> Result<Flow, String> {
    let mut ask = ureq::http::Request::builder().method(method).uri(url);
    for (key, value) in headers {
        ask = ask.header(*key, value);
    }
    let wrong = |error: ureq::http::Error| error.to_string();
    let (redirects, connect) = (0, Some(Duration::from_secs(20)));
    let got = match body {
        Some(mut body) => {
            let ask = ask.body(ureq::SendBody::from_reader(&mut body)).map_err(wrong)?;
            AGENT.run(AGENT.configure_request(ask).max_redirects(redirects).max_redirects_will_error(false).timeout_connect(connect).allow_non_standard_methods(true).build())
        }
        None => AGENT.run(AGENT.configure_request(ask.body(()).map_err(wrong)?).max_redirects(redirects).max_redirects_will_error(false).timeout_connect(connect).allow_non_standard_methods(true).build()),
    };
    let got = got.map_err(|error| error.to_string())?;
    let status = got.status().as_u16();
    let headers = got.headers().iter().map(|(key, value)| (key.to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned())).collect();
    Ok(Flow { status, headers, body: Box::new(got.into_body().into_reader()) })
}
/// `encodeURIComponent`
pub fn encode(words: &str) -> String {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b);
    words.bytes().map(|b| if plain(b) { char::from(b).to_string() } else { format!("%{b:02X}") }).collect()
}
/// `decodeURIComponent`. None when it is no such text.
pub fn decode(words: &str) -> Option<String> {
    let (bytes, mut out, mut at) = (words.as_bytes(), Vec::new(), 0);
    while at < bytes.len() {
        if bytes[at] == b'%' {
            out.push(u8::from_str_radix(words.get(at + 1..at + 3)?, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}
