import { readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const engineDir = resolve(import.meta.dirname, "..");
const sourceDir = resolve(engineDir, "src");
const testFilePattern = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;

function collectTestFiles(directory) {
  const files = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTestFiles(path));
    } else if (entry.isFile() && testFilePattern.test(entry.name)) {
      files.push(path);
    }
  }

  return files;
}

const testFiles = [
  ...collectTestFiles(sourceDir),
].sort();
if (testFiles.length === 0) {
  console.error("No test files found under engine/src");
  process.exit(1);
}

const failures = [];
const startedAt = Date.now();

for (const [index, absolutePath] of testFiles.entries()) {
  const file = relative(engineDir, absolutePath);
  const label = `[${index + 1}/${testFiles.length}] ${file}`;
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::group::${label}`);
  else console.log(`\n${label}`);

  const result = spawnSync("bun", ["--no-env-file", "test", file], {
    cwd: engineDir,
    env: {
      ...process.env,
      // A developer's ignored .env may describe the production-like pool.
      // Test identity must be explicit and stable; tests that exercise pool
      // mode set their own child-process environment.
      PROJECT_ID: process.env.TEST_ENGINE_PROJECT_ID ?? "dypai-test",
    },
    stdio: "inherit",
  });

  if (process.env.GITHUB_ACTIONS === "true") console.log("::endgroup::");
  if (result.error || result.status !== 0) {
    failures.push({ file, status: result.status, error: result.error?.message });
  }
}

const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`\nIsolated test files: ${testFiles.length}; failures: ${failures.length}; elapsed: ${elapsedSeconds}s`);

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAILED ${failure.file} (status=${failure.status ?? "spawn-error"}${failure.error ? `, ${failure.error}` : ""})`);
  }
  process.exit(1);
}
