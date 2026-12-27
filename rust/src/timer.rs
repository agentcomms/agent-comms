//! Work that comes back at a set time, as with `setInterval`.

use std::sync::mpsc::{RecvTimeoutError, Sender, channel};
use std::thread;
use std::time::Duration;

/// Ends the rounds when it is dropped. A round that runs already goes on to its end.
pub struct Timer(#[allow(dead_code)] Sender<()>);
/// Works after `first`, and then again after each `pause`. One round never starts before the last one ended.
pub fn every(first: Duration, pause: Duration, mut work: impl FnMut() + Send + 'static) -> Timer {
    let (stop, stopped) = channel::<()>();
    thread::spawn(move || {
        let mut wait = first;
        while stopped.recv_timeout(wait) == Err(RecvTimeoutError::Timeout) {
            work();
            wait = pause;
        }
    });
    Timer(stop)
}
/// Does something once, a little later.
pub fn later(wait: Duration, work: impl FnOnce() + Send + 'static) {
    thread::spawn(move || {
        thread::sleep(wait);
        work();
    });
}
