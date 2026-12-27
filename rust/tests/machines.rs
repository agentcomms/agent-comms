//! test/machines.test.ts. The making of VMs is not ported yet.
use agent_comms::secret::{lock, unlock};
use base64::{Engine, prelude::BASE64_STANDARD};

/// The key for it lies in the home of the board, which is a folder beside this test.
#[test]
fn a_sealed_key_opens_again_and_shows_when_it_was_changed() {
    let sealed = lock("ghp_example").unwrap();
    assert_ne!(lock("ghp_example").unwrap(), sealed);
    assert_eq!(unlock(&sealed).unwrap(), "ghp_example");
    let mut bytes = BASE64_STANDARD.decode(sealed).unwrap();
    *bytes.last_mut().unwrap() ^= 1;
    assert!(unlock(&BASE64_STANDARD.encode(bytes)).is_err());
}
