//! Which path patterns can touch the same file: src/paths.ts.

/// The fixed folder or file at the start of a path pattern: "src/api/**" gives "src/api".
fn root(pattern: &str) -> String {
    let pattern = pattern.replace('\\', "/").to_lowercase();
    pattern.split('/').filter(|p| !p.is_empty() && *p != ".").take_while(|p| !p.contains(['*', '?', '[', '{'])).collect::<Vec<_>>().join("/")
}

/// Whether two path patterns can touch the same file. It errs towards yes.
pub fn overlaps(a: &str, b: &str) -> bool {
    let (x, y) = (root(a), root(b));
    x == y || x.is_empty() || y.is_empty() || x.starts_with(&format!("{y}/")) || y.starts_with(&format!("{x}/"))
}
