// check-identity.mjs -- live checks that one body's identity never lands on another (#51).
//
// All bodies share one tmux server. The first guard to boot seeds the server's GLOBAL
// environment with its own CLAUDE_RC_* values, every guard injects its own values into its
// session's environment, and anything started in either place carries them. Two real
// scripts act on those values, and a third one could have noticed:
//
//   the capture hook   wrote a hand-started session's id into the seat's id file
//   the installer      run from inside body A with only CLAUDE_RC_NAME=B set, wrote A's
//                      title, folder and id file into B's plist, and then KILLED B's live
//                      session because it was not on the conversation A's values named
//   the doctor         called an id file healthy while it pointed at a transcript in
//                      another body's project folder
//
// The installer kills a session in three situations (the body is on another conversation
// than the recorded id, the recorded conversation has a newer tip, or the command runs in
// a desktop window). Each is checked here from a caller that is NOT that body: it must be
// a refusal that changes nothing, never a kill.
//
// Everything runs against a private tmux server (its own socket, killed at the end) and a
// temp HOME, through a stub `tmux` on PATH that points every call at the private socket
// and a stub `launchctl` that only writes down what it was asked. Nothing here touches a
// real session, a real LaunchAgent or a real id file.
//
// THE SEAL. The installer starts launchd jobs and kills tmux sessions, so this file must
// not be able to reach the real ones even when a check is wrong or a stub is missing:
//   1. PATH is ONE directory, the temp bin. it holds the three stubs (launchctl, tmux,
//      claude) and links to the plain tools the scripts use (TOOLS below), and nothing
//      else. no system directory is on it, so a missing stub is "command not found".
//   2. every run of the installer, the hook and the doctor goes through one wrapper
//      (sealed.sh). it sets PATH and HOME itself, last, then proves each of the three
//      names resolves to the stub in the temp bin and IS the stub, and only then execs.
//      anything else exits 97 with nothing run.
//   3. the first checks below take a stub away and show the wrapper refusing.
// what stays reachable: the TOOLS links; the real tmux, only from the tmux stub and from
// this file, always by absolute path with -S <the private socket>; /bin/bash by absolute
// path. the scripts under test call nothing by absolute path (their only absolute paths
// are the shebangs and the PATH string the installer writes into the plist).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const installer = path.join(here, "waterbear-install");
const hook = path.join(here, "rc-session-capture-hook");
const doctor = path.join(here, "waterbear-doctor");

const found = (cmd) => (spawnSync("/bin/sh", ["-c", "command -v " + cmd], { encoding: "utf8" }).stdout || "").trim();
const realTmux = found("tmux");
if (!realTmux) {
  // a skip is a pass nobody ran. the test job sets WB_REQUIRE_TMUX=1 so it cannot happen there.
  if (process.env.WB_REQUIRE_TMUX === "1") {
    console.log("identity checks FAILED: WB_REQUIRE_TMUX=1 and no tmux on PATH");
    process.exit(1);
  }
  console.log("identity checks SKIPPED: no tmux on PATH (they need a private tmux server)");
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = fs.existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
const T = fs.mkdtempSync(path.join(base, "wbid-"));
const sock = T + "/s", bin = T + "/bin", home = T + "/home";
const agents = home + "/Library/LaunchAgents", projects = home + "/.claude/projects";
const dirA = T + "/dira", dirB = T + "/dirb";
const user = os.userInfo().username.toLowerCase().replace(/[^a-z0-9]/g, "");
const plistOf = (name) => `${agents}/com.${user}.claude-rc.${name}.plist`;
const idFile = (name) => `${home}/.claude/rc-session-${name}`;
const projDir = (dir) => projects + "/" + dir.replace(/[/.]/g, "-");
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
const id = (f) => (read(f) ?? "").trim();
// the caller's environment, built from nothing: this file may itself be run from inside a body
const env = { PATH: bin, HOME: home, TMPDIR: T, SHELL: "/bin/sh", TERM: "xterm-256color" };
// the plain tools the three scripts and the fixtures call. never one of the three stubbed names.
const TOOLS = ["bash", "sh", "cat", "id", "tr", "head", "dirname", "basename", "plutil", "mkdir", "rm", "sed", "find", "cp", "chmod", "mv", "grep", "awk", "date", "stat", "wc", "sort", "cut", "tail"];
const STUBS = ["launchctl", "tmux", "claude"];
const sealed = T + "/sealed.sh", sealedRuns = T + "/sealed-runs";
// EVERY tmux call carries that environment, not this process's: tmux starts a new pane with
// the PATH of the client that asked for it, so a call made with the real PATH would run the
// real `launchctl` and the real `claude` inside the pane instead of the stubs.
const real = (...args) => spawnSync(realTmux, ["-S", sock, ...args], { env, encoding: "utf8" });

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) console.log("ok   " + name);
  else { failures++; console.log("FAIL " + name + (detail === undefined ? "" : ": " + JSON.stringify(detail, null, 1))); }
};

const IDA = randomUUID(), IDB = randomUUID(), IDB2 = randomUUID(), IDC = randomUUID(), IDD = randomUUID(), IDT = randomUUID(), IDX = randomUUID();
const transcript = (dir, sid, body = "") => {
  fs.mkdirSync(projDir(dir), { recursive: true });
  fs.writeFileSync(`${projDir(dir)}/${sid}.jsonl`, JSON.stringify({ sessionId: sid }) + "\n" + body);
};
// a plist as the installer writes it
const writePlist = (name, title, dir) => fs.writeFileSync(plistOf(name), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>            <string>com.${user}.claude-rc.${name}</string>
  <key>ProgramArguments</key> <array><string>${home}/.local/bin/claude-rc-keepalive</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CLAUDE_RC_NAME</key>        <string>${name}</string>
    <key>CLAUDE_RC_TITLE</key>       <string>${title}</string>
    <key>CLAUDE_RC_NO_TITLE</key>    <string>0</string>
    <key>CLAUDE_RC_DIR</key>         <string>${dir}</string>
    <key>CLAUDE_RC_WAKE</key>        <string>wake ${name}</string>
    <key>CLAUDE_RC_RESUME</key>      <string>1</string>
    <key>CLAUDE_RC_RESUME_WAKE</key> <string></string>
    <key>CLAUDE_RC_DOORBELL</key>    <string></string>
    <key>CLAUDE_RC_WRAP</key>        <string></string>
    <key>CLAUDE_RC_ARGS</key>        <string></string>
    <key>HOME</key>                  <string>${home}</string>
  </dict>
</dict>
</plist>
`);
const plistVal = (name, key) => (spawnSync("/usr/bin/plutil", ["-extract", "EnvironmentVariables." + key, "raw", plistOf(name)], { encoding: "utf8" }).stdout || "").trim();
// a session as a guard starts it: every identity var in the session's own environment
const guardEnv = (name, title, dir) => ["NAME=" + name, "TITLE=" + title, "NO_TITLE=0", "DIR=" + dir, "WAKE=wake " + name, "RESUME=1",
  "RESUME_WAKE=", "DOORBELL=", "SESSION_FILE=" + idFile(name), "WRAP=", "ARGS="].flatMap((kv) => ["-e", "CLAUDE_RC_" + kv]);
const alive = (name) => real("has-session", "-t", "=" + name).status === 0;
// body B, live, resumed onto IDB: back to a known state before every case, so each case
// fails by itself on a tree without the fix (where the case before it killed the session)
const resetB = () => {
  if (!alive("seatb")) real("new-session", "-d", "-s", "seatb", "-c", dirB, ...guardEnv("seatb", "Seat B", dirB), `/bin/bash -c 'sleep 600; :' claude --resume ${IDB}`);
  writePlist("seatb", "Seat B", dirB);
  fs.writeFileSync(idFile("seata"), IDA + "\n");
  fs.writeFileSync(idFile("seatb"), IDB + "\n");
  for (const f of fs.readdirSync(home + "/.claude")) if (/^rc-session-seat[ab]\./.test(f)) fs.rmSync(home + "/.claude/" + f);
  // notes an earlier run left beside the id file. a refusal owes them back byte for byte.
  fs.writeFileSync(idFile("seatb") + ".replaced", "older\n");
  fs.writeFileSync(idFile("seatb") + ".consumed", "pending\n");
  fs.rmSync(T + "/launchctl-calls", { force: true });
  fs.rmSync(T + "/ps-plan", { force: true });
};
// every file a run of the installer could write, with its bytes
const snapshot = () => {
  const out = {};
  for (const d of [home + "/.claude", agents, home + "/.local/bin"]) for (const f of fs.readdirSync(d).sort()) {
    const p = d + "/" + f;
    if (fs.statSync(p).isFile()) out[p.slice(home.length)] = fs.readFileSync(p, "utf8");
  }
  return out;
};
const changed = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
// what `ps -o command=` answers for the body, one line per call, the last one repeating:
// a body whose client is replaced between two looks
const psPlan = (...ids) => fs.writeFileSync(T + "/ps-plan", ids.map((i) => "claude --resume " + i + "\n").join(""));
const launchctlCalls = () => read(T + "/launchctl-calls") ?? "";

let runs = 0;
const sh = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
// run the installer from a window of a session of the private server: its environment is
// that session's, exactly as an agent's shell inside a body sees it
const fromInside = async (session, cwd, vars, args) => {
  const r = T + "/run" + ++runs;
  fs.writeFileSync(r + ".sh", ["#!/bin/bash", "cd " + sh(cwd), ...Object.entries(vars).map(([k, v]) => `export ${k}=${sh(v)}`),
    `/bin/bash ${sh(sealed)} ${sh(installer)} ${args.map(sh).join(" ")} > ${sh(r + ".out")} 2> ${sh(r + ".err")}`, `echo $? > ${sh(r + ".rc")}`,
    "sleep 10", ""].join("\n"));   // the window stays a while, as an agent's shell would: a restart the installer put off is still to come
  real("new-window", "-d", "-t", session + ":", "/bin/bash " + sh(r + ".sh"));
  for (const t0 = Date.now(); Date.now() - t0 < 60000 && !fs.existsSync(r + ".rc"); ) await sleep(50);
  return { status: Number((read(r + ".rc") ?? "-1").trim()), stdout: read(r + ".out") ?? "", stderr: read(r + ".err") ?? "" };
};
// run it from a plain terminal or a desktop window: no tmux around the caller at all
const fromOutside = (cwd, vars, args) => spawnSync("/bin/bash", [sealed, installer, ...args], { cwd, env: { ...env, ...vars }, encoding: "utf8" });
const config = (out) => Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

try {
  for (const d of [bin, agents, home + "/.local/bin", home + "/.claude", dirA, dirB]) fs.mkdirSync(d, { recursive: true });
  // the stubs. the second line of the two scripts is the mark the wrapper looks for.
  fs.writeFileSync(bin + "/tmux", `#!/bin/bash\n# wb-identity-stub\nexec '${realTmux}' -S '${sock}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(bin + "/launchctl", `#!/bin/bash\n# wb-identity-stub\nprintf '%s\\n' "$*" >> '${T}/launchctl-calls'\nexit 0\n`, { mode: 0o755 });
  // `claude` is bash under another name: the hook finds the body by a process NAMED claude
  fs.symlinkSync("/bin/bash", bin + "/claude");
  // two shims over plain tools. `ps`: with a ps-dead file it answers nothing and fails; with a
  // ps-plan file, a question about a command line is answered from it. `sleep 1`, the installer's wait for a body to come up, is cut short.
  fs.writeFileSync(bin + "/ps", `#!/bin/bash
[ -e '${T}/ps-dead' ] && exit 1
if [ -s '${T}/ps-plan' ] && [[ " $* " == *" command= "* ]]; then
  head -n 1 '${T}/ps-plan'
  if [ "$(wc -l < '${T}/ps-plan')" -gt 1 ]; then tail -n +2 '${T}/ps-plan' > '${T}/ps-plan.next'; mv -f '${T}/ps-plan.next' '${T}/ps-plan'; fi
  exit 0
fi
exec /bin/ps "$@"
`, { mode: 0o755 });
  fs.writeFileSync(bin + "/sleep", `#!/bin/bash\n[ "$1" = 1 ] && exec /bin/sleep 0.05\nexec /bin/sleep "$@"\n`, { mode: 0o755 });
  // the plain tools, one link each. PATH is this directory and nothing else.
  for (const t of TOOLS) {
    if (STUBS.includes(t)) throw new Error("a stubbed name is in TOOLS: " + t);
    const at = ["/bin/" + t, "/usr/bin/" + t].find((p) => fs.existsSync(p));
    if (!at) throw new Error("this machine has no " + t + " in /bin or /usr/bin");
    fs.symlinkSync(at, bin + "/" + t);
  }
  // the installer walks a compacted conversation with python3 when it finds one. use the one
  // this machine really has, by path, so the chain check below is honest about being skipped.
  const py = found("python3");
  if (py) fs.symlinkSync(py, bin + "/python3");
  // the wrapper: the only way this file runs the installer, the hook or the doctor.
  // PATH and HOME are set here, after everything the caller exported, and the three
  // names are proven to be the stubs immediately before the exec. only builtins are
  // used up to that point, so the proof does not depend on the PATH it is proving.
  fs.writeFileSync(sealed, `#!/bin/bash
export PATH=${sh(bin)} HOME=${sh(home)}
hash -r
refuse() { printf 'seal: %s. nothing was run.\\n' "$1" >&2; exit 97; }
for t in launchctl tmux claude; do
  got="$(command -v "$t" || true)"
  [ "$got" = ${sh(bin)}/"$t" ] || refuse "$t resolves to \\"$got\\", not to the stub in the temp bin"
done
for t in launchctl tmux; do
  [ -f ${sh(bin)}/"$t" ] && [ ! -L ${sh(bin)}/"$t" ] || refuse "$t in the temp bin is not the stub file"
  mark=""; { read -r _; read -r mark; } < ${sh(bin)}/"$t" || true
  [ "$mark" = "# wb-identity-stub" ] || refuse "$t in the temp bin does not carry the stub mark"
done
[ -L ${sh(bin)}/claude ] && [ ${sh(bin)}/claude -ef /bin/bash ] || refuse "claude in the temp bin is not the link to /bin/bash"
[ "$#" -ge 1 ] || refuse "no script given"
printf '%s\\n' "$*" >> ${sh(sealedRuns)}
exec /bin/bash "$@"
`, { mode: 0o755 });

  for (const [dir, sid] of [[dirA, IDA], [dirB, IDB], [dirB, IDB2], [dirB, IDC]]) transcript(dir, sid);
  writePlist("seata", "Seat A", dirA);

  // body A boots first and seeds the server's global environment with its own values
  const up = spawnSync(realTmux, ["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "seata", "-c", dirA, ...guardEnv("seata", "Seat A", dirA), "sleep 600"], { env, encoding: "utf8" });
  if (up.status !== 0) throw new Error("cannot start the private tmux server: " + up.stderr);
  for (const [k, v] of [["NAME", "seata"], ["TITLE", "Seat A"], ["DIR", dirA], ["WAKE", "wake seata"], ["RESUME", "1"], ["SESSION_FILE", idFile("seata")]]) real("set-environment", "-g", "CLAUDE_RC_" + k, v);

  // ---------------- the seal, before anything is run through it ----------------
  // each case would be a full install of a new body "seatn" (plist, guard, launchctl) if
  // the wrapper let it through. it must exit 97 and the installer must not have started:
  // no line in the wrapper's run log, no output, no plist, no guard, no launchctl call.
  {
    const guardFile = home + "/.local/bin/claude-rc-keepalive", held = T + "/held";
    const untouched = () => !fs.existsSync(sealedRuns) && !fs.existsSync(plistOf("seatn")) && !fs.existsSync(guardFile) && launchctlCalls() === "";
    const state = (r) => ({ status: r.status, out: r.stdout, err: r.stderr, runs: read(sealedRuns), plist: fs.existsSync(plistOf("seatn")), guard: fs.existsSync(guardFile), launchctl: launchctlCalls() });
    for (const stub of STUBS) {
      fs.renameSync(bin + "/" + stub, held);
      const r = fromOutside(dirA, { CLAUDE_RC_NAME: "seatn" }, []);
      fs.renameSync(held, bin + "/" + stub);
      check("seal: with the " + stub + " stub gone the name resolves to nothing, the wrapper exits 97 and the installer never starts",
        r.status === 97 && r.stdout === "" && r.stderr.includes("seal: " + stub + ' resolves to ""') && untouched(), state(r));
    }
    {
      fs.renameSync(bin + "/launchctl", held);
      const r = await fromInside("seata", dirA, { CLAUDE_RC_NAME: "seatn" }, []);
      fs.renameSync(held, bin + "/launchctl");
      check("seal: the same from a window inside a body", r.status === 97 && r.stdout === "" && /seal: launchctl resolves to ""/.test(r.stderr) && untouched(), state(r));
    }
    {
      fs.renameSync(bin + "/launchctl", held);
      // the right name in the right place, and not the stub. the stand-ins do nothing at all
      // (a link to /usr/bin/true, then a plain script with no mark): NEVER the real launchctl,
      // so even a wrapper that let one through could ask nothing of launchd.
      fs.symlinkSync("/usr/bin/true", bin + "/launchctl");
      const r = fromOutside(dirA, { CLAUDE_RC_NAME: "seatn" }, []);
      fs.rmSync(bin + "/launchctl");
      fs.writeFileSync(bin + "/launchctl", "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      const r2 = fromOutside(dirA, { CLAUDE_RC_NAME: "seatn" }, []);
      fs.rmSync(bin + "/launchctl");
      fs.renameSync(held, bin + "/launchctl");
      check("seal: a launchctl in the temp bin that is a link to something else is refused too", r.status === 97 && r.stdout === "" && /seal: launchctl in the temp bin is not the stub file/.test(r.stderr) && untouched(), state(r));
      check("seal: and so is a plain file there without the stub mark", r2.status === 97 && r2.stdout === "" && /seal: launchctl in the temp bin does not carry the stub mark/.test(r2.stderr) && untouched(), state(r2));
    }
    {
      const r = fromOutside(dirA, { CLAUDE_RC_NAME: "seatn", PATH: "/usr/bin:/bin:" + bin }, ["--print-config"]);
      check("seal: a caller PATH with the system directories first does not survive the wrapper", r.status === 0 && /^NAME=seatn$/m.test(r.stdout) && (read(sealedRuns) ?? "").includes("--print-config"), state(r));
    }
  }

  // ---------------- the capture hook ----------------
  // a session started in the pane by a process named claude, which fires the hook once
  // `deep` puts one more shell between the pane's process and the hook, as a client that
  // runs its hooks through a shell does: the hook's own parent is then not the pane's process
  const fire = async (session, sessionEnv, sid, as = bin + "/claude", deep = false) => {
    const call = `CLAUDE_CODE_SESSION_ID=${sid} /bin/bash ${sh(sealed)} ${sh(hook)} </dev/null`;
    const done = `${T}/hook-${session}.done`;
    fs.writeFileSync(`${T}/hook-${session}.sh`, `${deep ? `/bin/bash -c ${sh(call + "; exit $?")}` : call}\necho $? > ${sh(done)}\nsleep 600\n`);
    // by full path: only ever the stub
    real("new-session", "-d", "-s", session, ...sessionEnv, `exec ${sh(as)} ${sh(`${T}/hook-${session}.sh`)}`);
    for (const t0 = Date.now(); Date.now() - t0 < 15000 && !fs.existsSync(done); ) await sleep(50);
    real("kill-session", "-t", "=" + session);
    return (read(done) ?? "never ran").trim();
  };
  {
    const rc = await fire("seath", ["-e", "CLAUDE_RC_NAME=seath"], IDX);
    check("hook: a body's own session (named for the seat, the name in its own session environment) records its id",
      rc === "0" && id(idFile("seath")) === IDX, { rc, got: id(idFile("seath")) });
  }
  {
    fs.writeFileSync(idFile("seata"), IDA + "\n");
    const rc = await fire("trial", [], IDX);                 // started by hand: the name reaches it only from the global environment
    check("hook: a session started by hand, which has the seat's name only from the server's global environment, leaves the seat's id file alone",
      rc === "0" && id(idFile("seata")) === IDA, { rc, got: id(idFile("seata")), want: IDA, declined: read(idFile("seata") + ".declined") });
  }
  {
    fs.writeFileSync(idFile("seata"), IDA + "\n");
    const rc = await fire("trial2", ["-e", "CLAUDE_RC_NAME=seata"], IDX);
    check("hook: a session under another tmux name than the seat's leaves the seat's id file alone, even with the seat's name set for it",
      rc === "0" && id(idFile("seata")) === IDA, { rc, got: id(idFile("seata")), want: IDA, declined: read(idFile("seata") + ".declined") });
  }

  {
    // everything about the NAME checks out, and ps cannot say what this process descends from
    fs.writeFileSync(idFile("seatp"), IDA + "\n"); fs.writeFileSync(idFile("seatp") + ".consumed", "pending\n");
    fs.writeFileSync(T + "/ps-dead", "");
    const rc = await fire("seatp", ["-e", "CLAUDE_RC_NAME=seatp"], IDX, bin + "/claude", true);
    fs.rmSync(T + "/ps-dead");
    check("hook: the seat's own session, but nothing can show this process descends from the pane's: the id file and its note are left as they were",
      rc === "0" && read(idFile("seatp")) === IDA + "\n" && read(idFile("seatp") + ".consumed") === "pending\n",
      { rc, id: read(idFile("seatp")), consumed: read(idFile("seatp") + ".consumed") });
  }
  {
    // the positive match does not depend on the client being NAMED claude
    const rc = await fire("seatv", ["-e", "CLAUDE_RC_NAME=seatv"], IDX, "/bin/bash", true);
    check("hook: a client under another process name, shown to be the pane's own process, records its id", rc === "0" && id(idFile("seatv")) === IDX, { rc, got: id(idFile("seatv")) });
  }
  {
    // a session NAMED for the seat whose own environment tmux cannot show the name in
    fs.writeFileSync(idFile("seatg"), IDA + "\n");
    real("set-environment", "-g", "CLAUDE_RC_NAME", "seatg");
    const rc = await fire("seatg", [], IDX);
    real("set-environment", "-g", "CLAUDE_RC_NAME", "seata");
    check("hook: tmux cannot show the name in the session's own environment: unverified, nothing written, not even a note",
      rc === "0" && id(idFile("seatg")) === IDA && !fs.existsSync(idFile("seatg") + ".declined"), { rc, id: id(idFile("seatg")), declined: read(idFile("seatg") + ".declined") });
  }
  {
    // TMUX_PANE names a pane tmux cannot find, so nothing can say which session this is
    const r = spawnSync("/bin/bash", [sealed, hook], { env: { ...env, TMUX_PANE: "%99999", CLAUDE_RC_NAME: "madeup", CLAUDE_CODE_SESSION_ID: IDX }, input: "", encoding: "utf8" });
    check("hook: a pane whose session tmux cannot name is not verified, and nothing is recorded for the name it carries",
      r.status === 0 && !fs.readdirSync(home + "/.claude").some((n) => n.includes("madeup")) && /nothing recorded/.test(r.stderr), { status: r.status, wrote: read(idFile("madeup")), declined: read(idFile("madeup") + ".declined"), err: r.stderr });
  }

  // ---------------- the installer: whose values are these ----------------
  resetB();
  {
    const r = await fromInside("seata", dirA, { CLAUDE_RC_NAME: "seatb" }, ["--print-config"]);
    const c = config(r.stdout);
    check("installer: run inside body A for body B with only the name set, it resolves B's own title, folder and id file, and says what it ignored",
      c.NAME === "seatb" && c.TITLE === "Seat B" && c.WORKDIR === dirB && c.SESSION_FILE === idFile("seatb") && c.WAKE === "wake seatb"
      && /ignoring CLAUDE_RC_TITLE/.test(r.stderr) && /ignoring CLAUDE_RC_DIR/.test(r.stderr) && /ignoring CLAUDE_RC_SESSION_FILE/.test(r.stderr), { c, err: r.stderr });
  }
  {
    const r = await fromInside("seata", dirA, { CLAUDE_RC_NAME: "seatb", CLAUDE_RC_TITLE: "Renamed B" }, ["--print-config"]);
    const c = config(r.stdout);
    check("installer: a value passed for body B that differs from body A's still wins", c.TITLE === "Renamed B" && c.WORKDIR === dirB, { c, err: r.stderr });
  }
  {
    const r = await fromInside("seata", dirA, {}, ["--print-config"]);
    const c = config(r.stdout);
    check("installer: a body repairing itself keeps its own values", c.NAME === "seata" && c.TITLE === "Seat A" && c.WORKDIR === dirA && c.SESSION_FILE === idFile("seata")
      && !/ignoring/.test(r.stderr), { c, err: r.stderr });
  }
  resetB();
  {
    const r = await fromInside("seata", dirA, { CLAUDE_RC_NAME: "seatb", CLAUDE_CODE_SESSION_ID: IDA }, []);
    check("installer: the full run inside body A for body B installs B as B: B's session up, B's plist B's, both id files as they were",
      r.status === 0 && /not pinning/.test(r.stderr) && alive("seatb") && plistVal("seatb", "CLAUDE_RC_TITLE") === "Seat B" && plistVal("seatb", "CLAUDE_RC_DIR") === dirB
      && id(idFile("seatb")) === IDB && id(idFile("seata")) === IDA,
      { status: r.status, alive: alive("seatb"), title: plistVal("seatb", "CLAUDE_RC_TITLE"), dir: plistVal("seatb", "CLAUDE_RC_DIR"), b: id(idFile("seatb")), a: id(idFile("seata")), out: r.stdout, err: r.stderr });
  }

  // ---------------- the installer: never a kill of a body that is not the caller's ----------------
  // each caller here is outside tmux (a plain terminal, a desktop window) and is not body B
  // a refusal: non-zero, said, the body up, launchctl never asked, and EVERY file as it was
  const refused = (name, r, before) => { const diff = changed(before, snapshot()); check(name,
    r.status !== 0 && /REFUSING/.test(r.stderr) && alive("seatb") && diff.length === 0 && launchctlCalls() === "",
    { status: r.status, alive: alive("seatb"), filesChanged: diff, launchctl: launchctlCalls(), idfile: id(idFile("seatb")), out: r.stdout, err: r.stderr }); };
  const forB = { CLAUDE_RC_NAME: "seatb", CLAUDE_RC_DIR: dirB, CLAUDE_RC_RESUME: "1" };
  resetB();
  {
    fs.writeFileSync(idFile("seatb"), IDB2 + "\n");          // the recorded id is not the one the body was started on
    const before = snapshot();
    const r = fromOutside(dirB, forB, ["--no-pin"]);
    refused("installer: body B is on another conversation than its recorded id: refused, B stays up, nothing written", r, before);
  }
  resetB();
  {
    const before = snapshot();
    const r = fromOutside(dirB, { ...forB, CLAUDE_CODE_SESSION_ID: IDC }, []);   // another conversation's window, pinning itself over B
    refused("installer: another conversation run against body B's name: refused, B stays up, nothing written", r, before);
  }
  resetB();
  {
    const before = snapshot();
    const r = fromOutside(dirB, { ...forB, CLAUDE_CODE_SESSION_ID: IDA }, []);   // a conversation that lives in another folder
    refused("installer: a conversation from another folder run against body B: refused, and it is not left pinned in B's id file", r, before);
  }
  resetB();
  {
    const before = snapshot();
    const r = fromOutside(dirA, { CLAUDE_RC_NAME: "seatb", CLAUDE_RC_DIR: dirA, CLAUDE_RC_RESUME: "1", CLAUDE_CODE_SESSION_ID: IDA }, []);   // body A's conversation, which already has a body
    refused("installer: a conversation that already has a body, run against body B: refused, and it is not left pinned in B's id file", r, before);
  }
  resetB();
  if (!py) console.log("skip installer: the chain-tip case needs python3 (the installer follows a chain only when it has one)");
  else {
    transcript(dirB, IDT, JSON.stringify({ continues: IDB }) + "\n");   // IDT continues IDB: its opening lines name its parent
    const before = snapshot();
    const r = fromOutside(dirB, forB, ["--no-pin"]);
    refused("installer: body B's recorded conversation has a newer tip: refused, B stays up, nothing written", r, before);
  }
  fs.rmSync(`${projDir(dirB)}/${IDT}.jsonl`, { force: true });
  resetB();
  {
    const before = snapshot();
    const r = fromOutside(dirB, { ...forB, CLAUDE_CODE_SESSION_ID: IDC, CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }, ["--no-pin"]);
    refused("installer: a desktop window of ANOTHER conversation run against body B: refused, B stays up, nothing written", r, before);
  }
  resetB();
  const twin = { ...forB, CLAUDE_CODE_SESSION_ID: IDB, CLAUDE_CODE_ENTRYPOINT: "claude-desktop" };   // a window of the conversation body B runs
  {
    const r = fromOutside(dirB, twin, ["--defer"]);
    check("installer: --defer restarts nothing now, not even the caller's own body", r.status === 0 && alive("seatb") && id(idFile("seatb")) === IDB,
      { status: r.status, alive: alive("seatb"), out: r.stdout, err: r.stderr });
  }
  resetB();
  {
    // the one restart from outside that stays. no guard here to bring it back, so the run ends "did not come up"
    const r = fromOutside(dirB, twin, []);
    check("installer: a desktop window of the SAME conversation still restarts its own body", !alive("seatb") && id(idFile("seatb")) === IDB && /restarting it/.test(r.stdout),
      { status: r.status, alive: alive("seatb"), out: r.stdout, err: r.stderr });
  }

  // ---------------- the installer: the body is looked at again at the moment of the kill ----------------
  // the ps shim answers IDB the first time and IDD after: the client in B's pane was replaced mid-run
  resetB();
  {
    psPlan(IDB, IDD);
    const r = fromOutside(dirB, forB, ["--no-pin", "--defer"]);   // an unrelated caller; B was on its recorded id when judged
    check("installer: body B's client changes after it was judged, unrelated caller with --defer: no kill", r.status === 0 && alive("seatb"), { status: r.status, alive: alive("seatb"), out: r.stdout, err: r.stderr });
  }
  resetB();
  {
    psPlan(IDB, IDD);
    const r = fromOutside(dirB, forB, ["--no-pin"]);
    check("installer: the same without --defer: no kill", r.status === 0 && alive("seatb"), { status: r.status, alive: alive("seatb"), out: r.stdout, err: r.stderr });
  }
  resetB();
  {
    psPlan(IDB, IDD);
    const r = fromOutside(dirB, twin, []);                    // the caller's own body when judged, somebody else by the time of the kill
    check("installer: the caller's own body is replaced by another client before the kill: not killed, non-zero, said",
      r.status !== 0 && alive("seatb") && /NOT restarted/.test(r.stderr), { status: r.status, alive: alive("seatb"), out: r.stdout, err: r.stderr });
  }
  resetB();
  if (py) {
    // run from inside body B itself, whose conversation has a newer tip: the restart is its own and comes a few seconds later
    transcript(dirB, IDT, JSON.stringify({ continues: IDB }) + "\n");
    psPlan(IDB, IDD);                                        // ... and by then the pane holds another client
    const r = await fromInside("seatb", dirB, { CLAUDE_CODE_SESSION_ID: IDB }, []);
    await sleep(7000);
    check("installer: the delayed restart of the caller's own session looks again first, and leaves a pane that now holds another client", r.status === 0 && alive("seatb"),
      { status: r.status, alive: alive("seatb"), out: r.stdout, err: r.stderr });
    // THE DOCUMENTED REPAIR for a conversation that rolled to a new id: run the installer from the body itself
    resetB();
    const r2 = await fromInside("seatb", dirB, { CLAUDE_CODE_SESSION_ID: IDB }, []);
    let gone = false;
    for (const t0 = Date.now(); Date.now() - t0 < 12000 && !(gone = !alive("seatb")); ) await sleep(100);
    check("installer: run inside the body whose conversation rolled forward, it follows the chain and restarts itself onto the tip",
      r2.status === 0 && gone && id(idFile("seatb")) === IDT, { status: r2.status, gone, idfile: id(idFile("seatb")), tip: IDT, out: r2.stdout, err: r2.stderr });
    // and from a window still on the OLD id, the one the body runs: its own body, so it is restarted onto the tip
    resetB();
    const r3 = fromOutside(dirB, twin, []);
    check("installer: a window still on the id the body runs follows the chain and restarts that body onto the tip",
      !alive("seatb") && id(idFile("seatb")) === IDT && /replacing it/.test(r3.stdout), { status: r3.status, alive: alive("seatb"), idfile: id(idFile("seatb")), out: r3.stdout, err: r3.stderr });
    fs.rmSync(`${projDir(dirB)}/${IDT}.jsonl`, { force: true });
  }

  // ---------------- the doctor ----------------
  resetB();
  {
    const run = () => spawnSync("/bin/bash", [sealed, doctor, "seatb"], { env: { ...env, WB_SMALL_KB: "0" }, encoding: "utf8" });
    const good = run();
    fs.writeFileSync(idFile("seatb"), IDA + "\n");           // a real transcript, in body A's project folder
    const bad = run();
    check("doctor: an id file that names a transcript in the body's own project folder is healthy", good.status === 0, { out: good.stdout, err: good.stderr });
    check("doctor: an id file that names a transcript under another folder than the body's own is flagged",
      bad.status === 1 && /WRONG FOLDER/.test(bad.stdout) && bad.stdout.includes(path.basename(projDir(dirA))), { status: bad.status, out: bad.stdout, err: bad.stderr });
  }
} finally {
  real("kill-server");
  fs.rmSync(T, { recursive: true, force: true });
}
if (failures) { console.log("identity checks: " + failures + " failed"); process.exit(1); }
console.log("identity ok: a session that is not the seat's own never writes the seat's id file, an install for another body takes nothing from the caller's, and no body is killed by a caller that is not it");
