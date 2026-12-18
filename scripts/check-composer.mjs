// Run each shipped composer check on captured text, without a live tmux session.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const esc = "\x1b", nb = "\u00a0";
const gray = esc + "[38;5;240msuggestion" + esc + "[0m";
const midTurn = esc + "[38;5;240m❯" + nb + esc + "[39m";
let failures = 0;
for (const name of ["install", "restart", "selfcmd"]) {
  const source = readFileSync(new URL("./waterbear-" + name, import.meta.url), "utf8");
  const [, program] = source.match(/awk -v nb="\$nbsp" -v esc="\$esc" '([^']+)'/);
  const [empty, busy, missing] = name === "selfcmd" ? [1, 0, 2] : [0, 1, 1];
  for (const [label, input, expected] of [
    ["blank", "❯" + nb, empty],
    ["faint", "❯ \x1b[2msuggestion\x1b[0m", empty],
    ["gray", "❯" + nb + gray, empty],
    ["gray prompt", midTurn, empty],
    ["gray prompt then typing", midTurn + "draft", busy],
    ["last prompt has text", "> \n" + midTurn + "draft", busy],
    ["gray prompt and suggestion", midTurn + gray, empty],
    ["ascii prompt in gray", "\x1b[38;5;240m> \x1b[39m", empty],
    ["typed prefix", "❯ draft" + gray, busy],
    ["typed suffix", "❯ " + gray + "draft", busy],
    ["different color", "❯ \x1b[38;5;241mdraft", busy],
    ["plain", "❯ suggestion", busy],
    ["no prompt", "loading", missing],
  ]) {
    const result = spawnSync("awk", ["-v", "nb=" + nb, "-v", "esc=" + esc, program], { input: input + "\n" });
    if (result.status !== expected || result.stderr.length) {
      console.error(name, label, "expected", expected, "got", result.status, result.stderr.toString());
      failures++;
    }
  }
}
if (failures) process.exit(1);
console.log("composer ok: guard, restart and selfcmd");
