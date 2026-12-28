//! What JavaScript does by itself, for the parts where the TypeScript counts on it.

use regex::Regex;
use serde_json::Value;

/// Reads the fields of an input as the TypeScript does. A field that is missing is `undefined` there, and null is something else.
pub trait Fields {
    /// `input.key`, with null for a missing one.
    fn at(&self, key: &str) -> &Value;
    /// `input.key !== undefined`
    fn has(&self, key: &str) -> bool;
    /// `String(input.key)`
    fn string(&self, key: &str) -> String;
    /// `String(input.key ?? "")`
    fn words(&self, key: &str) -> String;
    /// `if (input.key)`
    fn truthy(&self, key: &str) -> bool;
    /// `Number(input.key)`
    fn number(&self, key: &str) -> f64;
}
impl Fields for Value {
    fn at(&self, key: &str) -> &Value {
        self.get(key).unwrap_or(&Value::Null)
    }
    fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }
    fn string(&self, key: &str) -> String {
        self.get(key).map_or_else(|| "undefined".into(), string)
    }
    fn words(&self, key: &str) -> String {
        match self.at(key) {
            Value::Null => String::new(),
            value => string(value),
        }
    }
    fn truthy(&self, key: &str) -> bool {
        truthy(self.at(key))
    }
    fn number(&self, key: &str) -> f64 {
        self.get(key).map_or(f64::NAN, number)
    }
}

/// `String(value)`
pub fn string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(on) => on.to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if !n.is_i64() && !n.is_u64() => number_words(f),
            _ => n.to_string(),
        },
        Value::String(words) => words.clone(),
        Value::Array(all) => all.iter().map(|one| if one.is_null() { String::new() } else { string(one) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
/// A number as JavaScript writes it: 5, not 5.0.
pub fn number_words(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else {
        value.to_string()
    }
}
/// `Number(value)`
pub fn number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(on) => f64::from(u8::from(*on)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(words) => {
            let words = trim(words);
            // Rust also reads "inf" and "nan".
            if words.is_empty() { 0.0 } else if words.chars().any(|c| !matches!(c, '0'..='9' | '.' | '-' | '+' | 'e' | 'E')) { f64::NAN } else { words.parse().unwrap_or(f64::NAN) }
        }
        // `Number([])` is 0, by way of its words.
        Value::Array(_) => number(&Value::String(string(value))),
        Value::Object(_) => f64::NAN,
    }
}
/// A whole number as JSON has it, so that 5 does not become 5.0.
pub fn json_number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 { Value::from(value as i64) } else { Value::from(value) }
}
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(on) => *on,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(words) => !words.is_empty(),
        _ => true,
    }
}

fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}
pub fn trim(words: &str) -> &str {
    words.trim_matches(space)
}
pub fn trim_end(words: &str) -> &str {
    words.trim_end_matches(space)
}
/// `words.length`: in units of UTF-16.
pub fn len(words: &str) -> usize {
    words.chars().map(char::len_utf16).sum()
}
/// `words.slice(from, to)`, for positions from the start. A character that would be cut in two is left out.
pub fn slice(words: &str, from: usize, to: usize) -> &str {
    let (mut at, mut first, mut last) = (0, None, words.len());
    for (byte, c) in words.char_indices() {
        if first.is_none() && at >= from {
            first = Some(byte);
        }
        if at + c.len_utf16() > to {
            last = byte;
            break;
        }
        at += c.len_utf16();
    }
    let first = first.unwrap_or(words.len());
    if first >= last { "" } else { &words[first..last] }
}
/// `words.slice(0, max)`
pub fn cut(words: &str, max: usize) -> &str {
    slice(words, 0, max)
}

/// `new Date(at).toISOString()`
pub fn iso(at: i64) -> String {
    let (days, rest) = (at.div_euclid(86_400_000), at.rem_euclid(86_400_000));
    // From days to a date: Howard Hinnant, "chrono-compatible low-level date algorithms".
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}
/// A pattern that is read once.
#[macro_export]
macro_rules! re {
    ($words:literal) => {{
        static ONE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::js::pattern($words));
        &*ONE
    }};
}

/// `Date.parse(words)` for the dates that services send, such as 2027-01-25T00:00:00Z. One without a zone counts as UTC.
pub fn parse_date(words: &str) -> Option<i64> {
    let found = re!(r"^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(?:Z|([+-])(\d\d):?(\d\d))?)?$").captures(words)?;
    let n = |at: usize| found.get(at).map_or(0, |part| part.as_str().parse::<i64>().unwrap_or(0));
    let (month, day) = (n(2), n(3));
    if !(1..=12).contains(&month) || day < 1 || n(4) > 24 || n(5) > 59 || n(6) > 59 {
        return None;
    }
    let start = month_start(n(1), month);
    let date = start + (day - 1) * 86_400_000;
    if date >= month_start(n(1), month + 1) {
        return None;
    }
    let thousandths = found.get(7).map_or(0, |part| format!("{:0<3.3}", part.as_str()).parse().unwrap_or(0));
    let zone = (n(9) * 60 + n(10)) * if found.get(8).is_some_and(|sign| sign.as_str() == "-") { -1 } else { 1 };
    Some(date + ((n(4) * 60 + n(5) - zone) * 60 + n(6)) * 1000 + thousandths)
}
/// The first moment of a month. Months count from 1, and 13 is January of the next year.
pub fn month_start(year: i64, month: i64) -> i64 {
    let (year, month) = (year + (month - 1).div_euclid(12), (month - 1).rem_euclid(12) + 1);
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5;
    (era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468) * 86_400_000
}

/// A pattern that means what it means in JavaScript, where \w, \d and \b know only plain letters.
pub fn pattern(words: &str) -> Regex {
    let mut out = String::new();
    let mut all = words.chars();
    while let Some(c) = all.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match all.next().unwrap() {
            'w' => out.push_str("[0-9A-Za-z_]"),
            'W' => out.push_str("[^0-9A-Za-z_]"),
            'd' => out.push_str("[0-9]"),
            'b' => out.push_str(r"(?-u:\b)"),
            's' => out.push_str(r"[\s\x{FEFF}]"),
            other => out.extend(['\\', other]),
        }
    }
    Regex::new(&out).unwrap()
}
/// Like `filter`, for a test that can fail.
pub fn keep<T>(all: Vec<T>, mut test: impl FnMut(&T) -> crate::error::Res<bool>) -> crate::error::Res<Vec<T>> {
    let mut kept = Vec::new();
    for one in all {
        if test(&one)? {
            kept.push(one);
        }
    }
    Ok(kept)
}
/// Each thing once, in the order in which it came first.
pub fn unique<T: PartialEq>(all: impl IntoIterator<Item = T>) -> Vec<T> {
    let mut found = Vec::new();
    for one in all {
        if !found.contains(&one) {
            found.push(one);
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn values_become_words_and_numbers_as_in_javascript() {
        let input = json!({ "none": null, "n": 5.0, "list": ["a", null, 2], "on": true });
        assert_eq!([input.string("x"), input.string("none"), input.string("n"), input.string("list"), input.words("x"), input.string("on")], ["undefined", "null", "5", "a,,2", "", "true"]);
        assert!(input.number("x").is_nan() && number(&json!(" 12 ")) == 12.0 && number(&json!("inf")).is_nan());
    }
    #[test]
    fn lengths_and_dates_are_those_of_javascript() {
        assert_eq!((len("a\u{1f600}b"), slice("a\u{1f600}bc", 1, 4), cut("abc", 9), slice("abc", 2, 2)), (4, "\u{1f600}b", "abc", ""));
        assert_eq!([iso(0), iso(1_000_000_000_000), iso(951_782_400_000)], ["1970-01-01T00:00:00.000Z", "2001-09-09T01:46:40.000Z", "2000-02-29T00:00:00.000Z"]);
        assert_eq!([month_start(2001, 9), month_start(2001, 13)].map(iso), ["2001-09-01T00:00:00.000Z", "2002-01-01T00:00:00.000Z"]);
        assert_eq!(["2001-09-09T01:46:40Z", "2001-09-09T03:46:40.0009+02:00", "2001-02-29T00:00:00Z", "soon"].map(parse_date), [Some(1_000_000_000_000), Some(1_000_000_000_000), None, None]);
        assert_eq!(["2000-02-29", "2001-09-09T01:46:40.25Z"].map(parse_date), [Some(951_782_400_000), Some(1_000_000_000_250)]);
    }
    #[test]
    fn a_pattern_knows_only_plain_letters() {
        assert!(re!(r"^[\w.-]+$").is_match("a-b.c") && !re!(r"^\w$").is_match("é") && re!(r"é\b|\bx").is_match("éx"));
    }
}
