// Runs every suite, each in a process of its own and at the same time. Fails when one fails, or did not say that it finished.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const suites = ["run.mjs", "live.mjs", "cast.mjs"];
const results = await Promise.all(
  suites.map(
    (file) =>
      new Promise((done) => {
        const child = spawn(process.execPath, [path.join(here, file)], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        child.on("close", (code) => done({ file, ok: code === 0 && /Summary: \d+/.test(out), out }));
      })
  )
);
for (const r of results) console.log(`===== ${r.file}\n${r.out.trimEnd()}\n`);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.file}  ${/Summary: .*/.exec(r.out)?.[0] ?? "did not finish"}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
