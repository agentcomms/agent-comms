//! test/look.test.ts, as far as it counts
mod common;
use agent_comms::look::{count_looks, count_review, end_looks, keep_limits, looked, one_more, overtime};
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

#[test]
fn long_work_on_one_task_is_told_now_and_then_and_a_break_does_not_count() {
    let folder = Folder::new("look-long");
    let file = folder.join("looks.json");
    let minute = 60_000;
    assert_eq!(overtime(0, &file).unwrap(), None);
    count_looks("T-3", true, &file).unwrap();
    let start = agent_comms::away::now();
    let after = |minutes: i64| overtime(start + minutes * minute, &file).unwrap();
    assert_eq!(after(10), None);
    assert_eq!(after(19), None);
    matches(&after(21).unwrap(), "work on T-3 for 2[01] minutes.*hand it in");
    assert_eq!(after(25), None, "not with every command");
    one_more(false, &file).unwrap();
    assert_eq!(looked("T-3", &file), Some(1));
    assert_eq!(looked("T-4", &file), None);
    matches(&after(32).unwrap(), "3[12] minutes");
    // It was away for a night.
    matches(&after(632).unwrap(), "3[12] minutes");
    count_looks("T-4", true, &file).unwrap();
    assert_eq!(overtime(start + minute, &file).unwrap(), None);
    count_review(&json!({ "id": "T-5", "your_review": "this change" }), &file).unwrap();
    assert_eq!(after(12), None);
    matches(&after(24).unwrap(), "review T-5 for 2[34] minutes.*reject T-5");
}

#[test]
fn what_the_leader_chose_goes_before_the_usual_limits() {
    let folder = Folder::new("look-limits");
    let file = folder.join("looks.json");
    let look = || one_more(true, &file).unwrap();
    let review = |limits| count_review(&json!({ "id": "T-3", "your_review": "this change", "limits": limits }), &file).unwrap();
    review(json!({ "review_looks": "2", "long_work": "10" }));
    assert_eq!(look(), None);
    matches(&look().unwrap(), "2 times for the review");
    let after = |minutes: i64| overtime(agent_comms::away::now() + minutes * 60_000, &file).unwrap();
    matches(&after(11).unwrap(), "You review T-3");
    assert_eq!(after(14), None);
    matches(&after(17).unwrap(), "You review T-3");
    // A new choice counts from the next time the task is read, and the count goes on.
    review(json!({ "review_looks": "none", "long_work": "never" }));
    for _ in 0..40 {
        assert_eq!(look(), None);
    }
    assert_eq!(after(25), None);
    assert_eq!(looked("T-3", &file), Some(42));
    review(json!(null));
    matches(&look().unwrap(), "43 times");
    count_looks("T-4", true, &file).unwrap();
    keep_limits(&json!({ "id": "T-4", "limits": { "dev_looks": "5" } }), &file).unwrap();
    for _ in 0..4 {
        assert_eq!(look(), None);
    }
    for _ in 0..6 {
        matches(&look().unwrap(), "submit T-4");
    }
    throws(one_more(true, &file), "no more scripts");
}
