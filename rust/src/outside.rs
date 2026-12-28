//! What others write on GitHub, and how the agents get to see it: always quoted, and with who wrote it.

use crate::js::{cut, trim};
use crate::re;

/// Stands under everything that an agent writes on GitHub. Agents use the account of the leader, and this tells them apart.
const MARK: &str = "<!-- agent-comms -->";
const MOST: usize = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Voice {
    /// The account of the leader.
    Leader,
    /// Belongs to the project on GitHub. Still somebody that the leader did not choose.
    Maintainer,
    Stranger,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Deed {
    Issue,
    Pull,
    Comment,
    Changes,
}
impl Deed {
    const ALL: [(Deed, &str); 4] = [(Deed::Issue, "issue"), (Deed::Pull, "pull"), (Deed::Comment, "comment"), (Deed::Changes, "changes")];
    pub fn name(self) -> &'static str {
        Self::ALL.iter().find(|(deed, _)| *deed == self).map_or("", |(_, name)| name)
    }
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.iter().find(|(_, known)| *known == name).map(|(deed, _)| *deed)
    }
}
/// One thing that somebody said on GitHub.
#[derive(Clone, Debug, PartialEq)]
pub struct Said {
    pub link: String,
    pub deed: Deed,
    pub author: String,
    pub voice: Voice,
    pub title: String,
    pub text: String,
}
impl Said {
    /// The issue or pull request that it stands under.
    pub fn on(&self) -> &str {
        self.link.split('#').next().unwrap_or("")
    }
    pub fn opens(&self) -> bool {
        matches!(self.deed, Deed::Issue | Deed::Pull)
    }
    /// Who said it, and the words as a quote. No line of it can pass for the board's own.
    pub fn quote(&self) -> String {
        let did = match self.deed {
            Deed::Issue => "opened an issue",
            Deed::Pull => "opened a pull request",
            Deed::Comment => "wrote a comment",
            Deed::Changes => "asks for changes",
        };
        let who = match self.voice {
            Voice::Leader => "The leader's GitHub account".to_string(),
            Voice::Maintainer => format!("FROM OUTSIDE, not from the leader: {}, a maintainer there,", self.author),
            Voice::Stranger => format!("FROM OUTSIDE, not from the leader: {}", self.author),
        };
        let words = [self.title.as_str(), self.text.as_str()].into_iter().filter(|words| !words.is_empty()).collect::<Vec<_>>().join("\n");
        format!("{who} {did}: {}\n{}", self.link, quoted(&words))
    }
}

pub fn quoted(words: &str) -> String {
    if words.is_empty() { "> (no text)".into() } else { words.lines().map(|line| format!("> {line}")).collect::<Vec<_>>().join("\n") }
}
/// Takes out what a person does not see on GitHub, but an agent would read, and says so.
pub fn clean(words: &str) -> String {
    let words = words.replace("\r\n", "\n").replace(['\r', '\u{2028}', '\u{2029}', '\u{85}', '\u{b}', '\u{c}'], "\n");
    let shown = re!(r"(?s)<!--.*?(?:-->|$)").replace_all(&words, "(hidden text was here)");
    let shown: String = shown.chars().filter(|&c| !unseen(c)).collect();
    let shown = trim(&shown);
    if shown.chars().count() > MOST { format!("{}\n(cut here, it goes on on GitHub)", cut(shown, MOST)) } else { shown.into() }
}
pub fn one_line(words: &str) -> String {
    let words = clean(words).split_whitespace().collect::<Vec<_>>().join(" ");
    if words.is_empty() { "(no title)".into() } else { cut(&words, 180).into() }
}
fn unseen(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t')
        || matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e0fff}')
}
pub fn signed(words: &str, name: &str) -> String {
    format!("{words}\n\n_{name}, an AI agent_\n{MARK}")
}
pub fn is_signed(words: &str) -> bool {
    trim(words).ends_with(MARK)
}
