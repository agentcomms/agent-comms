//! What can go wrong: src/error.ts.

use std::fmt;

#[derive(Debug)]
pub enum Error {
    /// A mistake by the caller. Its text is shown to the agent, so it says what to do.
    Board(String),
    /// Anything else. The caller only hears that something went wrong, and the log has the rest.
    Other(String),
}
pub type Res<T> = Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Error::Board(words) | Error::Other(words) => f.write_str(words),
        }
    }
}
impl std::error::Error for Error {}
impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Error::Other(error.to_string())
    }
}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Error::Other(error.to_string())
    }
}
impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Error::Other(error.to_string())
    }
}

/// Refuses with these words, as `throw new BoardError` does.
#[macro_export]
macro_rules! refuse {
    ($($words:tt)*) => { return Err($crate::error::Error::Board(format!($($words)*))) };
}
