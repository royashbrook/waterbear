// check-restart.mjs -- live checks for waterbear-restart.
//
// A private tmux server (`tmux -L <name> -f /dev/null`, its socket in a temp dir, killed at
// the end) holds fake bodies: each pane prints a composer box and then becomes a process
// whose NAME is what the test wants tmux to report as the running command ("2.1.300" for a
// native install, "node" for an npm one). A fake guard, a loop in this file, starts a body
// again when its session is gone, the way the real guard does. waterbear-restart, the real
// script, runs against that through stubs on PATH: `tmux` points every call at the private
// server, `launchctl` knows only the fake bodies, `claude --version` prints the installed
// version, and `sleep` is short. HOME is a temp dir. Nothing here touches a real session,
// a real launchd job or the real ~/.claude.
//
// The checks, by the issue they pin:
//   #48  --self on the body the caller is running inside: the caller's own turn is in
//        flight by definition, so that check is skipped for it. a busy composer still
//        refuses, and so does a turn in flight in any OTHER body. "the caller's body" is
//        TMUX_PANE and nothing else: missing or unknown is refused.
//        every target, self or not, is one exact session name and one pane: a session with
//        a second pane or window is refused before anything is read, and "oth" is not "other".
//   #39  a client that is not named by its version (npm, brew): --list says the version is
//        unknown and does not call it drift. a restart counts as back only for a process
//        named like a client with a composer on screen that is still there after the settle
//        wait, and says "registered" only when the registration line is on screen.
//        a native body is still held to the installed version.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const restart = path.join(here, "waterbear-restart");
const SERVER = "wbrestart-" + process.pid;
const INSTALLED = "2.1.300", OLD = "2.1.299";

await main();

async function main() {
  const which = spawnSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" });
  const realTmux = (which.stdout || "").trim();
  if (!realTmux) {
    // a skip is a pass nobody ran. the test job sets WB_REQUIRE_TMUX=1 so it cannot happen there.
    if (process.env.WB_REQUIRE_TMUX === "1") {
      console.log("restart checks FAILED: WB_REQUIRE_TMUX=1 and no tmux on PATH");
      process.exit(1);
    }
    console.log("restart checks SKIPPED: no tmux on PATH (they need a private tmux server)");
    return;
  }
  const base = fs.existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
  const T = fs.mkdtempSync(path.join(base, "wbrestart-"));
  const bin = T + "/bin", home = T + "/home", ver = T + "/ver";
  const user = os.userInfo().username;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const serverEnv = { ...process.env, TMUX_TMPDIR: T }; delete serverEnv.TMUX; delete serverEnv.TMUX_PANE;
  const real = (...args) => spawnSync(realTmux, ["-L", SERVER, "-f", "/dev/null", ...args], { env: serverEnv, encoding: "utf8" });
  let failures = 0;
  const check = (name, ok, detail) => {
    if (ok) console.log("ok   " + name);
    else { failures++; console.log("FAIL " + name + (detail === undefined ? "" : ": " + JSON.stringify(detail))); }
  };

  let guarding = true, guardLoop = null;
  try {
    for (const d of [bin, home + "/.claude", ver]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(bin + "/tmux", `#!/bin/sh\nTMUX_TMPDIR='${T}' exec '${realTmux}' -L '${SERVER}' "$@"\n`, { mode: 0o755 });
    // launchctl knows the bodies named in $T/jobs and nothing else
    fs.writeFileSync(bin + "/launchctl", `#!/bin/sh
[ "$1" = list ] || exit 1
if [ -z "\${2:-}" ]; then while read -r n; do printf -- '-\\t0\\tcom.${user}.claude-rc.%s\\n' "$n"; done < '${T}/jobs'; exit 0; fi
while read -r n; do [ "$2" = "com.${user}.claude-rc.$n" ] && exit 0; done < '${T}/jobs'
exit 1
`, { mode: 0o755 });
    fs.writeFileSync(bin + "/claude", `#!/bin/sh\necho '${INSTALLED} (Claude Code)'\n`, { mode: 0o755 });
    // the script waits in whole seconds (3s polls for 90s, 10s to settle before the rc look):
    // make them short, and keep the settle wait the long one so a client can die inside it
    fs.writeFileSync(bin + "/sleep", "#!/bin/sh\n[ \"$1\" = 10 ] && exec /bin/sleep 1.5\nexec /bin/sleep 0.05\n", { mode: 0o755 });
    // a client's process name is the name of the file it was started from. a copy, not a
    // link: through a link tmux reports the name of the file the link points at. macOS kills
    // a copied system binary until the copy is signed again, so each one gets an ad-hoc signature.
    for (const n of [INSTALLED, OLD, "node"]) {
      fs.copyFileSync("/bin/sleep", ver + "/" + n); fs.chmodSync(ver + "/" + n, 0o755);
      spawnSync("/usr/bin/codesign", ["-f", "-s", "-", ver + "/" + n], { encoding: "utf8" });
      if (spawnSync(ver + "/" + n, ["0"]).status !== 0) throw new Error("cannot make a runnable client named " + n);
    }
    fs.symlinkSync("/bin/sleep", ver + "/sleep");   // something that is not a client at all
    // the fake client: $1 = the file to become, $2 = what is on screen, $3 = seconds it lives
    //   busy   a turn in flight        draft  text in the composer      idle  an empty composer
    //   rc     idle, with the line a registered remote control prints   bare  no client screen
    fs.writeFileSync(T + "/client.sh", `#!/bin/sh
[ "$2" = bare ] && exec "$1" "$3"
[ "$2" = rc ] && printf "remote-control is active  https://claude.ai/code/session_wbtest01\\n\\n"
[ "$2" = busy ] && printf '* Working... (12s - esc to interrupt)\\n\\n'
printf -- '────────────────────────────────────────\\n'
if [ "$2" = draft ]; then printf '❯ half a thought\\n'; else printf '❯ \\n'; fi
printf -- '────────────────────────────────────────\\n  ? for shortcuts'
exec "$1" "$3"
`, { mode: 0o755 });

    // a body: what it runs now, and what the guard brings it back as
    const bodies = {};
    const start = (name) => real("new-session", "-d", "-s", name, "-x", "80", "-y", "24",
      `/bin/sh '${T}/client.sh' '${ver}/${bodies[name].next}' '${bodies[name].screen}' '${bodies[name].life}'`);
    const alive = (name) => real("has-session", "-t", "=" + name + ":").status === 0;
    const body = async (name, runs, screen = "idle", next = INSTALLED, nextScreen = "idle", nextLife = 600) => {
      bodies[name] = { next: runs, screen, life: 600 };
      if (alive(name)) real("kill-session", "-t", "=" + name);
      start(name);
      bodies[name] = { next, screen: nextScreen, life: nextLife };
      fs.writeFileSync(T + "/jobs", Object.keys(bodies).join("\n") + "\n");
      for (let i = 0; i < 100 && !real("capture-pane", "-p", "-t", name).stdout.includes("for shortcuts"); i++) await sleep(50);
    };
    const pane = (name, fmt) => real("list-panes", "-s", "-t", "=" + name + ":", "-F", fmt).stdout.trim();
    const trail = (name) => { try { return fs.readFileSync(home + "/.claude/rc-restart-" + name, "utf8"); } catch { return ""; } };

    const up = real("new-session", "-d", "-s", "keeper", "sleep 600");   // keeps the server up between bodies
    if (up.status !== 0) throw new Error("cannot start the private tmux server: " + up.stderr);
    guardLoop = (async () => {
      while (guarding) {
        for (const n of Object.keys(bodies)) if (guarding && !alive(n)) start(n);
        await sleep(100);
      }
    })();

    // run the real script. `from` = the body the caller is sitting in, as tmux tells a shell
    // inside a pane: TMUX is set and TMUX_PANE names the pane. { pane } instead of a name
    // sets TMUX_PANE to exactly that, or leaves it out when it is null.
    const run = (args, from) => new Promise((resolve) => {
      const env = { PATH: bin + ":/usr/bin:/bin", HOME: home, TMPDIR: T };
      if (from) env.TMUX = T + "/not-the-socket,1,0";
      if (typeof from === "string") env.TMUX_PANE = pane(from, "#{pane_id}");
      else if (from && from.pane) env.TMUX_PANE = from.pane;
      // not spawnSync: the fake guard above has to keep running while the script waits for it
      import("node:child_process").then(({ spawn }) => {
        const c = spawn("bash", [restart, ...args], { env });
        let out = "", err = "";
        c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
        c.on("exit", (status) => resolve({ status, out, err }));
      });
    });

    // ---------------- #48: --self and the caller's own turn ----------------
    await body("selfie", INSTALLED, "busy");
    await body("other", INSTALLED, "busy");
    {
      const r = await run(["selfie"], "selfie");
      check("#48 without --self the body you are inside is refused (2)", r.status === 2 && trail("selfie") === "", r);
    }
    {
      const r = await run(["other", "--self"], "selfie");
      check("#48 --self does not excuse a turn in flight in ANOTHER body (3, no kill)",
        r.status === 3 && /turn in flight/.test(r.err) && trail("other") === "", r);
    }
    {
      const r = await run(["other", "--self"]);
      check("#48 --self from outside tmux does not excuse a turn in flight either (3, no kill)",
        r.status === 3 && /turn in flight/.test(r.err) && trail("other") === "", r);
    }
    {
      // TMUX says "inside tmux" but nothing says which pane: tmux would answer with whatever
      // session it likes best, and that is not knowing. both bodies are tried so the answer
      // cannot depend on which one tmux picks.
      const rs = [await run(["other", "--self", "--dry-run"], { pane: null }), await run(["selfie", "--self", "--dry-run"], { pane: null })];
      check("#48 --self with TMUX set and no TMUX_PANE is refused (2): the caller's pane is not known, nothing is planned",
        rs.every((r) => r.status === 2 && /TMUX_PANE/.test(r.err) && !/would: kill/.test(r.out)), rs);
    }
    {
      // ANOTHER body, split: its busy client is the first pane, an idle composer is the
      // active one. the screen checks would read the idle pane and the kill would take the
      // busy client. refused on every path, before anything is looked at or planned.
      const extra = real("split-window", "-t", "other", "-P", "-F", "#{pane_id}", `/bin/sh '${T}/client.sh' '${ver}/node' idle 600`).stdout.trim();
      for (let i = 0; i < 100 && !real("capture-pane", "-p", "-t", extra).stdout.includes("for shortcuts"); i++) await sleep(50);
      const active = real("display-message", "-p", "-t", "=other:", "#{pane_id}").stdout.trim();
      const rs = [
        await run(["other", "--self", "--dry-run"], "selfie"),
        await run(["other", "--dry-run"]),
        await run(["other", "--self", "--dry-run"]),
        await run(["other", "--rc", "--dry-run"]),
        await run(["other"]),
      ];
      real("kill-pane", "-t", extra);
      check("#48 a target whose ACTIVE pane is an idle second pane while its client is busy in the first is refused on every path (2): from another body with --self, from outside with and without it, with --rc, and for real",
        extra !== "" && active === extra && rs.every((r) => r.status === 2 && /more than one pane/.test(r.err) && !/would:/.test(r.out)) && trail("other") === "", { active, extra, rs });
    }
    {
      // launchd knows a body "oth" that has no session. tmux, asked for "oth", would hand
      // back "other". an exact name must not.
      for (let i = 0; i < 100 && !real("capture-pane", "-p", "-t", "=other:").stdout.includes("for shortcuts"); i++) await sleep(50);
      fs.appendFileSync(T + "/jobs", "oth\n");
      const r = await run(["oth", "--dry-run"]), l = await run(["--list"]);
      const row = l.out.split("\n").find((x) => x.trim().startsWith("oth ")) || "";
      fs.writeFileSync(T + "/jobs", Object.keys(bodies).join("\n") + "\n");
      check("#48 a session named oth does not resolve to other: no session (1), nothing planned, and --list shows it as no session",
        r.status === 1 && /no tmux session 'oth'/.test(r.err) && !/would:/.test(r.out) && /no session/.test(row) && /pid \?/.test(row), { r, row });
    }
    {
      real("split-window", "-d", "-t", "selfie", "sleep 600");
      const [client, mine] = pane("selfie", "#{pane_id}").split("\n");
      const r = await run(["selfie", "--self", "--dry-run"], { pane: mine });
      real("kill-pane", "-t", mine);
      check("#48 --self from a second pane of the session is refused (2): the pane that would be killed is not the caller's",
        client && mine && r.status === 2 && /more than one pane/.test(r.err) && !/would: kill/.test(r.out), r);
    }
    {
      real("new-window", "-d", "-t", "selfie:", "sleep 600");
      const client = pane("selfie", "#{pane_id}").split("\n")[0];
      const r = await run(["selfie", "--self", "--dry-run"], { pane: client });
      real("kill-window", "-t", "selfie:1");
      check("#48 --self in a session with a second window is refused (2), even from the client's own pane",
        r.status === 2 && /more than one pane/.test(r.err) && !/would: kill/.test(r.out), r);
    }
    {
      const r = await run(["selfie", "--self", "--dry-run"], { pane: "%999" });
      check("#48 --self with a TMUX_PANE that names no pane is refused (2)", r.status === 2 && !/would: kill/.test(r.out), r);
    }
    {
      const before = pane("selfie", "#{pane_pid}");
      const r = await run(["selfie", "--self", "--why", "self roll"], "selfie");
      const after = pane("selfie", "#{pane_pid}");
      check("#48 --self on the caller's own body passes the gate while its own turn is in flight: trail written, client restarted",
        r.status === 0 && /self roll/.test(trail("selfie")) && before !== "" && after !== "" && after !== before, { ...r, before, after });
    }
    await body("selfie", INSTALLED, "draft");
    {
      const r = await run(["selfie", "--self", "--why", "must not happen"], "selfie");
      check("#48 --self still refuses a composer that holds text (3, no kill)",
        r.status === 3 && /composer/.test(r.err) && !/must not happen/.test(trail("selfie")), r);
    }

    // ---------------- #39: a client not named by its version ----------------
    for (const n of Object.keys(bodies)) { real("kill-session", "-t", "=" + n); delete bodies[n]; }
    await body("native", INSTALLED);
    await body("stale", OLD);
    await body("npm", "node", "idle", "node");
    {
      const r = await run(["--list"]);
      const row = (n) => r.out.split("\n").find((l) => l.trim().startsWith(n + " ")) || "";
      check("#39 --list: a native body on the installed version is not drift", row("native").includes("running " + INSTALLED) && !/DRIFT/.test(row("native")), r.out);
      check("#39 --list: a native body on an older version is DRIFT", row("stale").includes("running " + OLD) && /DRIFT/.test(row("stale")), r.out);
      check("#39 --list: a non-native body reads as version unknown, not as DRIFT",
        /running unknown/.test(row("npm")) && !/DRIFT/.test(row("npm")) && /non-native/.test(row("npm")), r.out);
    }
    {
      const before = pane("npm", "#{pane_pid}");
      const r = await run(["npm"]);
      const after = pane("npm", "#{pane_pid}");
      check("#39 a non-native body that comes back as a client with no registration line on screen: 0, and the output says came back, version and registration NOT verified",
        r.status === 0 && after !== "" && after !== before && /came back/.test(r.out) && /NOT verified/.test(r.out) && !/remote control registered/.test(r.out)
        && !new RegExp("up on " + INSTALLED.replaceAll(".", "\\.")).test(r.out), { ...r, before, after });
    }
    await body("npmrc", "node", "idle", "node", "rc");
    {
      const r = await run(["npmrc"]);
      check("#39 a non-native body that comes back with its registration line on screen: 0, remote control registered, version still unknown",
        r.status === 0 && /remote control registered/.test(r.out) && /unknown/.test(r.out) && !/NOT verified/.test(r.out), r);
    }
    await body("bare", "node", "idle", "sleep", "bare");
    {
      const r = await run(["bare"]);
      check("#39 a non-native body that comes back as a bare process, no client on screen, is a failure (1), never \"registered\"",
        r.status === 1 && /no client/.test(r.err) && !/registered|resuming/.test(r.out), r);
    }
    await body("blank", "node", "idle", "node", "bare");
    {
      const r = await run(["blank"]);
      check("#39 the right process name with no composer on screen is not a client either (1)",
        r.status === 1 && /no client/.test(r.err) && !/registered|resuming/.test(r.out), r);
    }
    await body("dies", "node", "idle", "node", "idle", 0.7);
    {
      const r = await run(["dies"]);
      check("#39 a non-native client that is gone again by the end of the settle wait is a failure (1)",
        r.status === 1 && /did not survive/.test(r.err) && !/registered|resuming/.test(r.out), r);
    }
    {
      const r = await run(["stale"]);
      check("#39 restart of a native body still waits for the installed version (0, running " + INSTALLED + ")",
        r.status === 0 && r.out.includes("running " + INSTALLED) && pane("stale", "#{pane_current_command}") === INSTALLED, r);
    }
    await body("stuck", OLD, "idle", OLD);
    {
      const r = await run(["stuck"]);
      check("#39 a native body that comes back on the old version is still a failure (1)",
        r.status === 1 && /no new pane on/.test(r.err), r);
    }
  } finally {
    guarding = false;
    if (guardLoop) await guardLoop;
    real("kill-server");
    fs.rmSync(T, { recursive: true, force: true });
  }
  if (failures) { console.log("restart checks: " + failures + " failed"); process.exit(1); }
  console.log("restart ok: --self passes its own turn from its own pane only; a non-native client is version unknown, and back only when a client is seen and stays");
}
