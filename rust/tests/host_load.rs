use agent_comms::host_load::{Count, Counts, HostLoad, percents, read_linux, read_windows, sample};
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};

const GB: f64 = 1_073_741_824.0;

#[test]
fn windows_counts_say_what_each_vm_takes() {
    let id = "9B641ABD-C16D-472A-B89F-7CD764DD390B";
    let said = |took: u64, of: u64| {
        json!({
            "all": [took * 4, of * 4], "wsl": 2.0 * GB,
            "vp": [[format!("{id}:Hv VP 0"), 0, of], ["dev-a:Hv VP 0", took, of], ["dev-a:Hv VP 1", 0, of], ["three-d:Hv VP 0", 0, of], ["_Total", took, of]],
            "memory": [["", 48974, 46761], ["dev-a", 2048, 512]], "parts": [["three-d", 2097152], ["dev-a", 526336]],
        })
    };
    let (before, now) = (read_windows(&said(100, 1000)), read_windows(&said(600, 2000)));
    assert_eq!(now.vms.iter().map(|vm| (vm.name.as_str(), vm.given / GB, vm.used.map(|used| used / GB))).collect::<Vec<_>>(), [("WSL", 2.0, None), ("dev-a", 2.0, Some(1.5)), ("three-d", 8.0, None)]);
    // Half of one processor, of four.
    assert_eq!(percents(&now, &before, 4), (Some(50.0), vec![Some(0.0), Some(12.5), Some(0.0)]));
    assert_eq!(percents(&now, &Counts::default(), 4), (None, vec![None, None, None]));
    let all = sample(&now, &[("dev-a".to_string(), 6.0 * GB), ("off".to_string(), 6.0 * GB)].into(), 1, 50.0, 64.0 * GB, 40.0 * GB);
    assert_eq!([&all["given"], &all["used"], &all["other"], &all["allocated"]].map(|bytes| bytes.as_f64().unwrap() / GB), [12.0, 11.5, 12.0, 16.0]);
}

#[test]
fn libvirt_says_the_same_about_running_vms() {
    let said = "Domain: 'dev-a'\n  state.state=1\n  state.reason=1\n  cpu.time=3000000000\n  balloon.current=6291456\n  balloon.rss=2097152\n  balloon.available=4194304\n  balloon.usable=3145728\n\nDomain: 'off'\n  state.state=5\n  balloon.current=1\n\n";
    let counts = read_linux(said, 5e9);
    assert_eq!(counts.vms.len(), 1);
    assert_eq!((counts.vms[0].given / GB, counts.vms[0].used, counts.vms[0].cpu[0]), (2.0, Some(GB), Count { took: 3e9, of: 5e9 }));
}

#[test]
fn this_pc_is_measured_also_while_nobody_looks() {
    let load = Arc::new(HostLoad::default());
    load.start(Default::default);
    // Looking only reads what is there. A slow PC needs a while for its first count.
    let end = Instant::now() + Duration::from_secs(90);
    while load.look(0.0)["samples"].as_array().unwrap().len() < 2 {
        assert!(Instant::now() < end, "it was not measured twice");
        std::thread::sleep(Duration::from_millis(200));
    }
    loop {
        let said = load.look(0.0);
        if let Some(one) = said["samples"].get(0) {
            let read = |key: &str| one[key].as_f64().unwrap();
            assert!(read("total") > GB && (0.0..=100.0).contains(&read("cpu")), "{said}");
            assert!((read("free") + read("given") + read("other") - read("total")).abs() < 1.0, "{said}");
            assert!(load.look(read("at"))["samples"].as_array().unwrap().iter().all(|later| later["at"].as_f64() > one["at"].as_f64()));
            return;
        }
        assert!(Instant::now() < end, "nothing was measured");
        std::thread::sleep(Duration::from_millis(200));
    }
}
