# npm-release — versietag = release

Eén gedeelde workflow (`.github/workflows/npm-release.yml`, `workflow_call`) voor alle Prudai-pakketten die we publiceren (Beau 15-12-2026,
CATO 64d76c05). Elke repo heeft een dunne `release.yml` die hem aanroept; de aanroep staat in de kop van de workflow.

**Wat een tag doet** (`git tag v0.2.2 && git push origin v0.2.2`, tag op een commit van `main`):

1. `build` (self-hosted): `plan` leest de versie uit de tag en toetst naam, privé, tag-op-main en *versie > latest* én niet bestaand;
   de versie gaat in `package.json`, jouw `build-command` bouwt en test, `npm pack` + `seal` maken een tarball met sha512 in `release.json`; de tarball gaat via `actions/cache` naar de publish-job en het manifest (met de sha512) als jobuitvoer; de cache wordt niet vertrouwd (geen artefacten: de org-quota daarvoor zit vol, 15-12-2026; een jobuitvoer is begrensd op 1 MiB).
2. `publish` (GitHub-hosted, geen code van de repo): `verify` controleert tarball en register opnieuw, dan `npm publish <tarball>` met
   Trusted Publishing (OIDC, geen token) of, voor GitHub Packages, met `GITHUB_TOKEN`; `confirm` leest terug van het register.

**Waarom `publish` op een hosted runner?** npm Trusted Publishing ondersteunt self-hosted runners niet
(<https://docs.npmjs.com/trusted-publishers>, gelezen 15-12-2026, houdbaar_tot 2027-03-15). Verifieer opnieuw vóór je dit aanpast.
npm toetst de bestandsnaam van de *aanroepende* workflow: koppel op npmjs.com `release.yml` van de repo, niet dit bestand
(npm/documentation#1755; meerdere publishers per pakket kan sinds 03-09-2026).

**Provenance** maakt npm alleen voor publieke repo's; in een private repo staat de vlag uit.

**Nooit publiceren:** `@prudai/intern`, `@prudai/spec-registry`, `@prudai/irma-ui-gate` (denylist in `release.mjs`, naast `"private": true`).

**Dry-run:** `dry-run: true` (bij een pull request die `release.yml` wijzigt) draait de hele keten met versie `0.0.0-dryrun.<run>` en
`npm publish --dry-run`; zo blijft de keten getest zonder te publiceren.

Tests: `node --test npm-release/release.test.mjs` (draait in `selftest`). Wijzigen: PR hier, daarna de pin in de aanroepers ophogen (bewust per repo).

**Environment `npm-publish`:** de publish-job draait in dat GitHub-environment (dry-run: `npm-publish-dryrun`). Beperk het per repo tot de releasetags (Settings → Environments → npm-publish → Deployment branches and tags → tags `v*`, `cli-v*`, `ordo-v*`) en vul `npm-publish` in bij Environment name van de trusted publisher: zo kan een gewijzigde `release.yml` op een PR-tak niet naar npm publiceren.
