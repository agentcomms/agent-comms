import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_PORT, HOME, SERVER_FILE } from "./home.ts";
import { ROOT } from "./release.ts";

/** How long the agents may take to save, in seconds. When the PC shuts down, systemd ends all services of an account after 120. */
const PATIENCE = 15 * 60;
const SHUTDOWN = 90;
const FOLDER = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user");
/** Stands in the file when this turned on that services of the account run without a login. */
const LINGER = "# Turned on: loginctl enable-linger";

/** Each board has its own service, named after its port unless that is the usual one. */
const unitName = (port = Number(process.env.AGENT_COMMS_PORT ?? DEFAULT_PORT)) => `agent-comms${port === DEFAULT_PORT ? "" : `-${port}`}`;

const plain = (text: string) => {
  if (/[\r\n]/.test(text)) throw new Error("A path or setting with a line break does not work in a service.");
  return text.replaceAll("%", "%%");
};
const quoted = (text: string) => `"${plain(text).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
/** In a command, systemd also fills in variables. */
const word = (text: string) => quoted(text).replaceAll("$", "$$$$");

export function unit(node: string, root: string, env: Record<string, string>, notes: string[] = []): string {
  const run = (...args: string[]) => [node, ...args].map(word).join(" ");
  return `# Made by agent-comms. To remove it: node src/cli.ts service off
${notes.map((note) => `${note}\n`).join("")}[Unit]
Description=agent-comms, a board for coding agents

[Service]
Type=exec
WorkingDirectory=${plain(root)}
${Object.entries(env).map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}\n`).join("")}ExecStart=${run(join(root, "src", "main.ts"))}
ExecStop=${run(join(root, "src", "cli.ts"), "service", "stop")}
TimeoutStopSec=${PATIENCE + 60}
KillMode=mixed
Restart=on-failure
RestartSec=5
# The board was asked to stop.
SuccessExitStatus=3
RestartPreventExitStatus=3

[Install]
WantedBy=default.target
`;
}

function run(program: string, ...args: string[]): Promise<{ ok: boolean; out: string }> {
  // Missing in a shell that came from su or sudo.
  const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${userInfo().uid}` };
  return new Promise((resolve) => {
    execFile(program, args, { env }, (error, out, err) => resolve({ ok: !error, out: (out.trim() || err.trim() || error?.message) ?? "" }));
  });
}
const systemctl = (...args: string[]) => run("systemctl", "--user", ...args);
async function must(work: Promise<{ ok: boolean; out: string }>): Promise<void> {
  const { ok, out } = await work;
  if (!ok) throw new Error(`systemd refused: ${out.slice(0, 400)}`);
}
/** Whether a board uses this folder now, whoever started it. */
async function answers(): Promise<boolean> {
  try {
    const { port } = JSON.parse(readFileSync(SERVER_FILE, "utf8")) as { port: number };
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

async function on(name: string, file: string): Promise<string> {
  if ((await systemctl("is-active", name)).ok) return `It is on already. To see it: systemctl --user status ${name}`;
  if (await answers()) throw new Error("The board runs already, without the service. Stop it first: node src/cli.ts stop");
  const user = userInfo().username;
  const lingers = async () => (await run("loginctl", "show-user", user, "--property=Linger", "--value")).out === "yes";
  // Without this, it would start only when the person logs in, and end when they log out.
  const lingered = await lingers();
  if (!lingered) await run("loginctl", "enable-linger", user);
  const starts = await lingers();
  const env: Record<string, string> = { PATH: [...new Set([dirname(process.execPath), "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"])].join(":"), AGENT_COMMS_HOME: HOME };
  for (const key of ["AGENT_COMMS_PORT", "AGENT_COMMS_FIRST_VM", "AGENT_COMMS_BROWSE_MINUTES"]) if (process.env[key]) env[key] = process.env[key];
  const kept = existsSync(file) && readFileSync(file, "utf8").includes(LINGER);
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(file, unit(process.execPath, ROOT, env, (starts && !lingered) || kept ? [LINGER] : []));
  await must(systemctl("daemon-reload"));
  await must(systemctl("enable", "--now", name));
  for (let i = 0; i < 60 && !(await answers()); i++) await new Promise((resolve) => setTimeout(resolve, 500));
  if (!(await answers())) throw new Error(`The service is there, but the board does not answer. Its log: journalctl --user -u ${name} -n 50`);
  return [`The board runs, and ${starts ? "starts with this PC" : "starts when you log in"}.`,
    starts ? "" : `To start it with the PC, run: sudo loginctl enable-linger ${user}`,
    "Your link: node src/cli.ts open", `Its log: journalctl --user -u ${name}`].filter(Boolean).join("\n");
}

async function off(name: string, file: string): Promise<string> {
  if (!existsSync(file)) return "There is no service of this board.";
  const ours = readFileSync(file, "utf8").includes(LINGER);
  console.log("Stopping the board. The agents save first.");
  await must(systemctl("disable", "--now", name));
  rmSync(file);
  await must(systemctl("daemon-reload"));
  await systemctl("reset-failed", name);
  if (ours && !readdirSync(FOLDER).some((other) => /^agent-comms.*\.service$/.test(other))) await run("loginctl", "disable-linger", userInfo().username);
  return "The service is gone, and the board has stopped. Its data is still there. To start it by hand: npm start";
}

/** How long the board may wait for its agents, when systemd stops it. */
async function patience(): Promise<number> {
  const states = await Promise.all([run("systemctl", "is-system-running"), systemctl("is-system-running")]);
  return states.some(({ out }) => out === "stopping") ? SHUTDOWN : PATIENCE;
}

export async function service(what: string | undefined, stop: (within: number) => Promise<unknown>): Promise<unknown> {
  if (process.platform !== "linux") throw new Error("This is for Linux. On Windows, choose \"Start with Windows\" in the menu of the tray icon.");
  // systemd also calls this when the board ended by itself, and then there is none to stop.
  if (what === "stop") return process.env.MAINPID ? stop(await patience()) : "";
  if (what !== "on" && what !== "off") throw new Error("Say: service on, or service off");
  if (!(await systemctl("show-environment")).ok) throw new Error("systemd does not run for this account, so there can be no service. Start the board by hand: npm start");
  const name = unitName();
  return (what === "on" ? on : off)(name, join(FOLDER, `${name}.service`));
}
