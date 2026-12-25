// check-pane.mjs -- live checks for everything that types into a body's pane.
//
// A private tmux server (its own socket, killed at the end) runs a fake client that draws
// a composer box the way the real one does: a rule, the prompt mark and the draft, a rule,
// a footer. The guard (cut from the installer's heredoc, as launchd would run it),
// waterbear-selfcmd and waterbear-pane are then run against it through a stub `tmux` on
// PATH that points every call at the private socket and can play a person typing at the
// worst moment, or a failing Enter. Nothing here touches a real session.
//
// The checks, by the bug they pin:
//   A  two writers on one pane: one text per submitted line, none lost, none glued
//   B  a person types between the look and the Enter: their text is never submitted
//   C  a draft that ends in a bare ">" or starts with a blank line is NOT an empty composer
//   D  a ring typed but never submitted is finished with one Enter, and a failing Enter
//      is not a delivery
//   E  control bytes in the text never reach the pane
// The "guard" and "selfcmd" checks run the shipped entry points, so they fail on a tree
// without the fix. The "pane" checks pin the helper's own exit codes and its lock.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const here = path.dirname(self);
const nb = "\u00a0", esc = "\x1b";

// ---- the fake client: `node check-pane.mjs --client <file>` inside the private pane ----
if (process.argv[2] === "--client") {
  const outFile = process.argv[3];
  let draft = "", gray = false, mid = false, menu = false, full = false, boxed = false, count = 0;
  const draw = () => {
    const cols = process.stdout.columns || 80;
    // the rule is drawn in the same gray as a suggestion, as a real theme may
    const rule = esc + "[38;5;240m" + "─".repeat(cols) + esc + "[39m";
    const mark = mid ? esc + "[38;5;240m❯" + nb + esc + "[39m" : "❯" + nb;
    const rows = [];
    for (const [i, line] of draft.split("\n").entries()) {
      const chunks = line.match(new RegExp(".{1," + (cols - 2) + "}", "gu")) || [""];
      for (const [j, chunk] of chunks.entries()) rows.push((i === 0 && j === 0 ? mark : "  ") + chunk);
    }
    if (draft === "" && gray) rows[0] = mark + esc + "[38;5;240msuggestion" + esc + "[0m";
    // fullscreen: the box shows 7 rows, the rest scroll off the top and the rule counts them
    const hidden = full ? Math.max(0, rows.length - 7) : 0;
    const top = hidden ? esc + "[38;5;240m" + ("─── ↑ " + hidden + " more ").padEnd(cols, "─") + esc + "[39m" : rule;
    const list = [rule, "❯ 1. Yes", "  2. No", ("─── ↓ 1 more ").padEnd(cols, "─")];   // a menu drawn in a box that scrolls
    const screen = menu
      ? ["Do you want to proceed?", "❯ 1. Yes", "  2. No", "", "Enter to confirm"]
      : boxed ? list
      : ["submitted " + count, "", top, ...rows.slice(hidden), rule, "  ? for shortcuts"];
    process.stdout.write(esc + "[H" + screen.map((l) => l + esc + "[K").join("\r\n") + esc + "[J");
  };
  process.stdout.on("resize", draw);                  // as the real one does
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (s) => {
    for (const ch of s) {
      const c = ch.codePointAt(0);
      if (c === 13) {                                  // Enter submits
        if (draft.trim() !== "") { fs.appendFileSync(outFile, JSON.stringify(draft) + "\n"); count++; }
        draft = "";
      } else if (c === 10) draft += "\n";              // ctrl-j: a newline in the draft
      else if (c === 27 || c === 21) draft = "";       // escape, ctrl-u: clear
      else if (c === 127) draft = draft.slice(0, -1);
      else if (c === 7) gray = !gray;                  // ctrl-g: show a gray suggestion when empty
      else if (c === 20) mid = !mid;                   // ctrl-t: the gray mid-turn prompt
      else if (c === 15) menu = !menu;                 // ctrl-o: a menu covers the composer
      else if (c === 6) full = !full;                  // ctrl-f: fullscreen, a box that scrolls
      else if (c === 16) boxed = !boxed;               // ctrl-p: that boxed menu
      else if (c >= 32) draft += ch;
    }
    draw();
  });
  draw();
} else {
  await main();
}

async function main() {
  const which = spawnSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" });
  const realTmux = (which.stdout || "").trim();
  if (!realTmux) {
    // a skip is a pass nobody ran. the test job sets WB_REQUIRE_TMUX=1 so it cannot happen there.
    if (process.env.WB_REQUIRE_TMUX === "1") {
      console.log("pane checks FAILED: WB_REQUIRE_TMUX=1 and no tmux on PATH");
      process.exit(1);
    }
    console.log("pane checks SKIPPED: no tmux on PATH (they need a private tmux server)");
    return;
  }
  const QUIET = Number(process.env.WB_TEST_QUIET || 1500);
  const base = fs.existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
  const T = fs.mkdtempSync(path.join(base, "wbtest-"));
  const sock = T + "/s", bin = T + "/bin", home = T + "/home";
  const out = T + "/submitted", out1 = T + "/submitted1", bell = T + "/bell", calls = T + "/calls", enters = T + "/enters";
  const locks = home + "/.claude/waterbear-locks";
  const pane = path.join(here, "waterbear-pane");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const real = (...args) => spawnSync(realTmux, ["-S", sock, ...args], { encoding: "utf8" });
  let failures = 0;
  const check = (name, ok, detail) => {
    if (ok) console.log("ok   " + name);
    else { failures++; console.log("FAIL " + name + (detail === undefined ? "" : ": " + JSON.stringify(detail))); }
  };

  try {
    fs.mkdirSync(bin); fs.mkdirSync(home + "/.local/bin", { recursive: true });
    // the stub tmux: every call goes to the private socket. its hooks, each a file:
    //   before-type / after-type  a person's keystrokes, sent just before / after the
    //                             machine's own literal text (one shot)
    //   after-type-key            the same, one named key (C-j: a newline typed by a person)
    //   fail-enter                every Enter send fails without reaching the pane
    //   enter-plan                one line per Enter, used up in order: "eat" reports success
    //                             without sending (a picker took it), "fail" fails
    //                             "scroll" too, and the box starts to scroll (its top row is hidden)
    //   switch-after-type         once the machine text is typed, every look at the pane is
    //                             followed by the session's active window changing to 1
    fs.writeFileSync(bin + "/tmux", `#!/bin/bash
T='${T}'; real='${realTmux}'
printf '%s\\n' "$*" >> "$T/calls"
lit=0; last=""
if [ "\${1:-}" = send-keys ]; then for a in "$@"; do [ "$a" = "-l" ] && lit=1; last="$a"; done; fi
if [ "$lit" = 1 ] && [ -s "$T/before-type" ]; then
  "$real" -S "$T/s" send-keys -t wbt -l "$(cat "$T/before-type")"; rm -f "$T/before-type"; sleep 0.3
fi
if [ "$lit" = 0 ] && [ "$last" = Enter ]; then
  printf 'x\\n' >> "$T/enters"
  [ -e "$T/fail-enter" ] && exit 1
  if [ -s "$T/enter-plan" ]; then
    plan="$(head -n 1 "$T/enter-plan")"; tail -n +2 "$T/enter-plan" > "$T/enter-plan.next"; mv -f "$T/enter-plan.next" "$T/enter-plan"
    [ "$plan" = eat ] && exit 0
    [ "$plan" = fail ] && exit 1
    [ "$plan" = scroll ] && { "$real" -S "$T/s" send-keys -t wbt:0 C-f; exit 0; }
  fi
fi
"$real" -S "$T/s" "$@"; rc=$?
if [ "$lit" = 1 ] && [ -s "$T/after-type" ]; then
  "$real" -S "$T/s" send-keys -t wbt -l "$(cat "$T/after-type")"; rm -f "$T/after-type"
fi
if [ "$lit" = 1 ] && [ -s "$T/after-type-key" ]; then
  "$real" -S "$T/s" send-keys -t wbt "$(cat "$T/after-type-key")"; rm -f "$T/after-type-key"
fi
if [ "$lit" = 1 ] && [ -e "$T/switch-after-type" ]; then : > "$T/typed"; fi
if [ "\${1:-}" = capture-pane ] && [ -e "$T/typed" ]; then "$real" -S "$T/s" select-window -t wbt:1; fi
exit $rc
`, { mode: 0o755 });
    // the guard's tick is a hard `sleep 10`. with the fast-tick file present it is 0.3s.
    fs.writeFileSync(bin + "/sleep", `#!/bin/sh
[ "$1" = 10 ] && [ -e '${T}/fast-tick' ] && exec /bin/sleep 0.3
exec /bin/sleep "$@"
`, { mode: 0o755 });
    fs.writeFileSync(bin + "/claude", "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(bin + "/curl", "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // the guard, as the installer writes it: the heredoc, and the pane helper beside it
    const install = fs.readFileSync(path.join(here, "waterbear-install"), "utf8");
    const heredoc = install.match(/^cat > "\$GUARD(?:\.new)?" <<'GUARD_EOF'\n([\s\S]*?)^GUARD_EOF$/m);
    if (!heredoc) throw new Error("cannot find the GUARD_EOF heredoc in waterbear-install");
    const guard = home + "/.local/bin/claude-rc-keepalive";
    fs.writeFileSync(guard, heredoc[1], { mode: 0o755 });
    if (fs.existsSync(pane)) fs.copyFileSync(pane, home + "/.local/bin/waterbear-pane");

    const env = { PATH: bin + ":/usr/bin:/bin", HOME: home, TMPDIR: T, WB_PANE_PAUSE: "0.2", WB_PANE_SETTLE: "1" };
    const serverEnv = { ...process.env }; delete serverEnv.TMUX; delete serverEnv.TMUX_PANE;
    const up = spawnSync(realTmux, ["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "wbt", "-x", "80", "-y", "24",
      `'${process.execPath}' '${self}' --client '${out}'`], { env: serverEnv, encoding: "utf8" });
    if (up.status !== 0) throw new Error("cannot start the private tmux server: " + up.stderr);
    real("new-window", "-d", "-t", "wbt:1", `'${process.execPath}' '${self}' --client '${out1}'`);
    real("new-session", "-d", "-s", "wbplain", "-x", "80", "-y", "24", "printf 'loading\\n'; sleep 600");
    // sized by hand: the helper leaves such a window alone, so every check below sees 80x24
    real("resize-window", "-t", "wbt:0", "-x", "80", "-y", "24");

    const screen = (win = 0) => real("capture-pane", "-p", "-t", "wbt:" + win).stdout;
    const box = (win = 0) => { // the lines between the two rules, as a person would read them
      const rows = screen(win).split("\n"), edges = rows.flatMap((r, i) => (r.startsWith("───") ? [i] : []));
      return edges.length < 2 ? null : rows.slice(edges[0] + 1, edges[1]).map((r) => r.replaceAll(nb, " ").trimEnd()).join("\n");
    };
    const waitFor = async (fn, ms = 5000) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (fn()) return true;
      return false;
    };
    if (!(await waitFor(() => screen().includes("? for shortcuts")))) throw new Error("the fake client never drew its composer");

    const human = (text, win = 0) => real("send-keys", "-t", "wbt:" + win, "-l", text);
    const key = (...k) => real("send-keys", "-t", "wbt:0", ...k);
    const submitted = (file = out) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    const count = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0);
    const reset = async () => {
      real("select-window", "-t", "wbt:0");
      key("C-u"); real("send-keys", "-t", "wbt:1", "C-u");
      for (const f of [out, out1, calls, enters, ...["before-type", "after-type", "after-type-key", "fail-enter", "enter-plan", "switch-after-type", "typed", "fast-tick"].map((h) => T + "/" + h)]) fs.rmSync(f, { force: true });
      fs.rmSync(locks, { recursive: true, force: true });
      await waitFor(() => box() === "❯");
    };
    // wait until the scripts under test have stopped calling tmux
    const settle = async (needs, cap = 40000) => {
      let size = -1, since = Date.now();
      for (const t0 = Date.now(); Date.now() - t0 < cap; await sleep(50)) {
        const s = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "";
        if (s.length !== size) { size = s.length; since = Date.now(); }
        else if (s.includes(needs) && Date.now() - since >= QUIET) return;
      }
    };
    // one pass of the guard over a doorbell file holding `content`, starting at offset 0.
    // returns the offset the guard left behind: what it counts as delivered.
    const startGuard = (content) => {
      fs.writeFileSync(bell, content); fs.writeFileSync(bell + ".offset", "0");
      fs.rmSync(home + "/.claude/rc-launches-wbt", { force: true });
      return spawn("bash", [guard], { env: { ...env, CLAUDE_RC_NAME: "wbt", CLAUDE_RC_DIR: T, CLAUDE_RC_DOORBELL: bell }, detached: true, stdio: ["ignore", "ignore", fs.openSync(T + "/guard.err", "w")] });
    };
    const stopGuard = (g) => {
      try { process.kill(-g.pid, "SIGKILL"); } catch {}
      return Number(fs.readFileSync(bell + ".offset", "utf8"));
    };
    const guardPass = async (content) => {
      const g = startGuard(content);
      await settle("capture-pane");
      return stopGuard(g);
    };
    const selfcmd = (text) => spawn("bash", [path.join(here, "waterbear-selfcmd"), text],
      { env: { ...env, TMUX: "1", TMUX_PANE: "wbt", WB_SCREEN_FILE: T + "/screen.txt" }, detached: true, stdio: "ignore" });
    const exited = (child) => new Promise((r) => child.on("exit", (code) => r(code)));
    const runPane = (args, extra = {}) => spawnSync("bash", [pane, ...args], { env: { ...env, ...extra }, encoding: "utf8" });
    const runPaneAsync = (args) => exited(spawn("bash", [pane, ...args], { env, stdio: "ignore" }));

    // ---------------- A: two writers, one pane ----------------
    await reset();
    {
      const g = startGuard("ring-a\n");
      await sleep(500);
      const s = selfcmd("/wbtest-a"), code = exited(s);
      await settle("capture-pane");
      await sleep(QUIET);
      await settle("capture-pane");
      stopGuard(g);
      try { process.kill(-s.pid, "SIGKILL"); } catch {}
      const got = submitted(), ring = "[doorbell] ring-a", cmd = "/wbtest-a";
      const rings = got.filter((l) => l === ring).length, cmds = got.filter((l) => l === cmd).length;
      check("A guard and selfcmd on one pane: every submitted line is one writer's text, the ring arrives once",
        got.every((l) => l === ring || l === cmd) && rings === 1 && (cmds === 1 || (cmds === 0 && (await code) === 4)), got);
    }
    await reset();
    {
      const texts = ["writer one", "writer two", "writer three", "writer four"];
      const codes = await Promise.all(texts.map((t) => runPaneAsync(["wbt", t])));
      check("A four writers through the helper: all return 0, four lines, none lost, none glued",
        codes.every((c) => c === 0) && JSON.stringify(submitted().sort()) === JSON.stringify([...texts].sort()), { codes, got: submitted() });
    }

    // ---------------- B: a person types between the look and the Enter ----------------
    await reset();
    {
      fs.writeFileSync(T + "/before-type", "hello ");
      const off = await guardPass("ring-b\n");
      check("B guard: a person starts typing after the look; nothing is submitted, the ring is not counted",
        submitted().length === 0 && off === 0 && (box() || "").includes("hello"), { got: submitted(), off, box: box() });
    }
    await reset();
    {
      fs.writeFileSync(T + "/after-type", " and me");
      const r = runPane(["wbt", "machine text"]);
      check("B helper: a person types after the machine text; exit 4, no Enter, nothing cleared",
        r.status === 4 && submitted().length === 0 && count(enters) === 0 && box() === "❯ machine text and me", { status: r.status, got: submitted(), box: box() });
    }

    // ---------------- C: a multi-line draft is not an empty composer ----------------
    await reset();
    {
      human("quote"); key("C-j"); human(">");
      const off = await guardPass("ring-c1\n");
      check("C guard: a draft ending in a bare > is not empty; nothing typed or submitted",
        submitted().length === 0 && off === 0 && box() === "❯ quote\n  >", { got: submitted(), off, box: box() });
      const r = runPane(["--state", "wbt"]);
      check("C helper: --state reads that draft as text (1)", r.status === 1, r.status);
    }
    await reset();
    {
      key("C-j"); human("second line");
      const off = await guardPass("ring-c2\n");
      check("C guard: a draft with a blank first line is not empty; nothing typed or submitted",
        submitted().length === 0 && off === 0 && box() === "❯\n  second line", { got: submitted(), off, box: box() });
      const r = runPane(["--state", "wbt"]);
      check("C helper: --state reads that draft as text (1)", r.status === 1, r.status);
    }

    // ---------------- D: typed but never submitted ----------------
    await reset();
    {
      human("[doorbell] ring-d");
      const off = await guardPass("ring-d\n");
      check("D guard: a ring left typed in the composer is finished with one Enter and counted once",
        JSON.stringify(submitted()) === JSON.stringify(["[doorbell] ring-d"]) && off === 7 && count(enters) === 1, { got: submitted(), off, enters: count(enters) });
    }
    await reset();
    {
      fs.writeFileSync(T + "/fail-enter", "");
      const off = await guardPass("ring-e\n");
      check("D guard: a failing Enter is not a delivery; the offset stays put",
        submitted().length === 0 && off === 0, { got: submitted(), off });
      fs.rmSync(T + "/fail-enter");
      const off2 = await guardPass("ring-e\n");
      check("D guard: the next tick submits that ring once, without typing it again",
        JSON.stringify(submitted()) === JSON.stringify(["[doorbell] ring-e"]) && off2 === 7, { got: submitted(), off: off2 });
    }
    await reset();
    {
      human("left behind");
      fs.writeFileSync(T + "/fail-enter", "");
      const failed = runPane(["wbt", "left behind"]);
      fs.rmSync(T + "/fail-enter"); fs.rmSync(enters, { force: true }); fs.rmSync(calls, { force: true });
      const r = runPane(["wbt", "left behind"]);
      const typedAgain = !fs.existsSync(calls) || fs.readFileSync(calls, "utf8").includes(" -l ");
      check("D helper: a failing Enter returns 5, then our own text in the box gets exactly one Enter and 0",
        failed.status === 5 && r.status === 0 && count(enters) === 1 && !typedAgain && JSON.stringify(submitted()) === JSON.stringify(["left behind"]),
        { failed: failed.status, status: r.status, enters: count(enters), typedAgain, got: submitted() });
    }

    // ---------------- E: control bytes never reach the pane ----------------
    await reset();
    {
      const ring = Buffer.from("ping a\rb\x1b[31mc\x00d\tz\n", "latin1");
      const off = await guardPass(ring);
      check("E guard: a ring with a CR, an ESC, a NUL and a tab is typed as one clean line",
        JSON.stringify(submitted()) === JSON.stringify(["[doorbell] ping a b[31mcd z"]) && off === ring.length, { got: submitted(), off });
    }
    await reset();
    {
      const s = selfcmd("one\ntwo");
      await exited(s);
      await settle("capture-pane");
      try { process.kill(-s.pid, "SIGKILL"); } catch {}
      check("E selfcmd: a newline inside the text does not split or submit early",
        JSON.stringify(submitted()) === JSON.stringify(["one two"]), submitted());
    }
    await reset();
    {
      const r = runPane(["wbt", "one\ntwo\rthree\x1b[31mfour\x7f\x01"]);
      check("E helper: newline, CR, ESC, DEL and a C0 byte are gone; one line, exit 0",
        r.status === 0 && JSON.stringify(submitted()) === JSON.stringify(["one two three[31mfour"]), { status: r.status, got: submitted() });
    }

    // ---------------- the lock ----------------
    await reset();
    {
      const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
      fs.mkdirSync(locks + "/wbt.lock", { recursive: true });
      fs.writeFileSync(locks + "/wbt.lock/owner." + dead, "");
      const r = runPane(["wbt", "after a dead owner"], { WB_PANE_LOCK_WAIT: "2" });
      check("lock: a lock left by a dead pid is taken over, and released after",
        r.status === 0 && JSON.stringify(submitted()) === JSON.stringify(["after a dead owner"]) && !fs.existsSync(locks + "/wbt.lock"), { status: r.status, got: submitted() });
    }
    await reset();
    {
      fs.mkdirSync(locks + "/wbt.lock", { recursive: true });
      fs.writeFileSync(locks + "/wbt.lock/owner." + process.pid, "");
      const r = runPane(["wbt", "must not appear"], { WB_PANE_LOCK_WAIT: "1" });
      check("lock: a lock held by a live pid returns 3 (busy) and nothing is typed",
        r.status === 3 && submitted().length === 0 && box() === "❯" && fs.existsSync(locks + "/wbt.lock/owner." + process.pid), { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      // pid 1 is alive on every host and belongs to root, so a plain user may not signal it.
      // "not allowed" is an answer about us, not about the owner: a sandboxed writer gets it
      // for every writer outside its sandbox.
      fs.mkdirSync(locks + "/wbt.lock", { recursive: true });
      fs.writeFileSync(locks + "/wbt.lock/owner.1", "");
      const r = runPane(["wbt", "must not appear"], { WB_PANE_LOCK_WAIT: "1" });
      check("lock: an owner we are not allowed to signal is alive; 3 (busy), nothing typed",
        r.status === 3 && submitted().length === 0 && box() === "❯" && fs.existsSync(locks + "/wbt.lock/owner.1"), { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      // mkdir(2) is atomic; the exit status of mkdir(1) is not everywhere. uutils mkdir 0.10
      // (Ubuntu 26.04) exits 0 when it loses the race, because the folder is there. this
      // stub answers that way every time, so a lock that trusts the answer lets everyone in.
      fs.writeFileSync(bin + "/mkdir", `#!/bin/sh
/bin/mkdir "$@" 2>/dev/null && exit 0
for a in "$@"; do last="$a"; done
[ -d "$last" ]
`, { mode: 0o755 });
      const texts = ["liar one", "liar two", "liar three"];
      const codes = await Promise.all(texts.map((t) => runPaneAsync(["wbt", t])));
      fs.rmSync(bin + "/mkdir");
      check("lock: a mkdir that says yes when the folder is already there still lets one writer in at a time",
        codes.every((c) => c === 0) && JSON.stringify(submitted().sort()) === JSON.stringify([...texts].sort()) && !fs.existsSync(locks + "/wbt.lock"), { codes, got: submitted(), box: box() });
    }
    await reset();
    {
      // two owner files in one lock: a live owner, and one left by a writer that died. the
      // dead one sorts first, and taking it over must not put a second writer in.
      fs.mkdirSync(locks + "/wbt.lock", { recursive: true });
      fs.writeFileSync(locks + "/wbt.lock/owner.0", "");
      fs.writeFileSync(locks + "/wbt.lock/owner." + process.pid, "");
      const r = runPane(["wbt", "must not appear"], { WB_PANE_LOCK_WAIT: "1" });
      check("lock: a dead owner's file beside a live owner's is not a way in; 3 (busy), nothing typed",
        r.status === 3 && submitted().length === 0 && box() === "❯" && fs.existsSync(locks + "/wbt.lock/owner." + process.pid), { status: r.status, got: submitted(), box: box() });
    }

    // ---------------- the helper's other answers ----------------
    await reset();
    {
      const states = [];
      states.push(runPane(["--state", "wbt"]).status);                    // empty: 0
      key("C-g"); await waitFor(() => (box() || "").includes("suggestion"));
      states.push(runPane(["--state", "wbt"]).status);                    // gray suggestion: 0
      const typed = runPane(["wbt", "into a suggestion"]).status;         // and it can be typed into
      key("C-g"); key("C-t"); await sleep(200);
      states.push(runPane(["--state", "wbt"]).status);                    // gray prompt alone: 0
      human("draft"); await waitFor(() => (box() || "").includes("draft"));
      states.push(runPane(["--state", "wbt"]).status);                    // gray prompt then typing: 1
      const busy = runPane(["wbt", "must not appear"]).status;            // 1, nothing typed
      const kept = box();
      key("C-t"); key("C-u");
      states.push(runPane(["--state", "wbplain"]).status);                // no composer: 2
      const none = runPane(["wbplain", "must not appear"]).status;
      check("helper: empty, gray suggestion and gray prompt read 0, a draft 1, no composer 2; only an empty box is typed into",
        JSON.stringify(states) === JSON.stringify([0, 0, 0, 1, 2]) && typed === 0 && busy === 1 && none === 2 && kept === "❯ draft"
        && JSON.stringify(submitted()) === JSON.stringify(["into a suggestion"]), { states, typed, busy, none, kept, got: submitted() });
    }
    await reset();
    {
      const long = Array.from({ length: 40 }, (_, i) => "word" + i).join(" ");
      const r = runPane(["wbt", long]);
      check("helper: a line long enough to wrap in the box is still recognised and submitted",
        r.status === 0 && JSON.stringify(submitted()) === JSON.stringify([long]), { status: r.status, got: submitted() });
    }

    // ---------------- a box that scrolls ----------------
    await reset();
    {
      const tall = "[doorbell] " + "x".repeat(8 * 78 - 11);
      key("C-f");
      const first = runPane(["wbt", tall]);
      const state = runPane(["--state", "wbt"]).status;
      const again = runPane(["wbt", "the next ring"]);
      const shown = screen();
      key("C-u"); key("C-f");
      check("scrolled: a text taller than the box is not submitted (4), and the box then reads as text (1), not as no composer",
        first.status === 4 && state === 1 && again.status === 1 && shown.includes("↑ 1 more") && count(enters) === 0 && submitted().length === 0,
        { first: first.status, state, again: again.status, enters: count(enters), got: submitted() });
    }
    await reset();
    {
      // a person gets one full row in before our text. it scrolls off, and what is left on
      // screen is exactly our text.
      const seven = "[doorbell] " + "y".repeat(7 * 78 - 11);
      key("C-f");
      fs.writeFileSync(T + "/before-type", "t".repeat(78));
      const r = runPane(["wbt", seven]);
      const shown = screen();
      key("C-u"); key("C-f");
      check("scrolled: a row above the visible ones is not ours to send, even when the visible rows are exactly our text; exit 4, no Enter",
        r.status === 4 && shown.includes("↑ 1 more") && !shown.includes("ttt") && count(enters) === 0 && submitted().length === 0,
        { status: r.status, enters: count(enters), got: submitted() });
    }

    await reset();
    {
      const typed = () => fs.existsSync(calls) && fs.readFileSync(calls, "utf8").includes(" -l ");
      key("C-p"); await waitFor(() => screen().includes("↓ 1 more"));
      const menu = [runPane(["--state", "wbt"]).status, runPane(["wbt", "no"]).status, runPane(["--force", "wbt", "no"]).status];
      const menuKeys = typed() || count(enters) > 0;
      key("C-p"); key("C-f"); human("z".repeat(8 * 78)); await waitFor(() => screen().includes("↑ 1 more"));
      const draft = runPane(["--force", "wbt", "no"]).status;
      const draftKeys = typed() || count(enters) > 0;
      key("C-u"); key("C-f");
      check("scrolled: a menu in a box that scrolls is a menu (2), and --force types into neither it nor a draft that is partly off screen",
        JSON.stringify(menu) === "[2,2,2]" && !menuKeys && draft === 1 && !draftKeys && submitted().length === 0, { menu, menuKeys, draft, draftKeys, got: submitted() });
    }

    // ---------------- a window nobody is attached to is made big enough ----------------
    await reset();
    {
      const tall = "[doorbell] " + "x".repeat(8 * 78 - 11);
      const size = () => real("display-message", "-p", "-t", "wbt:0", "#{window_width}x#{window_height} #{session_attached}").stdout.trim();
      real("set-option", "-w", "-u", "-t", "wbt:0", "window-size");
      key("C-f");
      // a person attaches with a small terminal: their window is not resized under them
      real("new-session", "-d", "-s", "person", "-x", "80", "-y", "24", "env -u TMUX -u TMUX_PANE '" + realTmux + "' -S '" + sock + "' attach -t wbt");
      await waitFor(() => size().endsWith(" 1"));
      const before = size(), held = runPane(["wbt", tall]).status, during = size();
      key("C-u"); real("kill-session", "-t", "person");
      await waitFor(() => size().endsWith(" 0"));
      const left = size(), sent = runPane(["wbt", tall]).status, after = size();
      const option = real("show-options", "-w", "-t", "wbt:0", "window-size").stdout.trim();
      key("C-f"); real("resize-window", "-t", "wbt:0", "-x", "80", "-y", "24");
      check("size: an attached window is left alone; once they detach it is grown before typing, the tall ring is sent, and no size option is left behind",
        before === during && held === 4 && left.startsWith("80x") && sent === 0 && after === "200x50 0" && option === "" && JSON.stringify(submitted()) === JSON.stringify([tall]),
        { before, held, during, left, sent, after, option, got: submitted().length });
    }

    await reset();
    {
      real("set-option", "-w", "-t", "wbt:0", "window-size", "smallest");
      const r = runPane(["wbt", "short ring"]);
      const size = real("display-message", "-p", "-t", "wbt:0", "#{window_width}x#{window_height}").stdout.trim();
      const option = real("show-options", "-w", "-v", "-t", "wbt:0", "window-size").stdout.trim();
      real("resize-window", "-t", "wbt:0", "-x", "80", "-y", "24");
      check("size: a window with a window-size of its own keeps its size and its option",
        r.status === 0 && size === "80x24" && option === "smallest", { status: r.status, size, option });
    }

    // ---------------- the pane is pinned ----------------
    await reset();
    {
      human("a draft in the other window", 1);
      fs.writeFileSync(T + "/switch-after-type", "");
      const r = runPane(["wbt", "pinned ring"]);
      const here0 = submitted(), there = submitted(out1);
      check("pinned: the active window changes after the second look; Enter still goes to the pane that was typed into",
        there.length === 0 && box(1) === "❯ a draft in the other window"
        && ((r.status === 0 && JSON.stringify(here0) === JSON.stringify(["pinned ring"])) || (r.status !== 0 && here0.length === 0)),
        { status: r.status, here: here0, there, other: box(1) });
    }

    // ---------------- "exactly our text" keeps its spaces ----------------
    await reset();
    {
      human("/r c");
      const r = runPane(["wbt", "/rc"]);
      check("exact: '/r c' in the box is not '/rc'; exit 1, no Enter, nothing typed",
        r.status === 1 && submitted().length === 0 && count(enters) === 0 && box() === "❯ /r c", { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      human("first half"); key("C-j"); human("second half");
      const r = runPane(["wbt", "first half second half"]);
      check("exact: a person's two-line draft is not our one line; exit 1, no Enter",
        r.status === 1 && submitted().length === 0 && count(enters) === 0, { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      const long = "[doorbell] " + Array.from({ length: 40 }, (_, i) => "word" + i).join(" ");
      human(long); await waitFor(() => (box() || "").includes("word39"));
      const r = runPane(["wbt", long]);
      const typedAgain = !fs.existsSync(calls) || fs.readFileSync(calls, "utf8").includes(" -l ");
      check("retry: a ring found already typed across several rows cannot be proven ours; exit 1, no Enter, not typed again",
        r.status === 1 && count(enters) === 0 && !typedAgain && submitted().length === 0, { status: r.status, enters: count(enters), typedAgain, got: submitted() });
    }
    await reset();
    {
      const first = "check " + "x".repeat(58);
      human(first); key("C-j"); human("again");
      const r = runPane(["wbt", first + " again"]);
      check("retry: a person's two-row draft whose rows spell our one-line text is theirs; exit 1, no Enter",
        r.status === 1 && count(enters) === 0 && submitted().length === 0, { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      fs.writeFileSync(T + "/after-type-key", "C-j");
      const r = runPane(["wbt", "machine text"]);
      check("second look: a newline typed after the machine text adds a row; exit 4, no Enter",
        r.status === 4 && count(enters) === 0 && submitted().length === 0, { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      key("C-j"); await sleep(200);
      const state = runPane(["--state", "wbt"]).status;
      const r = runPane(["wbt", "machine text"]);
      check("a composer holding only a typed newline is not empty; exit 1, nothing typed",
        state === 1 && r.status === 1 && submitted().length === 0 && !(box() || "").includes("machine"), { state, status: r.status, box: box() });
    }

    // ---------------- a │ somebody typed is content ----------------
    await reset();
    {
      human("[doorbell] notice│");
      const r = runPane(["wbt", "[doorbell] notice"]);
      check("bar: a │ already in the box is content, so the box is not ours; exit 1, no Enter",
        r.status === 1 && count(enters) === 0 && submitted().length === 0, { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      fs.writeFileSync(T + "/after-type", "│");
      const r = runPane(["wbt", "[doorbell] notice"]);
      check("bar: a │ typed after the machine text is seen by the second look; exit 4, no Enter",
        r.status === 4 && count(enters) === 0 && submitted().length === 0 && box() === "❯ [doorbell] notice│", { status: r.status, got: submitted(), box: box() });
    }

    // ---------------- --twice reports what happened ----------------
    await reset();
    {
      fs.writeFileSync(T + "/enter-plan", "eat\nfail\n");
      const r = runPane(["--twice", "wbt", "/help"]);
      check("twice: the picker eats the first Enter and the second send fails; exit 5, not 0",
        r.status === 5 && submitted().length === 0 && box() === "❯ /help", { status: r.status, got: submitted(), box: box() });
    }
    await reset();
    {
      fs.writeFileSync(T + "/enter-plan", "eat\neat\n");
      const r = runPane(["--twice", "wbt", "/help"]);
      check("twice: both Enters change nothing and the text is still in the box; exit 4, said on stderr",
        r.status === 4 && /still/.test(r.stderr) && submitted().length === 0 && box() === "❯ /help", { status: r.status, err: r.stderr, got: submitted() });
    }
    await reset();
    {
      fs.writeFileSync(T + "/enter-plan", "eat\n");
      const r = runPane(["--twice", "wbt", "/help"]);
      check("twice: the second Enter submits; exit 0, two Enters, one line",
        r.status === 0 && count(enters) === 2 && JSON.stringify(submitted()) === JSON.stringify(["/help"]), { status: r.status, enters: count(enters), got: submitted() });
    }

    {
      const tall = "x".repeat(8 * 78), got = [];
      for (const plan of ["scroll\n", "eat\nscroll\n"]) {
        await reset();
        fs.writeFileSync(T + "/enter-plan", plan);
        const r = runPane(["--twice", "wbt", tall]);
        got.push([r.status, count(enters), screen().includes("↑ 1 more")]);
        key("C-u"); key("C-f");
      }
      check("twice: the text is still there but partly off screen, after the first Enter or after the second; exit 4 both times, and no Enter into a box we cannot see",
        JSON.stringify(got) === JSON.stringify([[4, 1, true], [4, 2, true]]), got);
    }

    // ---------------- a placeholder is proven by its styling ----------------
    await reset();
    {
      human('Try "check later"');
      const state = runPane(["--state", "wbt"]).status;
      const r = runPane(["wbt", "[doorbell] sample"]);
      check("placeholder: a typed draft that starts with Try \" is real input; exit 1, nothing typed after it",
        state === 1 && r.status === 1 && submitted().length === 0 && box() === '❯ Try "check later"', { state, status: r.status, got: submitted(), box: box() });
    }

    // ---------------- the guard says when a ring is stuck, once ----------------
    await reset();
    {
      key("C-o"); await waitFor(() => screen().includes("Do you want to proceed?"));
      fs.writeFileSync(T + "/fast-tick", "");
      const g = startGuard("ring-f\n");
      await sleep(4000);                                   // a menu on screen for several ticks
      const during = fs.readFileSync(T + "/guard.err", "utf8").split("\n").filter(Boolean);
      key("C-o");
      await waitFor(() => submitted().length === 1, 8000);
      await sleep(500);
      const off = stopGuard(g);
      const log = fs.readFileSync(T + "/guard.err", "utf8").split("\n").filter(Boolean);
      const tries = Number((log[1] || "").match(/(\d+) tries/)?.[1] || 0);
      check("guard log: a menu over the composer for several ticks gives one line when the deferral starts and one when it ends",
        during.length === 1 && /deferred/.test(during[0]) && /exit 2/.test(during[0]) && log.length === 2 && /delivered/.test(log[1]) && tries >= 3
        && JSON.stringify(submitted()) === JSON.stringify(["[doorbell] ring-f"]) && off === 7, { log, off, got: submitted() });
    }

    // ---------------- no tmux: skip by default, fail when the job requires it ----------------
    {
      fs.mkdirSync(T + "/empty");
      const run = (extra) => spawnSync(process.execPath, [self], { env: { PATH: T + "/empty", ...extra }, encoding: "utf8" });
      const skip = run({}), must = run({ WB_REQUIRE_TMUX: "1" });
      check("no tmux: skipped without WB_REQUIRE_TMUX, a failure with it",
        skip.status === 0 && /SKIPPED/.test(skip.stdout) && must.status === 1 && /FAILED/.test(must.stdout), { skip: skip.status, must: must.status });
    }
  } finally {
    real("kill-server");
    fs.rmSync(T, { recursive: true, force: true });
  }
  if (failures) { console.log("pane checks: " + failures + " failed"); process.exit(1); }
  console.log("pane ok: one writer at a time, one pinned pane, Enter only on a box that held exactly our text");
}
