//! How the board installs, starts and talks to each agent program.

use std::sync::Arc;

use crate::acp::Acp;
use crate::claude::CLAUDE;
use crate::codex::CODEX;
use crate::program::{Program, ProgramId};

static VIBE: Program = Program { command: |_| "exec vibe-acp".into(), talk: |input, _, on_update| Arc::new(Acp::new(input, on_update)), install: None, sign_in: None };

pub fn program(id: ProgramId) -> &'static Program {
    match id {
        ProgramId::Vibe => &VIBE,
        ProgramId::Claude => &CLAUDE,
        ProgramId::Codex => &CODEX,
    }
}
