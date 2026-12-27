//! test/look.test.ts, as far as it counts
mod common;
use agent_comms::look::{count_looks, end_looks, one_more};
use common::*;

#[test]
fn a_developer_hears_when_a_page_was_looked_at_often_enough_and_plays_it_no_more_by_script() {
    let folder = Folder::new("look");
    let file = folder.join("deep/looks.json");
    let look = |script: bool| one_more(script, &file).unwrap();
    assert_eq!(look(true), None, "a reviewer is not counted");
    count_looks("T-3", true, &file).unwrap();
    for _ in 0..14 {
        assert_eq!(look(true), None);
    }
    count_looks("T-3", false, &file).unwrap();
    matches(&look(true).unwrap(), "15 times for T-3.*submit T-3");
    for _ in 0..15 {
        look(true);
    }
    throws(one_more(true, &file), "no more scripts.*submit T-3");
    // A picture is always possible.
    matches(&look(false).unwrap(), "31 times");
    count_looks("T-4", false, &file).unwrap();
    assert_eq!(look(true), None, "another task begins again");
    end_looks(&file).unwrap();
    end_looks(&file).unwrap();
    assert_eq!(look(true), None);
}
