#!/usr/bin/env node
// check-uninstall: the teardown script against a stub launchctl and a private tmux server.
//
// What it pins: a flag the script does not know stops it before anything is touched (so
// `--help` and a typo like `--dryrun` cannot tear a body down), `--help` prints the usage and
// exits 0, and a body's name is matched exactly (tearing down `work` must not kill `work2`).
//
// Sealed off from the real machine: the script runs with a PATH of ONE directory, a temp bin
// that holds a stub `launchctl` (it only writes down what it was asked), a `tmux` that always
// talks to a private socket, and links to the few plain tools the script needs. HOME is a temp
// folder. The run is refused unless `launchctl` and `tmux` resolve to those stubs.

import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "waterbear-uninstall");
const which = (c) => { const r = spawnSync("/bin/sh", ["-c", `command -v ${c}`], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : ""; };
const realTmux = which("tmux");
if (!realTmux) {
  if (process.env.WB_REQUIRE_TMUX === "1") { console.log("uninstall checks FAILED: WB_REQUIRE_TMUX=1 and no tmux on PATH"); process.exit(1); }
  console.log("uninstall checks SKIPPED: no tmux on PATH (they need a private tmux server)");
  process.exit(0);
}

const T = fs.mkdtempSync(path.join(os.tmpdir(), "wbun-"));
const bin = T + "/bin", home = T + "/home", sock = T + "/s", calls = T + "/launchctl-calls";
const agents = home + "/Library/LaunchAgents";
for (const d of [bin, agents, home + "/.claude"]) fs.mkdirSync(d, { recursive: true });
const MARK = "# waterbear test stub";
fs.writeFileSync(bin + "/launchctl", `#!/bin/bash\n${MARK}\nprintf '%s\\n' "$*" >> '${calls}'\nif [ "$1" = print ]; then while read -r l; do [ "$l" = "$2" ] && exit 0; done < '${T}/loaded' 2>/dev/null; exit 1; fi\nexit 0\n`, { mode: 0o755 });
fs.writeFileSync(bin + "/tmux", `#!/bin/bash\n${MARK}\nexec '${realTmux}' -S '${sock}' -f /dev/null "$@"\n`, { mode: 0o755 });
for (const tool of ["id", "rm", "cat", "plutil", "dirname", "basename"]) {
  const p = which(tool); if (p) fs.symlinkSync(p, bin + "/" + tool);
}
const env = { PATH: bin, HOME: home, TMPDIR: T, TERM: "xterm-256color" };
const tmux = (...a) => spawnSync(realTmux, ["-S", sock, "-f", "/dev/null", ...a], { encoding: "utf8" });
const user = execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();
const uid = execFileSync("/usr/bin/id", ["-u"], { encoding: "utf8" }).trim();
const plistOf = (name) => `${agents}/com.${user}.claude-rc.${name}.plist`;
const idFile = (name) => `${home}/.claude/rc-session-${name}`;

// never run the script unless the stubs are what it will find
const sealed = () => ["launchctl", "tmux"].every((c) => {
  const r = spawnSync("/bin/bash", ["-c", `command -v ${c}`], { env, encoding: "utf8" });
  const p = r.stdout.trim();
  return r.status === 0 && p === `${bin}/${c}` && fs.readFileSync(p, "utf8").includes(MARK);
});
const run = (...args) => {
  if (!sealed()) { console.log("uninstall checks FAILED: the stubs are not in front, refusing to run the script"); process.exit(1); }
  return spawnSync("/bin/bash", [script, ...args], { env, encoding: "utf8" });
};

const fresh = (...names) => {
  tmux("kill-server");
  for (const f of fs.readdirSync(agents)) fs.rmSync(agents + "/" + f);
  fs.rmSync(calls, { force: true }); fs.rmSync(T + "/loaded", { force: true });
  for (const n of names) {
    const made = tmux("new-session", "-d", "-s", n, "/bin/sleep 600");
    // a fixture that did not come up would make "the session is gone" pass for the wrong reason
    if (made.status !== 0 || !alive(n)) { console.log(`uninstall checks FAILED: could not start the fixture session ${n}: ${made.stderr}`); process.exit(1); }
    fs.writeFileSync(plistOf(n), "<plist/>");
    fs.writeFileSync(idFile(n), "id-of-" + n);
  }
  // the stub answers "loaded" only for the labels of the bodies set up here
  fs.writeFileSync(T + "/loaded", names.map((n) => `gui/${uid}/com.${user}.claude-rc.${n}\n`).join(""));
};
const alive = (n) => tmux("list-sessions", "-F", "#{session_name}").stdout.split("\n").includes(n);
const launchctl = () => { try { return fs.readFileSync(calls, "utf8"); } catch { return ""; } };
const changed = () => /bootout/.test(launchctl());

let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ": " + JSON.stringify(detail)}`); if (!ok) failed++; };
const untouched = (n) => alive(n) && fs.existsSync(plistOf(n)) && fs.existsSync(idFile(n)) && !changed();

try {
  for (const flag of ["--help", "-h"]) {
    fresh("work");
    const r = run("work", flag);
    check(`${flag} after a name prints the usage, exits 0, and touches nothing`,
      r.status === 0 && /usage: waterbear-uninstall/.test(r.stdout + r.stderr) && untouched("work"),
      { status: r.status, alive: alive("work"), plist: fs.existsSync(plistOf("work")), launchctl: launchctl(), out: (r.stdout + r.stderr).slice(0, 200) });
  }
  for (const flag of ["--dryrun", "--dry_run", "--stop-only", "--forgot", "extra"]) {
    fresh("work");
    const r = run("work", flag);
    check(`an argument it does not know (${flag}) is refused before anything is touched`,
      r.status !== 0 && r.stderr.includes(flag) && untouched("work"),
      { status: r.status, alive: alive("work"), plist: fs.existsSync(plistOf("work")), launchctl: launchctl(), err: r.stderr.slice(0, 200) });
  }
  {
    fresh("work");
    const r = run("work", "--forget", "--dryrun");
    check("a known flag next to an unknown one still changes nothing", r.status !== 0 && untouched("work"),
      { status: r.status, alive: alive("work"), idfile: fs.existsSync(idFile("work")), launchctl: launchctl() });
  }
  {
    fresh("work");
    const r = run("work", "--dry-run");
    check("--dry-run says what it would do and changes nothing", r.status === 0 && /would:/.test(r.stdout) && untouched("work"),
      { status: r.status, out: r.stdout.slice(0, 200), launchctl: launchctl() });
  }
  {
    fresh("work", "work2");
    tmux("kill-session", "-t", "=work"); // work is down, only work2 is up
    const r = run("work");
    check("tearing down `work` while it is down does not kill `work2`", r.status === 0 && alive("work2") && !fs.existsSync(plistOf("work")) && fs.existsSync(plistOf("work2")),
      { status: r.status, work2: alive("work2"), out: r.stdout.slice(0, 300) });
  }
  for (const target of ["work:0", "work:", "work.0", "=work", "wor"]) {
    fresh("work");
    const r = run(target);
    check(`a name that is really a tmux target (${target}) does not reach the session work`, untouched("work"),
      { status: r.status, alive: alive("work"), plist: fs.existsSync(plistOf("work")), launchctl: launchctl(), out: (r.stdout + r.stderr).slice(0, 200) });
  }
  for (const other of [" work", "work ", "wo rk"]) {
    // work itself is absent: a session whose name differs only by a space must be left alone
    fresh("work");
    tmux("kill-session", "-t", "=work");
    tmux("new-session", "-d", "-s", other, "/bin/sleep 600");
    const r = run("work");
    check(`with work absent, a session named "${other}" is not taken for it`, alive(other),
      { status: r.status, sessions: tmux("list-sessions", "-F", "[#{session_name}]").stdout });
  }
  for (const other of [" work", "work "]) {
    // both present: only the exact one goes
    fresh("work");
    tmux("new-session", "-d", "-s", other, "/bin/sleep 600");
    const r = run("work");
    check(`with work and "${other}" both up, only work is taken down`, r.status === 0 && !alive("work") && alive(other),
      { status: r.status, sessions: tmux("list-sessions", "-F", "[#{session_name}]").stdout });
  }
  for (const pair of [["--stop", "--forget"], ["--forget", "--stop"]]) {
    fresh("work");
    const r = run("work", ...pair);
    check(`${pair.join(" ")} together is refused before anything is touched`, r.status !== 0 && untouched("work"),
      { status: r.status, alive: alive("work"), plist: fs.existsSync(plistOf("work")), idfile: fs.existsSync(idFile("work")), launchctl: launchctl() });
  }
  for (const args of [["--forget", "--help"], ["--stop", "--help"]]) {
    fresh("work");
    const r = run("work", ...args);
    check(`${args.join(" ")} prints the usage and touches nothing`, r.status === 0 && untouched("work") && launchctl() === "",
      { status: r.status, launchctl: launchctl() });
  }
  {
    fresh("work");
    const r = run("work");
    check("a plain teardown still works: guard stopped, plist gone, session gone, resume pointer kept",
      r.status === 0 && changed() && !fs.existsSync(plistOf("work")) && !alive("work") && fs.existsSync(idFile("work")),
      { status: r.status, launchctl: launchctl(), alive: alive("work"), idfile: fs.existsSync(idFile("work")) });
  }
  {
    fresh("work");
    const r = run("work", "--forget");
    check("--forget also deletes the resume pointer", r.status === 0 && !fs.existsSync(idFile("work")) && !alive("work"),
      { status: r.status, idfile: fs.existsSync(idFile("work")) });
  }
} finally {
  tmux("kill-server");
  fs.rmSync(T, { recursive: true, force: true });
}
console.log(failed ? `uninstall checks: ${failed} failed` : "uninstall ok: an unknown flag stops it before anything is touched, and a name is matched exactly");
process.exit(failed ? 1 : 0);
