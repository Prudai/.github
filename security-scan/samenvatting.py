#!/usr/bin/env python3
"""Tellingen van de security-scan (gitleaks, Trivy fs, Semgrep CE) — nooit inhoud.

Comp AI-besluit 1 (CATO baf20304, Beau 01-12-2026 "Alle vier, bouwen"). Leest de rapporten die
.github/workflows/security-scan.yml in $SCAN_DIR schrijft en maakt:
  - een tabel met alleen aantallen in $GITHUB_STEP_SUMMARY (of stdout),
  - security-scan-tellingen.json (bewijs voor IRMA A.8.8 / A.8.25 / A.8.29).
Geen bestandsnamen, regels, matches of secret-waarden: die staan alleen in de (geredigeerde)
artefacten, nooit in de log.

Fase 1 is rapporterend: exit 0, ook bij vondsten of een scannerfout (die wordt een ::warning::).
Met BLOKKEREND=true faalt de job bij een gevonden secret (gitleaks of Trivy), een CRITICAL-kwetsbaarheid
met beschikbare fix, of een scanner die niet (volledig) draaide (fail-closed).

UITZONDERINGEN (kaart 6374fb23, scan blokkerend per 15-12-2026): .github/security-scan/uitzonderingen.json.
Een vondst die onder een geldige uitzondering valt, blokkeert niet; hij blijft wel meetellen in de totalen.
Elke uitzondering is bewust en gedateerd: velden scanner (gitleaks | trivy-secret | trivy-vuln), regel (rule-id of
CVE/GHSA-id; nooit "*"), reden, eigenaar, vastgelegd (niet in de toekomst) en tot (JJJJ-MM-DD, hooguit 183 dagen na
vastgelegd). Secrets: pad = exact pad (geen glob) en aantal = hoeveel vondsten van die regel in dat bestand; een
extra vondst blokkeert. trivy-vuln: pad (glob op het lockbestand) en pakket optioneel, standaard alles.
Op een pull_request meldt de samenvatting hoeveel uitzonderingen de PR zelf toevoegt (review verplicht).
Verlopen (tot < vandaag) = geldt niet meer, de vondst blokkeert weer. Een onleesbaar bestand of een ongeldige regel
geldt ook niet en laat de blokkerende job falen (fail-closed). In log en tellingen staan alleen aantallen.
"""
from __future__ import annotations

import datetime as dt
import fnmatch
import json
import os
import sys
from pathlib import Path

SEVERITIES = ("CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN")


def _load(path: Path):
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8") or "null")
    except (ValueError, OSError):  # stille-catch: ok — onleesbaar rapport = None; de aanroeper telt dat als scannerfout (fail-closed)
        return None


def gitleaks_vondsten(path: Path) -> list | None:
    """[(regel, pad)] per gitleaks-vondst; None = rapport ontbreekt of is onleesbaar."""
    data = _load(path)
    if not isinstance(data, dict) or not isinstance(data.get("runs"), list):
        return None
    uit = []
    for run in data["runs"]:
        for r in run.get("results") or []:
            try:
                pad = r["locations"][0]["physicalLocation"]["artifactLocation"]["uri"]
            except (KeyError, IndexError, TypeError):
                # stille-catch: ok — vondst zonder locatie krijgt een leeg pad; geen uitzondering past dan, dus hij blokkeert (fail-closed)
                pad = ""
            uit.append((str(r.get("ruleId") or ""), str(pad)))
    return uit


def trivy_vondsten(path: Path) -> dict:
    """Blokkerende soorten uit Trivy: secrets [(regel, pad)] en CRITICAL met fix [(id, pakket, pad)]."""
    data = _load(path)
    uit = {"secrets": [], "critical_met_fix": []}
    if not isinstance(data, dict):
        return uit
    for result in data.get("Results") or []:
        doel = str(result.get("Target") or "")
        for v in result.get("Vulnerabilities") or []:
            if (v.get("Severity") or "").upper() == "CRITICAL" and v.get("FixedVersion"):
                uit["critical_met_fix"].append((str(v.get("VulnerabilityID") or ""), str(v.get("PkgName") or ""), doel))
        for sec in result.get("Secrets") or []:
            uit["secrets"].append((str(sec.get("RuleID") or ""), doel))
    return uit


SCANNERS = ("gitleaks", "trivy-secret", "trivy-vuln")
SECRET_SCANNERS = ("gitleaks", "trivy-secret")
MAX_DAGEN = 183
GLOB = set("*?[")


def _str(u: dict, veld: str, verplicht: bool) -> None:
    if veld not in u and not verplicht:
        return
    assert isinstance(u.get(veld), str) and u[veld].strip(), veld


def lees_uitzonderingen(path: Path, vandaag: dt.date) -> dict:
    """{'geldig': [...], 'verlopen': n, 'ongeldig': n}. Ontbrekend bestand = geen uitzonderingen (geen fout).

    Secret-uitzonderingen (gitleaks, trivy-secret) zijn smal: een exact pad zonder glob, een echte regel (geen "*")
    en een aantal: méér vondsten van die regel in dat bestand blokkeren weer. trivy-vuln: een echt CVE/GHSA-id,
    pakket en pad optioneel (glob, standaard alles). vastgelegd mag niet in de toekomst liggen."""
    uit = {"geldig": [], "verlopen": 0, "ongeldig": 0}
    if not path.is_file():
        return uit
    data = _load(path)
    regels = data.get("uitzonderingen") if isinstance(data, dict) else None
    if not isinstance(regels, list):
        uit["ongeldig"] = 1
        return uit
    for u in regels:
        try:
            assert isinstance(u, dict) and u.get("scanner") in SCANNERS
            for veld in ("regel", "reden", "eigenaar", "vastgelegd", "tot"):
                _str(u, veld, True)
            assert u["regel"] != "*"
            if u["scanner"] in SECRET_SCANNERS:
                _str(u, "pad", True)
                assert not GLOB & set(u["pad"]) and "pakket" not in u
                assert isinstance(u.get("aantal"), int) and not isinstance(u["aantal"], bool) and u["aantal"] >= 1
            else:
                _str(u, "pad", False)
                _str(u, "pakket", False)
                assert "aantal" not in u
            van = dt.date.fromisoformat(u["vastgelegd"])
            tot = dt.date.fromisoformat(u["tot"])
            assert van <= vandaag and van <= tot <= van + dt.timedelta(days=MAX_DAGEN)
        except (AssertionError, KeyError, TypeError, ValueError):
            # stille-catch: ok — ongeldige uitzondering telt als ongeldig, wordt gemeld en dekt niets (fail-closed)
            uit["ongeldig"] += 1
            continue
        if tot < vandaag:
            uit["verlopen"] += 1
            continue
        uit["geldig"].append(u)
    return uit


def blokkerend_na_uitzonderingen(gitleaks: list | None, trivy: dict, uitz: list) -> dict:
    """Aantallen die blokkeren nadat geldige uitzonderingen zijn afgetrokken. Een secret-uitzondering dekt
    hooguit `aantal` vondsten (exact pad + regel); de rest blokkeert."""
    toegepast = 0
    secrets = 0
    ruimte = {}
    for u in uitz:
        if u["scanner"] in SECRET_SCANNERS:
            k = (u["scanner"], u["regel"], u["pad"])
            ruimte[k] = ruimte.get(k, 0) + u["aantal"]
    for scanner, vondsten in (("gitleaks", gitleaks or []), ("trivy-secret", trivy["secrets"])):
        for regel, pad in vondsten:
            k = (scanner, regel, pad)
            if ruimte.get(k, 0) > 0:
                ruimte[k] -= 1
                toegepast += 1
            else:
                secrets += 1
    critical = 0
    for vid, pakket, pad in trivy["critical_met_fix"]:
        if any(u["scanner"] == "trivy-vuln" and u["regel"] == vid
               and fnmatch.fnmatchcase(pad, u.get("pad", "*"))
               and fnmatch.fnmatchcase(pakket, u.get("pakket", "*")) for u in uitz):
            toegepast += 1
        else:
            critical += 1
    return {"secrets": secrets, "critical_met_fix": critical, "toegepast": toegepast}


def nieuw_in_pr(path: Path) -> int | None:
    """Op een pull_request: aantal uitzonderingen dat niet op de basis (BASE_SHA) stond. None = niet te bepalen."""
    import subprocess
    base = os.environ.get("BASE_SHA", "").strip()
    if os.environ.get("GITHUB_EVENT_NAME") != "pull_request" or not base:
        return None
    nu = _load(path) if path.is_file() else {"uitzonderingen": []}
    r = subprocess.run(["git", "show", f"{base}:{path.as_posix()}"], capture_output=True, text=True)
    try:
        oud = json.loads(r.stdout) if r.returncode == 0 else {"uitzonderingen": []}
        sleutel = lambda u: json.dumps(u, sort_keys=True)  # noqa: E731
        oude = {sleutel(u) for u in oud.get("uitzonderingen") or []}
        return sum(1 for u in (nu or {}).get("uitzonderingen") or [] if sleutel(u) not in oude)
    except (ValueError, AttributeError, TypeError):
        # stille-catch: ok — onleesbare basisversie = aantal onbekend (None); alleen de adviesregel "PR voegt N toe" vervalt, de poort zelf blijft blokkeren
        return None


def _vandaag() -> dt.date:
    raw = os.environ.get("SCAN_DATUM", "").strip()  # alleen voor de zelftest; onleesbaar = vandaag (UTC)
    try:
        return dt.date.fromisoformat(raw)
    except ValueError:
        # stille-catch: ok — onleesbare SCAN_DATUM (alleen zelftest) = vandaag; geen fout om te melden
        return dt.datetime.now(dt.timezone.utc).date()


def gitleaks_count(path: Path) -> int | None:
    """Aantal gitleaks-vondsten uit SARIF; None = rapport ontbreekt of is onleesbaar."""
    data = _load(path)
    if not isinstance(data, dict) or not isinstance(data.get("runs"), list):
        return None
    return sum(len(run.get("results") or []) for run in data["runs"])


def trivy_counts(path: Path) -> dict | None:
    data = _load(path)
    if not isinstance(data, dict):
        return None
    vuln = {s: 0 for s in SEVERITIES}
    vuln_fix = {s: 0 for s in SEVERITIES}
    misconfig = {s: 0 for s in SEVERITIES}
    secrets = 0
    for result in data.get("Results") or []:
        for v in result.get("Vulnerabilities") or []:
            sev = (v.get("Severity") or "UNKNOWN").upper()
            sev = sev if sev in vuln else "UNKNOWN"
            vuln[sev] += 1
            if v.get("FixedVersion"):
                vuln_fix[sev] += 1
        secrets += len(result.get("Secrets") or [])
        for m in result.get("Misconfigurations") or []:
            if (m.get("Status") or "FAIL").upper() != "FAIL":
                continue
            sev = (m.get("Severity") or "UNKNOWN").upper()
            misconfig[sev if sev in misconfig else "UNKNOWN"] += 1
    return {"kwetsbaarheden": vuln, "kwetsbaarheden_met_fix": vuln_fix,
            "secrets": secrets, "misconfiguraties": misconfig}


def semgrep_counts(path: Path) -> dict | None:
    data = _load(path)
    if not isinstance(data, dict) or "results" not in data:
        return None
    per_sev: dict[str, int] = {"ERROR": 0, "WARNING": 0, "INFO": 0}
    for r in data.get("results") or []:
        sev = str((r.get("extra") or {}).get("severity") or "INFO").upper()
        per_sev[sev] = per_sev.get(sev, 0) + 1
    return {"bevindingen": per_sev, "scanfouten": len(data.get("errors") or [])}


def _rc(name: str) -> int | None:
    raw = os.environ.get(name, "").strip()
    return int(raw) if raw.lstrip("-").isdigit() else None


def build(scan_dir: Path, uitzonderingen: Path | None = None) -> dict:
    tools = {
        "gitleaks": {"rc": _rc("GITLEAKS_RC"), "telling": gitleaks_count(scan_dir / "gitleaks.sarif")},
        "trivy": {"rc": _rc("TRIVY_RC"), "telling": trivy_counts(scan_dir / "trivy.json")},
        "semgrep": {"rc": _rc("SEMGREP_RC"), "telling": semgrep_counts(scan_dir / "semgrep.json")},
    }
    fouten = []
    for naam, t in tools.items():
        # Elke scanner draait met exit-code 0 bij vondsten; elke andere rc of een ontbrekend rapport = fout.
        if t["rc"] != 0 or t["telling"] is None:
            fouten.append(naam)
    trivy = tools["trivy"]["telling"] or {}
    secrets = (tools["gitleaks"]["telling"] or 0) + (trivy.get("secrets") or 0)
    critical_fix = (trivy.get("kwetsbaarheden_met_fix") or {}).get("CRITICAL", 0)
    uitz_pad = uitzonderingen or Path(os.environ.get("UITZONDERINGEN", ".github/security-scan/uitzonderingen.json"))
    uitz = lees_uitzonderingen(uitz_pad, _vandaag())
    blok = blokkerend_na_uitzonderingen(gitleaks_vondsten(scan_dir / "gitleaks.sarif"),
                                        trivy_vondsten(scan_dir / "trivy.json"), uitz["geldig"])
    return {
        "repo": os.environ.get("GITHUB_REPOSITORY", ""),
        "sha": os.environ.get("GITHUB_SHA", ""),
        "event": os.environ.get("GITHUB_EVENT_NAME", ""),
        "modus": "blokkerend" if os.environ.get("BLOKKEREND", "false").lower() == "true" else "rapporterend",
        "tools": tools,
        "scannerfouten": fouten,
        "secrets_totaal": secrets,
        "critical_met_fix": critical_fix,
        "secrets_blokkerend": blok["secrets"],
        "critical_met_fix_blokkerend": blok["critical_met_fix"],
        "uitzonderingen": {"regels_geldig": len(uitz["geldig"]), "verlopen": uitz["verlopen"],
                           "ongeldig": uitz["ongeldig"], "vondsten_uitgezonderd": blok["toegepast"],
                           "nieuw_in_pr": nieuw_in_pr(uitz_pad)},
    }


def _fmt(n) -> str:
    return "FOUT" if n is None else str(n)


def markdown(s: dict) -> str:
    g = s["tools"]["gitleaks"]["telling"]
    t = s["tools"]["trivy"]["telling"]
    sg = s["tools"]["semgrep"]["telling"]
    lines = [
        f"## Security-scan ({s['modus']})",
        "",
        "Alleen aantallen; details staan in het artefact `security-scan` (14 dagen, geredigeerd).",
        "",
        "| Scanner | Wat | Aantal |",
        "|---|---|---|",
        f"| gitleaks | secrets | {_fmt(g)} |",
    ]
    if t is None:
        lines.append("| Trivy fs | alles | FOUT |")
    else:
        v, vf, m = t["kwetsbaarheden"], t["kwetsbaarheden_met_fix"], t["misconfiguraties"]
        lines += [
            f"| Trivy fs | kwetsbaarheden C/H/M/L | {v['CRITICAL']}/{v['HIGH']}/{v['MEDIUM']}/{v['LOW']} |",
            f"| Trivy fs | waarvan met fix C/H | {vf['CRITICAL']}/{vf['HIGH']} |",
            f"| Trivy fs | secrets | {t['secrets']} |",
            f"| Trivy fs | misconfiguraties C/H/M/L | {m['CRITICAL']}/{m['HIGH']}/{m['MEDIUM']}/{m['LOW']} |",
        ]
    if sg is None:
        lines.append("| Semgrep CE | bevindingen | FOUT |")
    else:
        b = sg["bevindingen"]
        lines.append(f"| Semgrep CE | bevindingen ERROR/WARNING/INFO | {b.get('ERROR', 0)}/{b.get('WARNING', 0)}/{b.get('INFO', 0)} |")
        lines.append(f"| Semgrep CE | bestanden met scanfout | {sg['scanfouten']} |")
    u = s["uitzonderingen"]
    lines += [
        f"| Blokkerend | secrets / CRITICAL met fix, na uitzonderingen | {s['secrets_blokkerend']}/{s['critical_met_fix_blokkerend']} |",
        f"| Uitzonderingen | geldige regels / verlopen / ongeldig / vondsten uitgezonderd | "
        f"{u['regels_geldig']}/{u['verlopen']}/{u['ongeldig']}/{u['vondsten_uitgezonderd']} |",
    ]
    if s["scannerfouten"]:
        lines += ["", f"**Scanner niet (volledig) gedraaid:** {', '.join(s['scannerfouten'])}"]
    if u.get("nieuw_in_pr"):
        lines += ["", f"**Deze PR voegt {u['nieuw_in_pr']} uitzondering(en) toe:** reviewer, loop reden en eigenaar na."]
    if s["modus"] == "blokkerend":
        lines += ["", "Blokkerend op elk secret en op CRITICAL met fix, behalve geldige uitzonderingen "
                  "(.github/security-scan/uitzonderingen.json; kaart 6374fb23)."]
    else:
        lines += ["", "Rapporterend: vondsten blokkeren niet (BLOKKEREND staat uit; kaart 6374fb23)."]
    return "\n".join(lines) + "\n"


def should_fail(s: dict) -> bool:
    if s["modus"] != "blokkerend":
        return False
    return bool(s["secrets_blokkerend"] or s["critical_met_fix_blokkerend"] or s["scannerfouten"]
                or s["uitzonderingen"]["ongeldig"])


def main() -> int:
    scan_dir = Path(os.environ.get("SCAN_DIR", "security-scan"))
    s = build(scan_dir)
    (scan_dir / "security-scan-tellingen.json").write_text(json.dumps(s, indent=2) + "\n", encoding="utf-8")
    md = markdown(s)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write(md)
    print(md)
    for naam in s["scannerfouten"]:
        print(f"::warning title=security-scan::{naam} draaide niet volledig (zie de stap-log)")
    if s["secrets_blokkerend"]:
        print(f"::warning title=security-scan::{s['secrets_blokkerend']} mogelijke secret(s) zonder uitzondering; zie het artefact, niet herhalen in tickets of chat")
    if s["uitzonderingen"]["ongeldig"]:
        print(f"::warning title=security-scan::{s['uitzonderingen']['ongeldig']} ongeldige uitzondering(en) in uitzonderingen.json (genegeerd)")
    if s["uitzonderingen"].get("nieuw_in_pr"):
        print(f"::warning title=security-scan::deze PR voegt {s['uitzonderingen']['nieuw_in_pr']} uitzondering(en) toe; review verplicht")
    if s["uitzonderingen"]["verlopen"]:
        print(f"::warning title=security-scan::{s['uitzonderingen']['verlopen']} verlopen uitzondering(en): die vondsten tellen weer mee")
    if should_fail(s):
        print("::error title=security-scan::blokkerende drempel overschreden")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
