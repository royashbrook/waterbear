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
//        refuses, and so does a turn in flight in any OTHER body.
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
    // the script waits in whole seconds (3s polls for 90s, 10s before the rc look): make them short
    fs.writeFileSync(bin + "/sleep", "#!/bin/sh\nexec /bin/sleep 0.1\n", { mode: 0o755 });
    // a client's process name is the name of the file it was started from. a copy, not a
    // link: through a link tmux reports the name of the file the link points at. macOS kills
    // a copied system binary until the copy is signed again, so each one gets an ad-hoc signature.
    for (const n of [INSTALLED, OLD, "node"]) {
      fs.copyFileSync("/bin/sleep", ver + "/" + n); fs.chmodSync(ver + "/" + n, 0o755);
      spawnSync("/usr/bin/codesign", ["-f", "-s", "-", ver + "/" + n], { encoding: "utf8" });
      if (spawnSync(ver + "/" + n, ["0"]).status !== 0) throw new Error("cannot make a runnable client named " + n);
    }
    // the fake client: $1 = the file to become, $2 = busy | draft | idle
    fs.writeFileSync(T + "/client.sh", `#!/bin/sh
[ "$2" = busy ] && printf '* Working... (12s - esc to interrupt)\\n\\n'
printf -- '────────────────────────────────────────\\n'
if [ "$2" = draft ]; then printf '❯ half a thought\\n'; else printf '❯ \\n'; fi
printf -- '────────────────────────────────────────\\n  ? for shortcuts'
exec "$1" 600
`, { mode: 0o755 });

    // a body: what it runs now, and what the guard brings it back as
    const bodies = {};
    const start = (name) => real("new-session", "-d", "-s", name, "-x", "80", "-y", "24",
      `/bin/sh '${T}/client.sh' '${ver}/${bodies[name].next}' '${bodies[name].screen}'`);
    const alive = (name) => real("has-session", "-t", "=" + name).status === 0;
    const body = async (name, runs, screen = "idle", next = INSTALLED) => {
      bodies[name] = { next: runs, screen };
      if (alive(name)) real("kill-session", "-t", "=" + name);
      start(name);
      bodies[name] = { next, screen: "idle" };
      fs.writeFileSync(T + "/jobs", Object.keys(bodies).join("\n") + "\n");
      for (let i = 0; i < 100 && !real("capture-pane", "-p", "-t", name).stdout.includes("for shortcuts"); i++) await sleep(50);
    };
    const pane = (name, fmt) => real("list-panes", "-t", "=" + name, "-F", fmt).stdout.trim();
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
    // inside a pane: TMUX is set and TMUX_PANE names the pane.
    const run = (args, from) => new Promise((resolve) => {
      const env = { PATH: bin + ":/usr/bin:/bin", HOME: home, TMPDIR: T };
      if (from) { env.TMUX = T + "/not-the-socket,1,0"; env.TMUX_PANE = pane(from, "#{pane_id}"); }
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

  } finally {
    guarding = false;
    if (guardLoop) await guardLoop;
    real("kill-server");
    fs.rmSync(T, { recursive: true, force: true });
  }
  if (failures) { console.log("restart checks: " + failures + " failed"); process.exit(1); }
  console.log("restart ok: --self passes its own turn");
}
