//! test/vm-design.test.ts
mod common;
use agent_comms::vm_design::{Design, Limits, design, free_number, standard};
use common::throws;
use serde_json::json;

const MOST: Limits = Limits { processors: 8, memory: 32, disk: 500, free: 20, total: 64 };
#[test]
fn a_design_stays_within_what_the_pc_has() {
    eq!(design(&json!({}), &standard(), &MOST).unwrap(), standard());
    assert_eq!(design(&json!({ "processors": 8, "memory": 32 }), &standard(), &MOST).unwrap().memory, 32);
    for bad in [json!({ "processors": 9 }), json!({ "processors": 0 }), json!({ "memory": 1.5 }), json!({ "memory": 64 }), json!({ "disk": 40 }), json!({ "disk": "x" })] {
        throws(design(&bad, &standard(), &MOST), "Give the VM");
    }
    throws(design(&json!({ "disk": 60 }), &Design { disk: 100, ..standard() }, &MOST), "100 to 500");
}
#[test]
fn a_program_is_only_ever_the_name_of_a_package() {
    eq!(design(&json!({ "programs": ["docker", "ffmpeg", "docker"] }), &standard(), &MOST).unwrap().programs, ["docker", "ffmpeg"]);
    for bad in ["a; rm -rf /", "$(id)", "-y", "../x", "A b"] {
        throws(design(&json!({ "programs": [bad] }), &standard(), &MOST), "not the name");
    }
}
#[test]
fn a_vm_has_one_version_of_python_from_the_list() {
    eq!(design(&json!({ "programs": ["docker", "python:3.13"] }), &standard(), &MOST).unwrap().programs, ["docker", "python:3.13"]);
    for bad in ["python:2.7", "python:3x13", "python:3.13; ls"] {
        throws(design(&json!({ "programs": [bad] }), &standard(), &MOST), "versions of Python");
    }
    throws(design(&json!({ "programs": ["python:3.13", "python:3.11"] }), &standard(), &MOST), "one version");
    throws(design(&json!({ "programs": ["pip:numpy"] }), &standard(), &MOST), "not the name");
}
#[test]
fn a_new_vm_gets_the_first_free_number_from_where_this_board_starts() {
    let free = |used: &[&str], first: i64| free_number(&used.iter().map(|one| one.to_string()).collect::<Vec<_>>(), Some(first));
    assert_eq!(free(&[], 11).unwrap(), 11);
    assert_eq!(free(&["10.87.0.11", "10.87.0.13"], 11).unwrap(), 12);
    assert_eq!(free(&["10.87.0.101"], 101).unwrap(), 102);
    throws(free(&[], 5), "11 to 250");
}
