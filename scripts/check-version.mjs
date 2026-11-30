import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import packageMetadata from "../package.json" with { type: "json" };

const { version } = packageMetadata;

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
assert.equal(lock.version, version, "package-lock.json version must match package.json");
assert.equal(lock.packages[""].version, version, "lockfile root package version must match package.json");

function versionParts(value) {
  assert.match(value, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "Use a stable major.minor.patch version");
  return value.split(".").map(BigInt);
}

const current = versionParts(version);
const baseline = process.argv[2];
if (baseline) {
  assert.match(baseline, /^[a-f0-9]{40}$/, "Expected the full base commit SHA");
  const previous = JSON.parse(execFileSync("git", ["show", `${baseline}:package.json`], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  })).version;
  const before = versionParts(previous);
  const firstChange = current.findIndex((part, index) => part !== before[index]);
  assert(firstChange !== -1 && current[firstChange] > before[firstChange],
    `Version ${version} must be newer than ${previous}. Run npm version patch --no-git-tag-version before pushing.`);
}

console.log(`Verified plugin version ${version}`);
