//! test/look.test.ts, as far as it counts
mod common;
use agent_comms::look::{count_looks, count_review, end_looks, one_more};
use common::*;
use serde_json::json;

#[test]
fn a_developer_hears_when_a_page_was_looked_at_often_enough_and_plays_it_no_more_by_script() {
    let folder = Folder::new("look");
    let file = folder.join("deep/looks.json");
    let look = |script: bool| one_more(script, &file).unwrap();
    assert_eq!(look(true), None, "nobody without a task is counted");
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

#[test]
fn a_reviewer_hears_after_five_looks_to_decide_and_one_who_uses_the_whole_does_not() {
    let folder = Folder::new("look-review");
    let file = folder.join("looks.json");
    let look = || one_more(true, &file).unwrap();
    let part = json!({ "id": "T-3", "your_review": "this change" });
    count_review(&part, &file).unwrap();
    for _ in 0..3 {
        assert_eq!(look(), None);
    }
    // To read the task again does not begin again.
    count_review(&part, &file).unwrap();
    assert_eq!(look(), None);
    matches(&look().unwrap(), "5 times for the review of T-3.*approve T-3.*did not try");
    // Nothing is refused: it may want to see its own repair.
    for _ in 0..40 {
        look();
    }
    matches(&look().unwrap(), "46 times");
    count_review(&json!({ "id": "T-4", "your_review": "the whole" }), &file).unwrap();
    for _ in 0..20 {
        assert_eq!(look(), None);
    }
    // Reading the task of somebody else counts nothing, and leaves an own count alone.
    count_looks("T-5", true, &file).unwrap();
    count_review(&json!({ "id": "T-3" }), &file).unwrap();
    for _ in 0..14 {
        assert_eq!(look(), None);
    }
    matches(&look().unwrap(), "submit T-5");
}
