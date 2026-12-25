// check-guard-injection.mjs — the guard must inject EVERY identity var per-session.
//
// The regression this pins down: all bodies share one tmux server, and the first
// guard to boot seeds the server's GLOBAL environment with its own CLAUDE_RC_*
// values, which every later session hands to its panes. The only structural defense
// is the guard's `-e` list at `tmux new-session`: any identity var missing from it
// leaves that var ambient, and a body silently wears another session's value (seen
// live: a body carrying another session's TITLE, WAKE, and DIR for days, and an
// installer re-run writing them into its plist). NAME alone was injected for months
// while the comment above it described this exact leak — a leak fixed for one var
// is fixed for none.
//
// Single source of truth for "identity var" is the installer's ambient-strip list;
// this test asserts the guard's every `tmux new-session` invocation injects each of
// those vars, and that the installer's plist-inherit block covers each one too
// (except NAME, which selects the plist and cannot inherit from it).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const install = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "waterbear-install"),
  "utf8",
);
const fail = (msg) => {
  console.error(`guard-injection: ${msg}`);
  process.exit(1);
};

// canonical identity vars = the ambient-strip loop's list
const stripLine = install.match(/^\s*for _v in ((?:CLAUDE_RC_\w+\s*)+); do$/m);
if (!stripLine) fail("cannot find the ambient-strip var list in waterbear-install");
const vars = stripLine[1].trim().split(/\s+/);
if (vars.length < 7) fail(`ambient-strip list suspiciously short: ${vars.join(" ")}`);

// the guard heredoc
const guard = install.match(/^cat > "\$GUARD(?:\.new)?" <<'GUARD_EOF'$([\s\S]*?)^GUARD_EOF$/m);
if (!guard) fail("cannot find the GUARD_EOF heredoc in waterbear-install");

// every `tmux new-session` in the guard, with backslash continuations joined
const launches = guard[1]
  .replace(/\\\n\s*/g, " ")
  .split("\n")
  .filter((l) => l.includes("tmux new-session"));
if (launches.length < 2) fail(`expected at least 2 tmux new-session launches, found ${launches.length}`);

for (const [i, launch] of launches.entries()) {
  for (const v of vars) {
    if (!launch.includes(`-e "${v}=`)) {
      fail(`launch #${i + 1} does not inject ${v}: a session born from it carries the tmux server's ambient value instead\n  ${launch.trim()}`);
    }
  }
}

// the plist-inherit block must cover every identity var except NAME
for (const v of vars) {
  if (v === "CLAUDE_RC_NAME") continue;
  if (!install.includes(`inherit ${v}`)) {
    fail(`plist-inherit block does not cover ${v}: a self-repair with that env var unset silently drops it from the plist`);
  }
}

// Run the guard's setup and each launch expression, never tmux or claude.
const setup = guard[1].match(/^([\s\S]*?)\ncommand -v tmux/);
if (!setup) fail("cannot isolate guard setup");
const calls = [...guard[1].matchAll(/-c "\$WORKDIR" "\$\((launch .*?)\)"\n    (NUDGE=.*)/g)];
if (calls.length !== 2) fail("expected resume and fresh launch expressions");
for (const [resume, options, expected] of [
  [false, {}, 'claude --remote-control "Test Name"'],
  [true, { NO_TITLE: "0", ARGS: "--verbose" }, 'claude --remote-control "Test Name" --resume abc --verbose'],
  [false, { NO_TITLE: "1" }, "claude --remote-control"],
  [true, { NO_TITLE: "1" }, "claude --resume abc --remote-control"],
  [true, { NO_TITLE: "1", RESUME_WAKE: "hello there" }, "claude --resume abc --remote-control"],
  [false, { NO_TITLE: "1", WAKE: "hello", ARGS: "word" }, "claude word --remote-control"],
  [true, { NO_TITLE: "1", WRAP: "wrapper --", ARGS: "--plugin-dir example" }, "wrapper -- claude --resume abc --plugin-dir example --remote-control"],
]) {
  const [, call, nudge] = calls[resume ? 0 : 1];
  const env = { PATH: process.env.PATH, CLAUDE_RC_TITLE: "Test Name", CLAUDE_RC_DIR: ".", CLAUDE_RC_SESSION_FILE: "unused" };
  for (const [key, value] of Object.entries(options)) env["CLAUDE_RC_" + key] = value;
  const script = [setup[1], "SID=abc", call, nudge, 'printf "|%s" "$NUDGE"'].join("\n");
  const actual = execFileSync("bash", ["-c", script], { env, encoding: "utf8" });
  const want = expected + "|" + (options[resume ? "RESUME_WAKE" : "WAKE"] || "");
  if (actual !== want) fail(`expected ${want}, got ${actual}`);
}
if (!vars.includes("CLAUDE_RC_NO_TITLE") || !install.includes('<key>CLAUDE_RC_NO_TITLE</key>')) fail("missing title switch");

// What the guard types into a session that came back. Run its own lines, with a scratch HOME.
const trail = guard[1].match(/^  RESTART_NOTE=[\s\S]*?(?=^  # launchd has no hands)/m);
if (!trail) fail("cannot isolate the restart trail");
const home = mkdtempSync(join(tmpdir(), "wb-trail-"));
try {
  mkdirSync(join(home, ".claude"));
  const file = join(home, ".claude", "rc-restart-seat");
  const cameBack = "NOTE: this session came back and nobody left a restart note. usually a crash, a reboot or the network going down. ";
  for (const [what, note, sid, nudge, want] of [
    ["resumed with no note", null, "abc", "wake", cameBack + "wake"],
    ["resumed with an empty note", "", "abc", "wake", cameBack + "wake"],
    ["restarted on purpose", "by me: update\n", "abc", "wake", "NOTE: this session was restarted on purpose 0m ago (by me: update). not a crash, nothing to investigate. wake"],
    ["resumed with no wake set", null, "abc", "", ""],
    ["a fresh start", null, "", "wake", "wake"],
  ]) {
    if (note !== null) writeFileSync(file, note);
    const got = execFileSync("bash", ["-euc", trail[0] + '\nprintf "%s" "$NUDGE"'],
      { env: { PATH: process.env.PATH, HOME: home, NAME: "seat", SID: sid, NUDGE: nudge }, encoding: "utf8" });
    if (got !== want) fail(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    if (existsSync(file)) fail(`${what}: the restart note was not consumed`);
  }
} finally { rmSync(home, { recursive: true, force: true }); }
console.log(`guard-injection ok: ${launches.length} launches inject all ${vars.length} identity vars, inherit covers ${vars.length - 1}`);
