#!/usr/bin/env node
// Guards en tarball-controle voor de centrale npm-release (.github/workflows/npm-release.yml).
// Geen afhankelijkheden, Node >= 18. Drie opdrachten, aangeroepen vanuit de workflow:
//   plan    tag -> versie + dist-tag, en de guards (naam, privé, tag op main, versie hoger dan 'latest')
//   seal    na `npm pack`: tarball controleren en release.json (naam, versie, sha512) schrijven
//   verify  in de publish-job: tarball tegen release.json, en het register nog eens toetsen
//   export / import  de tarball van build naar publish als jobuitvoer (artefactquota is vol)
//   confirm na het publiceren: staat de versie (en latest) op het register? Begrensd aantal pogingen
// Meldingen zijn Nederlands en gaan als ::error:: naar de Actions-log; bij een fout is de exitcode 1.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Privé, nooit publiceren (Beau 15-12). Een tag voor deze namen faalt, wat de aanroeper ook invult. */
export const DENYLIST = ["@prudai/intern", "@prudai/irma-ui-gate", "@prudai/spec-registry"];
const REGISTRIES = { npmjs: "https://registry.npmjs.org/", github: "https://npm.pkg.github.com/" };

const IDENT = "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)";
const SEMVER = new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${IDENT}(?:\\.${IDENT})*))?$`);

export function parseSemver(version) {
  const m = SEMVER.exec(String(version));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
}

export function compareSemver(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) throw new Error(`geen geldige versie: ${!x ? a : b}`);
  for (const k of ["major", "minor", "patch"]) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export function versionFromTag(tag, prefix) {
  if (!String(tag).startsWith(prefix)) throw new Error(`tag "${tag}" begint niet met "${prefix}"`);
  const version = tag.slice(prefix.length);
  if (!parseSemver(version)) throw new Error(`tag "${tag}" is geen versie (verwacht ${prefix}MAJOR.MINOR.PATCH[-pre])`);
  return version;
}

/** Een prerelease gaat naar `next`: npm weigert een prerelease zonder expliciete dist-tag. */
export const distTagFor = (version) => (parseSemver(version).pre.length ? "next" : "latest");

export function checkPackage(pkg, { expectName, registry }) {
  if (!REGISTRIES[registry]) throw new Error(`onbekend register "${registry}" (npmjs of github)`);
  for (const name of [pkg.name, expectName]) {
    if (DENYLIST.includes(name)) throw new Error(`${name} is privé en mag niet publiceren`);
  }
  if (pkg.private === true) throw new Error(`${pkg.name} heeft "private": true in package.json en mag niet publiceren (privé)`);
  if (pkg.name !== expectName) throw new Error(`naam in package.json is ${pkg.name}, verwacht ${expectName}`);
  if (registry === "github" && !pkg.name.startsWith("@")) throw new Error(`GitHub Packages vraagt een scope (@org/naam), niet ${pkg.name}`);
}

export function checkRegistry({ version, latest, versions }) {
  if (latest && compareSemver(version, latest) <= 0) {
    throw new Error(`versie ${version} is niet hoger dan latest ${latest}: kies een hogere tag (een lagere of gelijke versie zou latest verdringen)`);
  }
  if (versions.includes(version)) throw new Error(`versie ${version} bestaat al op het register`);
}

const defaultRun = (cmd, args, opts) => spawnSync(cmd, args, { encoding: "utf8", ...opts });

/** Vraagt latest en alle versies op. 404 = nog niet gepubliceerd. Het token voor GitHub Packages gaat via een npmrc, nooit op de opdrachtregel. */
export function lookupRegistry(name, registry, run = defaultRun, env = process.env) {
  const url = REGISTRIES[registry];
  // Altijd een eigen npmrc: actions/setup-node zet voor npmjs een dummy-token (NODE_AUTH_TOKEN) dat een publieke lezing met 401 laat falen.
  const rc = join(mkdtempSync(join(tmpdir(), "npmrc-")), ".npmrc");
  const content = registry === "github" ? "@prudai:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n" : "";
  writeFileSync(rc, content, { mode: 0o600 });
  const childEnv = { ...env, npm_config_update_notifier: "false", NPM_CONFIG_USERCONFIG: rc };
  const r = run("npm", ["view", name, "dist-tags", "versions", "--json", "--registry", url], { env: childEnv });
  const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  if (r.status !== 0) {
    if (/E404|404 Not Found/.test(text)) return { latest: null, versions: [] };
    throw new Error(`register opvragen mislukt voor ${name}: ${text.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
  }
  const data = JSON.parse(r.stdout || "{}");
  const versions = data.versions === undefined ? [] : Array.isArray(data.versions) ? data.versions : [data.versions];
  return { latest: data["dist-tags"]?.latest ?? null, versions };
}

export function onMain(sha, mainRef, cwd = process.cwd()) {
  const r = spawnSync("git", ["merge-base", "--is-ancestor", sha, mainRef], { cwd, encoding: "utf8" });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new Error(`git merge-base mislukt (${mainRef} aanwezig? fetch-depth 0?): ${r.stderr.trim()}`);
}

export function plan({ tag, prefix, pkg, expectName, registry, registryState, dryRunVersion, onMain: isOnMain }) {
  checkPackage(pkg, { expectName, registry });
  if (dryRunVersion) {
    if (!parseSemver(dryRunVersion)) throw new Error(`dry-run-versie ${dryRunVersion} is geen geldige versie`);
    return { name: pkg.name, version: dryRunVersion, distTag: distTagFor(dryRunVersion) };
  }
  const version = versionFromTag(tag, prefix);
  if (!isOnMain) throw new Error(`tag "${tag}" wijst niet naar een commit op main: release alleen vanaf main`);
  checkRegistry({ version, ...registryState });
  return { name: pkg.name, version, distTag: distTagFor(version) };
}

const sha512 = (file) => `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;

function tarballIn(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
  if (files.length !== 1) throw new Error(`verwacht precies één .tgz in ${dir}, gevonden ${files.length}`);
  return join(dir, files[0]);
}

function manifestOf(tarball) {
  const r = spawnSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`package.json uit de tarball lezen mislukt: ${r.stderr.trim()}`);
  return JSON.parse(r.stdout);
}

export function seal({ outDir, name, version, distTag, registry }) {
  const tarball = tarballIn(outDir);
  const inside = manifestOf(tarball);
  if (inside.name !== name) throw new Error(`naam in de tarball is ${inside.name}, verwacht ${name}`);
  if (inside.version !== version) throw new Error(`versie in de tarball is ${inside.version}, de tag zegt ${version}: de stempel van de versie is niet aangekomen`);
  const manifest = { name, version, distTag, registry, tarball: tarball.split("/").pop(), integrity: sha512(tarball) };
  writeFileSync(join(outDir, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function verify({ dir, expectName, registry, dryRun, lookup = (n, r) => lookupRegistry(n, r) }) {
  const manifest = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
  checkPackage({ name: manifest.name }, { expectName, registry });
  if (manifest.registry !== registry) throw new Error(`register in release.json (${manifest.registry}) wijkt af van ${registry}`);
  const tarball = join(dir, manifest.tarball);
  if (tarballIn(dir) !== tarball) throw new Error("de tarball in de map is niet die uit release.json");
  if (sha512(tarball) !== manifest.integrity) throw new Error("integrity van de tarball wijkt af van release.json: de tarball is na de build veranderd");
  const inside = manifestOf(tarball);
  if (inside.name !== manifest.name || inside.version !== manifest.version) throw new Error("naam of versie in de tarball wijkt af van release.json");
  if (!dryRun) checkRegistry({ version: manifest.version, ...lookup(manifest.name, registry) });
  return { name: manifest.name, version: manifest.version, distTag: manifest.distTag, tarball, integrity: manifest.integrity };
}

/**
 * Overdracht van build naar publish zonder artefactopslag: de org-quota voor artefacten zit vol ("Artifact storage quota has been hit",
 * 15-12-2026), dus de tarball reist als jobuitvoer (base64 in brokken; één uitvoer mag maximaal 1 MB zijn). Verify controleert na afloop
 * de sha512 uit release.json, dus een afgekapte of veranderde overdracht wordt nooit gepubliceerd.
 */
export const CHUNK = 700_000;
export const MAX_CHUNKS = 3;

export function exportPayload(dir, chunkSize = CHUNK, maxChunks = MAX_CHUNKS) {
  const manifest = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
  const b64 = readFileSync(join(dir, manifest.tarball)).toString("base64");
  const chunks = [];
  for (let i = 0; i < b64.length; i += chunkSize) chunks.push(b64.slice(i, i + chunkSize));
  if (chunks.length > maxChunks) {
    throw new Error(`pakket te groot voor de overdracht als jobuitvoer (${Math.round((b64.length * 3) / 4 / 1024)} kB, maximaal ${Math.floor((maxChunks * chunkSize * 3) / 4 / 1024)} kB): verhoog MAX_CHUNKS of kies een andere overdracht`);
  }
  return { manifest: JSON.stringify(manifest), chunks };
}

export function importPayload({ manifest, chunks, dir }) {
  const parsed = JSON.parse(manifest);
  if (typeof parsed.tarball !== "string" || basename(parsed.tarball) !== parsed.tarball || !parsed.tarball.endsWith(".tgz")) {
    throw new Error("ongeldige bestandsnaam voor de tarball in het manifest");
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "release.json"), `${JSON.stringify(parsed, null, 2)}\n`);
  writeFileSync(join(dir, parsed.tarball), Buffer.from(chunks.join(""), "base64"));
}

/** Na het publiceren: staat de versie op het register (en is het latest als dat de bedoeling was)? Begrensd aantal pogingen. */
export function confirm({ name, version, distTag, registry, lookup = (n, r) => lookupRegistry(n, r), attempts = 6, sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }) {
  let last = "";
  for (let i = 0; i < attempts; i++) {
    const state = lookup(name, registry);
    if (state.versions.includes(version) && (distTag !== "latest" || state.latest === version)) return state;
    last = `versies ${state.versions.length}, latest ${state.latest}`;
    if (i < attempts - 1) sleep(5000);
  }
  throw new Error(`${name}@${version} staat na ${attempts} pogingen niet (als ${distTag}) op het register (${last})`);
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) throw new Error(`ongeldige opdrachtregel bij ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

export function main(argv, env = process.env, deps = {}) {
  const log = deps.log ?? ((m) => console.log(m));
  const lookup = deps.lookup ?? ((n, r) => lookupRegistry(n, r));
  const emit = (pairs, { quiet = false } = {}) => {
    for (const [k, v] of Object.entries(pairs)) log(quiet ? `${k}=<${String(v).length} tekens>` : `${k}=${v}`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join(""));
  };
  try {
    const [command, ...rest] = argv;
    const f = flags(rest);
    if (command === "plan") {
      const pkg = JSON.parse(readFileSync(join(resolve(f["package-dir"]), "package.json"), "utf8"));
      const dryRunVersion = f["dry-run-version"] || "";
      const isOnMain = dryRunVersion ? true : f["on-main"] ? f["on-main"] === "yes" : onMain(env.GITHUB_SHA ?? "HEAD", env.MAIN_REF ?? "origin/main");
      checkPackage(pkg, { expectName: f["expect-name"], registry: f.registry });
      // Ook in een dry-run opvragen: een kapotte registertoegang valt dan in de PR op, niet pas bij de eerste echte tag.
      const registryState = lookup(pkg.name, f.registry);
      if (dryRunVersion) log(`register bereikbaar: ${pkg.name} latest ${registryState.latest ?? "(geen)"}, ${registryState.versions.length} versies (guard in dry-run niet toegepast)`);
      const result = plan({ tag: f.tag, prefix: f.prefix, pkg, expectName: f["expect-name"], registry: f.registry, registryState, dryRunVersion, onMain: isOnMain });
      emit({ name: result.name, version: result.version, "dist-tag": result.distTag });
    } else if (command === "seal") {
      const m = seal({ outDir: resolve(f["out-dir"]), name: f.name, version: f.version, distTag: f["dist-tag"], registry: f.registry });
      emit({ tarball: m.tarball, integrity: m.integrity });
    } else if (command === "verify") {
      const v = verify({ dir: resolve(f.dir), expectName: f["expect-name"], registry: f.registry, dryRun: f["dry-run"] === "yes", lookup });
      emit({ version: v.version, "dist-tag": v.distTag, tarball: v.tarball, integrity: v.integrity });
    } else if (command === "export") {
      const p = exportPayload(resolve(f.dir));
      emit({ manifest: p.manifest, ...Object.fromEntries(Array.from({ length: MAX_CHUNKS }, (_, i) => [`payload-${i}`, p.chunks[i] ?? ""])) }, { quiet: true });
    } else if (command === "import") {
      importPayload({ manifest: env.RELEASE_MANIFEST ?? "", chunks: Array.from({ length: MAX_CHUNKS }, (_, i) => env[`RELEASE_PAYLOAD_${i}`] ?? ""), dir: resolve(f.dir) });
      log(`tarball hersteld in ${f.dir}`);
    } else if (command === "confirm") {
      confirm({ name: f.name, version: f.version, distTag: f["dist-tag"], registry: f.registry, lookup, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
      emit({ bevestigd: `${f.name}@${f.version}` });
    } else {
      throw new Error(`onbekende opdracht "${command}" (plan, seal, export, import, verify, confirm)`);
    }
    return 0;
  } catch (error) {
    // stille-catch: ok — de fout gaat als ::error:: naar de Actions-log en de exitcode is 1; er is geen GlitchTip in een CI-script
    log(`::error::${error.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
