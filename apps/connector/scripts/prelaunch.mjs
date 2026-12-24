// Lists everything that still has to be filled in before a public launch.
// Exits non-zero while anything is left, so it can gate a release.
//
//   pnpm --filter @adjacent/connector prelaunch
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const checks = [
  { pattern: /\[\[[^\]]+\]\]/g, what: "placeholder text" },
  { pattern: /REPLACE_WITH_[A-Z_]+/g, what: "resource ID" },
  { pattern: /[\w.-]*example\.invalid[\w./-]*/g, what: "placeholder host or address" },
];
const files = [
  "wrangler.jsonc",
  ...readdirSync(join(root, "public"))
    .filter((f) => f.endsWith(".html"))
    .map((f) => join("public", f)),
];

let open = 0;
for (const file of files) {
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  lines.forEach((line, index) => {
    for (const { pattern, what } of checks) {
      for (const match of line.match(pattern) ?? []) {
        // The production block is what a launch needs; staging and dev IDs are reported too, so nothing hides.
        console.log(`${file}:${index + 1}  ${what}: ${match}`);
        open++;
      }
    }
  });
}
console.log(
  open === 0
    ? "\nNothing left to fill in."
    : `\n${open} item${open === 1 ? "" : "s"} left to fill in.`,
);
process.exit(open === 0 ? 0 : 1);
