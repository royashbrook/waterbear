// Run the shipped composer rule on captured text, without a live tmux session.
// There is ONE copy of the rule, in waterbear-pane; the guard, restart and selfcmd call it.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

const esc = "\x1b", nb = "\u00a0";
const gray = esc + "[38;5;240msuggestion" + esc + "[0m";
const midTurn = esc + "[38;5;240m❯" + nb + esc + "[39m";
const rule = "─".repeat(40), grayRule = esc + "[38;5;240m" + rule + esc + "[39m";
// the composer as it sits at the bottom of a pane: transcript, rule, content, rule, footer
const boxed = (content, edge = rule) => ["⏺ earlier output", "> a quoted line up in the transcript", "", edge, content, edge, "  ? for shortcuts"].join("\n");
let failures = 0;

const dir = new URL("./", import.meta.url);
const source = readFileSync(new URL("waterbear-pane", dir), "utf8");
const [, program] = source.match(/awk -v nb="\$nbsp" -v esc="\$esc" '([^']+)'/);
const [empty, busy, missing] = [0, 1, 2];
for (const [label, input, expected] of [
  ["blank", boxed("❯" + nb), empty],
  ["faint", boxed("❯ \x1b[2msuggestion\x1b[0m"), empty],
  ["gray", boxed("❯" + nb + gray), empty],
  ["gray prompt", boxed(midTurn), empty],
  ["gray prompt then typing", boxed(midTurn + "draft"), busy],
  ["last prompt has text", boxed("> \n" + midTurn + "draft"), busy],
  ["gray prompt and suggestion", boxed(midTurn + gray), empty],
  ["ascii prompt in gray", boxed("\x1b[38;5;240m> \x1b[39m"), empty],
  ["typed prefix", boxed("❯ draft" + gray), busy],
  ["typed suffix", boxed("❯ " + gray + "draft"), busy],
  ["different color", boxed("❯ \x1b[38;5;241mdraft"), busy],
  ["plain", boxed("❯ suggestion"), busy],
  // a placeholder is proven by its styling. the same words in the default colour were typed.
  ["placeholder, faint", boxed('❯ \x1b[2mTry "fix the tests"\x1b[0m'), empty],
  ["placeholder, gray", boxed('❯' + nb + '\x1b[38;5;240mTry "fix the tests"\x1b[39m'), empty],
  ["placeholder, another gray", boxed('❯' + nb + '\x1b[38;5;245mTry "fix the tests"\x1b[39m'), empty],
  ["placeholder, rgb gray", boxed('❯' + nb + '\x1b[38;2;136;136;136mTry "fix the tests"\x1b[39m'), empty],
  ["queued placeholder, gray", boxed("❯" + nb + "\x1b[38;5;245mPress up to edit queued messages\x1b[39m"), empty],
  ["placeholder words typed plain", boxed('❯ Try "check later"'), busy],
  ["queued placeholder words typed plain", boxed("❯ Press up to edit queued messages"), busy],
  ["placeholder words in bold only", boxed('❯ \x1b[1mTry "check later"\x1b[0m'), busy],
  ["gray placeholder, then typed text", boxed('❯' + nb + '\x1b[38;5;245mTry "x"\x1b[39m typed'), busy],
  ["other gray text is not a placeholder", boxed("❯" + nb + "\x1b[38;5;245mdraft\x1b[39m"), busy],
  ["rule drawn in gray", boxed("❯" + nb, grayRule), empty],
  ["rule drawn in gray, draft", boxed("❯ draft", grayRule), busy],
  // the composer has no side borders, so a │ is something a person typed
  ["a bar after the draft", boxed("❯ draft│"), busy],
  ["a bar alone", boxed("❯ │"), busy],
  ["a bar at the start of a second row", boxed("❯ draft\n│"), busy],
  ["a box with corners and sides is not the composer", ["╭" + rule + "╮", "│ >" + nb + "        │", "╰" + rule + "╯"].join("\n"), missing],
  // SGR parameters are parsed: 2 is faint only as its own parameter, never as an
  // argument of 38 / 48 / 58. coloured text is real input.
  ["faint alone", boxed("❯ \x1b[2mdraft\x1b[0m"), empty],
  ["faint with bold", boxed("❯ \x1b[1;2mdraft\x1b[0m"), empty],
  ["faint switched off again", boxed("❯ \x1b[2m\x1b[22mdraft\x1b[0m"), busy],
  // tmux writes a style only where it changes, so it carries over from the line above
  ["rule colour reset on the composer line", ["\x1b[38;5;245m" + rule, "\x1b[39m❯" + nb, "\x1b[38;5;245m" + rule].join("\n"), empty],
  ["rule colour reset, then a draft", ["\x1b[38;5;245m" + rule, "\x1b[39m❯ draft", "\x1b[38;5;245m" + rule].join("\n"), busy],
  ["faint carried onto a second row", boxed("❯" + nb + "\x1b[2m\n  ghost\x1b[0m"), busy],
  ["truecolor with a 2 in it", boxed("❯ \x1b[38;2;255;128;64mdraft\x1b[0m"), busy],
  ["palette colour 2", boxed("❯ \x1b[38;5;2mdraft\x1b[0m"), busy],
  ["background truecolor", boxed("❯ \x1b[48;2;80;90;100mdraft\x1b[0m"), busy],
  ["underline colour 2", boxed("❯ \x1b[58;5;2mdraft\x1b[0m"), busy],
  ["truecolor gray is not faint", boxed("❯ \x1b[38;2;2;2;2mdraft\x1b[0m"), busy],
  ["placeholder words in a colour that is not gray", boxed('❯' + nb + '\x1b[38;5;129mTry "check later"\x1b[39m'), busy],
  ["placeholder words in truecolor orange", boxed('❯' + nb + '\x1b[38;2;255;128;64mTry "check later"\x1b[39m'), busy],
  ["placeholder words on a coloured background only", boxed('❯' + nb + '\x1b[48;5;240mTry "check later"\x1b[49m'), busy],
  // every line in the box counts, not only the last one that starts with the mark
  ["draft ends in a bare >", boxed("❯ a quote\n  >"), busy],
  ["draft ends in a bare prompt mark", boxed("❯ text\n❯" + nb), busy],
  ["blank first line, text on the second", boxed("❯" + nb + "\n  second line"), busy],
  ["text, then blank lines", boxed("❯ text\n\n"), busy],
  ["a typed newline and nothing else", boxed("❯" + nb + "\n  "), busy],
  ["a placeholder is one line, not the first of several", boxed('❯ Try "this"\n  and more'), busy],
  ["menu row in the box", boxed("❯ 1. Yes\n  2. No"), missing],
  ["box without the prompt mark", boxed("Do you want to proceed?"), missing],
  ["no box, bare prompt line", "❯" + nb, missing],
  ["no prompt", "loading", missing],
]) {
  const result = spawnSync("awk", ["-v", "nb=" + nb, "-v", "esc=" + esc, program], { input: input + "\n" });
  if (result.status !== expected || result.stderr.length) {
    console.error(label, "expected", expected, "got", result.status, result.stderr.toString());
    failures++;
  }
}

// one copy, and one typing path. a second copy of the rule is how the four drifted apart,
// and a writer that types text on its own is a writer outside the lock.
const scripts = readdirSync(dir).filter((f) => !f.startsWith("check-"));
const holding = (needle) => scripts.filter((f) => readFileSync(new URL(f, dir), "utf8").includes(needle));
for (const needle of ["gsub(nb", "-v nb=", "p240", "(>|❯)", "capture-pane -pe"]) {
  const found = holding(needle);
  if (found.length !== 1 || found[0] !== "waterbear-pane") {
    console.error("the composer rule must live in waterbear-pane only;", JSON.stringify(needle), "found in", found);
    failures++;
  }
}
const install = readFileSync(new URL("waterbear-install", dir), "utf8");
const [, guard] = install.match(/^cat > "\$GUARD(?:\.new)?" <<'GUARD_EOF'$([\s\S]*?)^GUARD_EOF$/m);
// the guard's only literal typing left is the first-launch wake, before any doorbell runs
const literal = (text) => text.split("\n").filter((l) => /send-keys .*-l /.test(l) && !/^\s*#/.test(l));
if (literal(guard).length !== 1 || !literal(guard)[0].includes('"$NUDGE"')) {
  console.error("the guard types text outside waterbear-pane:", literal(guard));
  failures++;
}
if (!guard.includes('"$PANE" "$NAME" "[doorbell] $msg"') || !install.includes('mv -f "$BIN_DIR/waterbear-pane.new" "$BIN_DIR/waterbear-pane"')) {
  console.error("the guard must ring through waterbear-pane, and the installer must put it beside the guard");
  failures++;
}
// --force is a person's flag. the guard and restart never pass it; selfcmd passes it only
// from its own --force, which a person typed.
const restart = readFileSync(new URL("waterbear-restart", dir), "utf8");
const selfcmd = readFileSync(new URL("waterbear-selfcmd", dir), "utf8");
const forced = (text) => text.split("\n").filter((l) => l.includes('"$PANE"') && l.includes("--force"));
const forceSet = selfcmd.split("\n").filter((l) => /FORCE=1/.test(l));
if (forced(guard).length || forced(restart).length || /--force/.test(guard)
  || forced(selfcmd).length !== 1 || !selfcmd.includes('if [ "$FORCE" -eq 1 ]; then\n    "$PANE" --twice --force "$TARGET" "$TEXT"')
  || forceSet.length !== 1 || !/^\s*--force\)\s+FORCE=1; shift ;;$/.test(forceSet[0])) {
  console.error("--force must stay a manual flag: never in the guard or restart, and in selfcmd only behind its own --force");
  failures++;
}
// the places that type without waterbear-pane are named where they are, and in its header
for (const [where, text, words] of [
  ["waterbear-pane header", source, ["first-launch wake", "Resume from summary", "Up Up Enter, Escape", "selfcmd --keys"]],
  ["guard", guard, ["NOT through waterbear-pane: the first-launch wake", "NOT through waterbear-pane: a menu choice"]],
  ["waterbear-restart", restart, ["NOT through waterbear-pane: menu navigation"]],
  ["waterbear-selfcmd", selfcmd, ["NOT through waterbear-pane: named keys for a modal"]],
]) {
  for (const w of words) if (!text.includes(w)) { console.error(where, "no longer names its exception:", w); failures++; }
}
// menu keys stay out of the helper: it is only ever handed text
for (const [name, text] of [["guard", guard], ["waterbear-restart", restart], ["waterbear-selfcmd", selfcmd]]) {
  const calls = text.split("\n").filter((l) => l.includes('"$PANE" ') && !/^\s*#/.test(l) && !l.includes("--state"));
  if (calls.some((l) => !/"\$PANE" (--twice |--twice --force )?"\$(NAME|TARGET)" ("\[doorbell\] \$msg"|'\/rc'|"\$TEXT")/.test(l))) {
    console.error(name, "hands waterbear-pane something other than a line of text:", calls); failures++;
  }
}
for (const name of ["waterbear-restart", "waterbear-selfcmd"]) {
  const text = readFileSync(new URL(name, dir), "utf8");
  if (literal(text).length || !text.includes('"$PANE" --state')) {
    console.error(name, "must read the composer and type text through waterbear-pane:", literal(text));
    failures++;
  }
}
if (failures) process.exit(1);
console.log("composer ok: one rule, in waterbear-pane, used by guard, restart and selfcmd");
