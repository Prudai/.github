// Tests voor npm-release/release.mjs (node --test). Alles in een eigen tempdir; geen netwerk, geen echte registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DENYLIST, checkPackage, checkRegistry, compareSemver, confirm, distTagFor, lookupRegistry, main, onMain, parseSemver, plan,
  seal, verify, versionFromTag, exportManifest, importManifest,
} from "./release.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "npm-release-test-"));
const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const pkgDir = (pkg) => {
  const dir = tmp();
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(dir, "index.js"), "module.exports = 1;\n");
  return dir;
};

test("semver: volgorde volgens de spec, ook 0.10 > 0.9 en prerelease < release", () => {
  assert.equal(compareSemver("0.2.0", "0.2.1"), -1);
  assert.equal(compareSemver("0.2.1", "0.2.1"), 0);
  assert.equal(compareSemver("0.10.0", "0.9.9"), 1);
  assert.equal(compareSemver("0.3.0-rc.1", "0.3.0"), -1);
  assert.equal(compareSemver("0.3.0-rc.2", "0.3.0-rc.10"), -1);
  assert.equal(compareSemver("0.3.0", "0.2.99"), 1);
  assert.equal(parseSemver("01.2.3"), null);
  assert.equal(parseSemver("1.2"), null);
});

test("versionFromTag: prefix er af, rest moet strikte semver zijn", () => {
  assert.equal(versionFromTag("v0.2.2", "v"), "0.2.2");
  assert.equal(versionFromTag("ordo-v0.1.1", "ordo-v"), "0.1.1");
  assert.equal(versionFromTag("cli-v0.5.0-rc.1", "cli-v"), "0.5.0-rc.1");
  for (const bad of ["v0.2", "v01.2.3", "0.2.2", "ordo-v0.1.1", "v0.2.2+build", "refs/tags/v0.2.2", "v"]) {
    assert.throws(() => versionFromTag(bad, "v"), /tag/i, bad);
  }
});

test("distTagFor: prerelease gaat naar next, anders latest", () => {
  assert.equal(distTagFor("0.2.2"), "latest");
  assert.equal(distTagFor("0.3.0-rc.1"), "next");
});

test("checkRegistry: de 0.2.1-dan-0.2.0-fout van 15-12 kan niet meer", () => {
  assert.doesNotThrow(() => checkRegistry({ version: "0.2.2", latest: "0.2.1", versions: ["0.2.0", "0.2.1"] }));
  assert.throws(() => checkRegistry({ version: "0.2.0", latest: "0.2.1", versions: ["0.2.1"] }), /0\.2\.0.*latest.*0\.2\.1/s);
  assert.throws(() => checkRegistry({ version: "0.2.1", latest: "0.2.1", versions: ["0.2.1"] }), /latest|bestaat/i);
  assert.throws(() => checkRegistry({ version: "0.2.0", latest: "0.1.4", versions: ["0.2.0", "0.1.4"] }), /bestaat al/i);
  assert.doesNotThrow(() => checkRegistry({ version: "0.1.0", latest: null, versions: [] }));
});

test("checkPackage: naam, private en denylist", () => {
  assert.doesNotThrow(() => checkPackage({ name: "@prudai/cli" }, { expectName: "@prudai/cli", registry: "npmjs" }));
  assert.throws(() => checkPackage({ name: "@prudai/x" }, { expectName: "@prudai/cli", registry: "npmjs" }), /naam/i);
  assert.throws(() => checkPackage({ name: "@prudai/cli", private: true }, { expectName: "@prudai/cli", registry: "npmjs" }), /private/i);
  assert.deepEqual(DENYLIST, ["@prudai/intern", "@prudai/irma-ui-gate", "@prudai/spec-registry"]);
  for (const name of DENYLIST) assert.throws(() => checkPackage({ name }, { expectName: name, registry: "npmjs" }), /niet publiceren|privé/i, name);
  assert.throws(() => checkPackage({ name: "cli" }, { expectName: "cli", registry: "github" }), /scope/i);
});

test("plan: tag -> versie, dist-tag en registerguard; dry-run slaat tag en register over", () => {
  const pkg = { name: "@prudai/cli", version: "0.2.1" };
  const registryState = { latest: "0.2.1", versions: ["0.2.0", "0.2.1"] };
  const base = { prefix: "v", pkg, expectName: "@prudai/cli", registry: "npmjs", registryState, onMain: true };
  assert.deepEqual(plan({ ...base, tag: "v0.2.2" }), { name: "@prudai/cli", version: "0.2.2", distTag: "latest" });
  assert.throws(() => plan({ ...base, tag: "v0.2.0" }), /latest/);
  assert.throws(() => plan({ ...base, tag: "v0.2.2", onMain: false }), /main/);
  assert.throws(() => plan({ ...base, tag: "vx" }), /tag/i);
  assert.deepEqual(plan({ ...base, tag: "7/merge", dryRunVersion: "0.0.0-dryrun.1", registryState: null, onMain: false }), { name: "@prudai/cli", version: "0.0.0-dryrun.1", distTag: "next" });
  assert.throws(() => plan({ ...base, tag: "7/merge", dryRunVersion: "0.0.0-dryrun.1", pkg: { name: "@prudai/intern" }, expectName: "@prudai/intern" }), /niet publiceren/);
});

test("lookupRegistry: 404 = nog niet gepubliceerd; andere fout = hard falen", () => {
  const ok = lookupRegistry("@prudai/cli", "npmjs", () => ({ status: 0, stdout: JSON.stringify({ "dist-tags": { latest: "0.2.1" }, versions: ["0.2.1"] }), stderr: "" }), {});
  assert.deepEqual(ok, { latest: "0.2.1", versions: ["0.2.1"] });
  const none = lookupRegistry("@prudai/ordo", "npmjs", () => ({ status: 1, stdout: JSON.stringify({ error: { code: "E404" } }), stderr: "npm error code E404" }), {});
  assert.deepEqual(none, { latest: null, versions: [] });
  assert.throws(() => lookupRegistry("@prudai/cli", "npmjs", () => ({ status: 1, stdout: "", stderr: "npm error code ECONNRESET" }), {}), /ECONNRESET|opvragen/);
  // GitHub Packages leest met token via een tijdelijke npmrc, nooit op de opdrachtregel.
  let seen;
  lookupRegistry("@prudai/marketing-analytics", "github", (cmd, args, opts) => { seen = { args, env: opts.env }; return { status: 0, stdout: "{}", stderr: "" }; }, { NODE_AUTH_TOKEN: "geheim" });
  assert.ok(!JSON.stringify(seen.args).includes("geheim"));
  assert.ok(seen.env.NPM_CONFIG_USERCONFIG);
});

test("onMain: commit op main wel, losse tak niet", () => {
  const dir = tmp();
  try {
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a"), "1"); git(dir, "add", "a"); git(dir, "commit", "-q", "-m", "a");
    const onMainSha = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "-b", "los");
    writeFileSync(join(dir, "b"), "2"); git(dir, "add", "b"); git(dir, "commit", "-q", "-m", "b");
    const losSha = git(dir, "rev-parse", "HEAD");
    assert.equal(onMain(onMainSha, "main", dir), true);
    assert.equal(onMain(losSha, "main", dir), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("seal en verify: tarball moet kloppen met het manifest, ook als iemand hem tussendoor verandert", () => {
  const src = pkgDir({ name: "@prudai/cli", version: "0.2.2", files: ["index.js"] });
  const out = tmp();
  try {
    const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", out], { cwd: src, encoding: "utf8" });
    assert.equal(packed.status, 0, packed.stderr);
    const manifest = seal({ outDir: out, name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs" });
    assert.equal(manifest.tarball, "prudai-cli-0.2.2.tgz");
    const digest = createHash("sha512").update(readFileSync(join(out, manifest.tarball))).digest("base64");
    assert.equal(manifest.integrity, `sha512-${digest}`);
    const ok = verify({ dir: out, expectName: "@prudai/cli", registry: "npmjs", dryRun: true });
    assert.equal(ok.version, "0.2.2");
    // andere naam verwacht
    assert.throws(() => verify({ dir: out, expectName: "@prudai/irma", registry: "npmjs", dryRun: true }), /naam/i);
    // tarball vervangen
    writeFileSync(join(out, manifest.tarball), Buffer.concat([readFileSync(join(out, manifest.tarball)), Buffer.from("x")]));
    assert.throws(() => verify({ dir: out, expectName: "@prudai/cli", registry: "npmjs", dryRun: true }), /integrity|checksum/i);
  } finally { rmSync(src, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("verify: versie in de tarball moet gelijk zijn aan het manifest; register wordt opnieuw getoetst", () => {
  const src = pkgDir({ name: "@prudai/cli", version: "0.2.0", files: ["index.js"] });
  const out = tmp();
  try {
    spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", out], { cwd: src, encoding: "utf8" });
    assert.throws(() => seal({ outDir: out, name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs" }), /versie/i);
    seal({ outDir: out, name: "@prudai/cli", version: "0.2.0", distTag: "latest", registry: "npmjs" });
    const stale = () => ({ latest: "0.2.1", versions: ["0.2.1"] });
    assert.throws(() => verify({ dir: out, expectName: "@prudai/cli", registry: "npmjs", dryRun: false, lookup: stale }), /latest/);
    assert.doesNotThrow(() => verify({ dir: out, expectName: "@prudai/cli", registry: "npmjs", dryRun: true, lookup: stale }));
  } finally { rmSync(src, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("main: plan schrijft versie en dist-tag naar GITHUB_OUTPUT; fout geeft exitcode 1 met uitleg", () => {
  const dir = pkgDir({ name: "@prudai/cli", version: "0.0.0" });
  const outFile = join(dir, "gh-output");
  try {
    const env = { GITHUB_OUTPUT: outFile };
    const code = main(["plan", "--tag", "v0.2.2", "--prefix", "v", "--package-dir", dir, "--expect-name", "@prudai/cli", "--registry", "npmjs", "--on-main", "yes"], env, { lookup: () => ({ latest: "0.2.1", versions: ["0.2.1"] }), log: () => {} });
    assert.equal(code, 0);
    const text = readFileSync(outFile, "utf8");
    assert.match(text, /^version=0\.2\.2$/m);
    assert.match(text, /^dist-tag=latest$/m);
    const errors = [];
    const bad = main(["plan", "--tag", "v0.2.0", "--prefix", "v", "--package-dir", dir, "--expect-name", "@prudai/cli", "--registry", "npmjs", "--on-main", "yes"], env, { lookup: () => ({ latest: "0.2.1", versions: ["0.2.1"] }), log: (m) => errors.push(m) });
    assert.equal(bad, 1);
    assert.match(errors.join("\n"), /::error::.*latest/s);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("confirm: wacht begrensd tot de versie (en latest) op het register staat", () => {
  let calls = 0, slept = 0;
  const lookup = () => (++calls < 3 ? { latest: "0.2.1", versions: ["0.2.1"] } : { latest: "0.2.2", versions: ["0.2.1", "0.2.2"] });
  confirm({ name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs", lookup, sleep: () => { slept++; } });
  assert.equal(calls, 3);
  assert.equal(slept, 2);
  assert.throws(() => confirm({ name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs", attempts: 2, lookup: () => ({ latest: "0.2.1", versions: ["0.2.1"] }), sleep: () => {} }), /niet \(als latest\) op het register|na 2 pogingen/);
  // prerelease: alleen de versie moet er staan, latest blijft ongemoeid
  assert.doesNotThrow(() => confirm({ name: "@prudai/cli", version: "0.3.0-rc.1", distTag: "next", registry: "npmjs", lookup: () => ({ latest: "0.2.1", versions: ["0.2.1", "0.3.0-rc.1"] }), sleep: () => {} }));
});

test("confirm: het standaard wachtvenster dekt de vertraging van het npm-register (v0.2.2: ~5 min tot de versie zichtbaar was)", () => {
  let waitedMs = 0;
  assert.throws(() => confirm({ name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs", lookup: () => ({ latest: "0.2.1", versions: ["0.2.1"] }), sleep: (ms) => { waitedMs += ms; } }), /pogingen/);
  assert.ok(waitedMs >= 10 * 60 * 1000, `wacht maar ${waitedMs / 1000} s; npm had bij v0.2.2 ongeveer 5 minuten nodig`);
  assert.ok(waitedMs <= 20 * 60 * 1000, `wacht ${waitedMs / 1000} s: de job blijft te lang hangen als het echt misgaat`);
});

test("overdracht: het manifest reist als kleine jobuitvoer; een veranderde tarball in de cache wordt geweigerd", () => {
  const src = pkgDir({ name: "@prudai/cli", version: "0.2.2", files: ["index.js"] });
  const out = tmp(), cache = tmp();
  try {
    spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", out], { cwd: src, encoding: "utf8" });
    seal({ outDir: out, name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs" });
    const manifest = exportManifest(out);
    assert.ok(manifest.length < 1000 && !manifest.includes("\n"));
    // de cache bevat alleen de tarball (en mogelijk een valse release.json)
    writeFileSync(join(cache, "prudai-cli-0.2.2.tgz"), readFileSync(join(out, "prudai-cli-0.2.2.tgz")));
    writeFileSync(join(cache, "release.json"), JSON.stringify({ ...JSON.parse(manifest), integrity: "sha512-vals" }));
    importManifest({ manifest, dir: cache }); // overschrijft de release.json uit de cache met die uit de jobuitvoer
    assert.equal(verify({ dir: cache, expectName: "@prudai/cli", registry: "npmjs", dryRun: true }).version, "0.2.2");
    // een vergiftigde cache: andere tarball, zelfde bestandsnaam
    writeFileSync(join(cache, "prudai-cli-0.2.2.tgz"), Buffer.concat([readFileSync(join(cache, "prudai-cli-0.2.2.tgz")), Buffer.from("x")]));
    assert.throws(() => verify({ dir: cache, expectName: "@prudai/cli", registry: "npmjs", dryRun: true }), /integrity|checksum/i);
    // een bestandsnaam met een pad wordt nooit weggeschreven
    const evil = JSON.stringify({ ...JSON.parse(manifest), tarball: "../evil.tgz" });
    assert.throws(() => importManifest({ manifest: evil, dir: tmp() }), /bestandsnaam/i);
  } finally { for (const d of [src, out, cache]) rmSync(d, { recursive: true, force: true }); }
});

test("main: export zet alleen het manifest in GITHUB_OUTPUT, import leest het uit de omgeving", () => {
  const src = pkgDir({ name: "@prudai/cli", version: "0.2.2", files: ["index.js"] });
  const out = tmp(), back = tmp();
  try {
    spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", out], { cwd: src, encoding: "utf8" });
    seal({ outDir: out, name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs" });
    const outFile = join(out, "gh-output");
    assert.equal(main(["export", "--dir", out], { GITHUB_OUTPUT: outFile }, { log: () => {} }), 0);
    const text = readFileSync(outFile, "utf8");
    assert.match(text, /^manifest=\{.*\}$/m);
    assert.ok(!/payload/.test(text));
    writeFileSync(join(back, "prudai-cli-0.2.2.tgz"), readFileSync(join(out, "prudai-cli-0.2.2.tgz")));
    assert.equal(main(["import", "--dir", back], { RELEASE_MANIFEST: text.trim().slice("manifest=".length) }, { log: () => {} }), 0);
    assert.equal(verify({ dir: back, expectName: "@prudai/cli", registry: "npmjs", dryRun: true }).version, "0.2.2");
  } finally { for (const d of [src, out, back]) rmSync(d, { recursive: true, force: true }); }
});

test("main: een dry-run vraagt het register toch op (bewijst de toegang) maar past de versieguard niet toe", () => {
  const dir = pkgDir({ name: "@prudai/cli", version: "0.0.0" });
  try {
    const lines = [];
    const code = main(["plan", "--tag", "12/merge", "--prefix", "v", "--package-dir", dir, "--expect-name", "@prudai/cli", "--registry", "npmjs", "--dry-run-version", "0.0.0-dryrun.1"], {}, { lookup: () => ({ latest: "0.2.1", versions: ["0.2.1"] }), log: (m) => lines.push(m) });
    assert.equal(code, 0);
    assert.match(lines.join("\n"), /register bereikbaar.*latest 0\.2\.1/);
    assert.match(lines.join("\n"), /^version=0\.0\.0-dryrun\.1$/m);
    // register onbereikbaar (geen 404) = ook in een dry-run rood: zo valt een kapotte toegang in de PR op
    const bad = main(["plan", "--tag", "12/merge", "--prefix", "v", "--package-dir", dir, "--expect-name", "@prudai/cli", "--registry", "npmjs", "--dry-run-version", "0.0.0-dryrun.1"], {}, { lookup: () => { throw new Error("register opvragen mislukt: 401"); }, log: () => {} });
    assert.equal(bad, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("confirm: de versie staat er maar latest is niet verschoven = nog niet bevestigd", () => {
  assert.throws(() => confirm({ name: "@prudai/cli", version: "0.2.2", distTag: "latest", registry: "npmjs", attempts: 2, lookup: () => ({ latest: "0.2.1", versions: ["0.2.1", "0.2.2"] }), sleep: () => {} }), /na 2 pogingen/);
});
