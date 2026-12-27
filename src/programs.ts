import { Acp } from "./acp.ts";
import { codex } from "./codex.ts";
import type { Program, ProgramId } from "./program.ts";

/** How the board installs, starts and talks to each agent program. */
export const programs: Record<ProgramId, Program> = {
  vibe: {
    command: () => "exec vibe-acp",
    talk: (output, input, _start, onUpdate) => new Acp(output, input, onUpdate),
  },
  claude: {
    command: () => { throw new Error("Claude Code comes next."); },
    talk: () => { throw new Error("Claude Code comes next."); },
  },
  codex,
};
