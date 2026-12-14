"""Zelftest van samenvatting.py; draait in de workflow vóór de samenvatting."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "samenvatting.py"
SECRET = "NEP-GEHEIM-waarde-nooit-in-log"


def write_reports(d: Path, *, leaks=1, crit_fix=1, semgrep=True):
    (d / "gitleaks.sarif").write_text(json.dumps({"runs": [{"results": [
        {"ruleId": "aws-access-token", "message": {"text": SECRET}}] * leaks}]}))
    (d / "trivy.json").write_text(json.dumps({"Results": [
        {"Target": "geheim/pad/package-lock.json", "Vulnerabilities": (
            [{"Severity": "CRITICAL", "FixedVersion": "1.2.3", "PkgName": "lodash"}] * crit_fix
            + [{"Severity": "CRITICAL", "FixedVersion": ""}, {"Severity": "HIGH", "FixedVersion": "2"},
               {"Severity": "WEIRD"}])},
        {"Target": "x", "Secrets": [{"Match": SECRET}],
         "Misconfigurations": [{"Severity": "HIGH", "Status": "FAIL"}, {"Severity": "LOW", "Status": "PASS"}]},
    ]}))
    if semgrep:
        (d / "semgrep.json").write_text(json.dumps({"results": [
            {"extra": {"severity": "ERROR", "lines": SECRET}}, {"extra": {"severity": "WARNING"}}],
            "errors": [{}]}))


def run(d: Path, **env):
    base = {k: v for k, v in os.environ.items()
            if k not in ("GITHUB_STEP_SUMMARY", "BLOKKEREND", "GITHUB_EVENT_NAME", "BASE_SHA")}
    base.update({"SCAN_DIR": str(d), "GITLEAKS_RC": "0", "TRIVY_RC": "0", "SEMGREP_RC": "0",
                 "UITZONDERINGEN": str(d / "uitzonderingen.json"), "SCAN_DATUM": "2026-12-15"})
    base.update(env)
    return subprocess.run([sys.executable, "-I", str(SCRIPT)], env=base, capture_output=True, text=True)


class SamenvattingTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def tellingen(self):
        return json.loads((self.d / "security-scan-tellingen.json").read_text())

    def test_telt_correct(self):
        write_reports(self.d, leaks=2, crit_fix=3)
        p = run(self.d)
        self.assertEqual(p.returncode, 0, p.stderr)
        t = self.tellingen()
        self.assertEqual(t["tools"]["gitleaks"]["telling"], 2)
        tr = t["tools"]["trivy"]["telling"]
        self.assertEqual(tr["kwetsbaarheden"]["CRITICAL"], 4)
        self.assertEqual(tr["kwetsbaarheden_met_fix"]["CRITICAL"], 3)
        self.assertEqual(tr["kwetsbaarheden"]["UNKNOWN"], 1)
        self.assertEqual(tr["secrets"], 1)
        self.assertEqual(tr["misconfiguraties"]["HIGH"], 1)
        self.assertEqual(tr["misconfiguraties"]["LOW"], 0)  # PASS telt niet
        self.assertEqual(t["tools"]["semgrep"]["telling"]["bevindingen"]["ERROR"], 1)
        self.assertEqual(t["secrets_totaal"], 3)
        self.assertEqual(t["critical_met_fix"], 3)
        self.assertEqual(t["scannerfouten"], [])
        self.assertIn("| gitleaks | secrets | 2 |", p.stdout)

    def test_geen_inhoud_in_uitvoer(self):
        write_reports(self.d)
        p = run(self.d)
        uit = p.stdout + p.stderr + (self.d / "security-scan-tellingen.json").read_text()
        for verboden in (SECRET, "geheim/pad", "lodash", "aws-access-token"):
            self.assertNotIn(verboden, uit)

    def test_rapporterend_faalt_nooit(self):
        write_reports(self.d)
        p = run(self.d, GITLEAKS_RC="2", BLOKKEREND="false")
        self.assertEqual(p.returncode, 0)
        self.assertIn("::warning", p.stdout)
        self.assertEqual(self.tellingen()["scannerfouten"], ["gitleaks"])

    def test_ontbrekend_rapport_is_scannerfout(self):
        write_reports(self.d, semgrep=False)
        run(self.d)
        t = self.tellingen()
        self.assertEqual(t["scannerfouten"], ["semgrep"])
        self.assertIsNone(t["tools"]["semgrep"]["telling"])

    def test_ontbrekende_rc_is_scannerfout(self):
        write_reports(self.d)
        env = {"TRIVY_RC": ""}
        run(self.d, **env)
        self.assertEqual(self.tellingen()["scannerfouten"], ["trivy"])

    def test_blokkerend_faalt_op_secret(self):
        write_reports(self.d, leaks=1, crit_fix=0)
        self.assertEqual(run(self.d, BLOKKEREND="true").returncode, 1)

    def test_blokkerend_faalt_op_critical_met_fix(self):
        write_reports(self.d, leaks=0, crit_fix=1)
        (self.d / "trivy.json").write_text(json.dumps({"Results": [
            {"Vulnerabilities": [{"Severity": "CRITICAL", "FixedVersion": "1"}]}]}))
        self.assertEqual(run(self.d, BLOKKEREND="true").returncode, 1)

    def test_blokkerend_faalt_op_scannerfout(self):
        write_reports(self.d, leaks=0, crit_fix=0)
        (self.d / "trivy.json").write_text(json.dumps({"Results": []}))
        self.assertEqual(run(self.d, BLOKKEREND="true", SEMGREP_RC="124").returncode, 1)

    def test_blokkerend_schoon_slaagt(self):
        write_reports(self.d, leaks=0, crit_fix=0)
        (self.d / "trivy.json").write_text(json.dumps({"Results": [
            {"Vulnerabilities": [{"Severity": "CRITICAL", "FixedVersion": ""}]}]}))
        self.assertEqual(run(self.d, BLOKKEREND="true").returncode, 0)

    def test_step_summary(self):
        write_reports(self.d)
        summ = self.d / "summary.md"
        run(self.d, GITHUB_STEP_SUMMARY=str(summ))
        self.assertIn("Security-scan (rapporterend)", summ.read_text())


def uitz(d: Path, *regels, ruw=None):
    (d / "uitzonderingen.json").write_text(ruw if ruw is not None else json.dumps({"uitzonderingen": list(regels)}))


def regel(**kw):
    u = {"scanner": "gitleaks", "regel": "aws-access-token", "pad": "tests/a.py", "aantal": 1, "reden": "testwaarde",
         "eigenaar": "trein-x", "vastgelegd": "2026-12-02", "tot": "2027-03-15"}
    u.update(kw)
    return {k: v for k, v in u.items() if v is not None}


def vuln(**kw):
    return regel(**{"scanner": "trivy-vuln", "pad": None, "aantal": None, **kw})


def rapport(d: Path, *, leaks=(), trivy_secrets=(), crit=()):
    (d / "gitleaks.sarif").write_text(json.dumps({"runs": [{"results": [
        {"ruleId": r, "message": {"text": SECRET},
         "locations": [{"physicalLocation": {"artifactLocation": {"uri": p}, "region": {"startLine": 1}}}]}
        for r, p in leaks]}]}))
    (d / "trivy.json").write_text(json.dumps({"Results": [
        {"Target": p, "Vulnerabilities": [{"Severity": "CRITICAL", "FixedVersion": "9", "VulnerabilityID": v,
                                            "PkgName": k}]} for v, k, p in crit]
        + [{"Target": p, "Secrets": [{"RuleID": r, "Match": SECRET}]} for r, p in trivy_secrets]}))
    (d / "semgrep.json").write_text(json.dumps({"results": [], "errors": []}))


class UitzonderingenTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def t(self):
        return json.loads((self.d / "security-scan-tellingen.json").read_text())

    def test_uitzondering_op_pad_en_regel(self):
        rapport(self.d, leaks=[("aws-access-token", "tests/a.py"), ("aws-access-token", "app/x.py"),
                               ("jwt", "tests/a.py")])
        uitz(self.d, regel())
        p = run(self.d, BLOKKEREND="true")
        t = self.t()
        self.assertEqual((t["secrets_totaal"], t["secrets_blokkerend"]), (3, 2))
        self.assertEqual(t["uitzonderingen"]["vondsten_uitgezonderd"], 1)
        self.assertEqual(p.returncode, 1)

    def test_alles_uitgezonderd_slaagt_blokkerend(self):
        rapport(self.d, leaks=[("jwt", "tests/c.py"), ("jwt", "tests/c.py")],
                trivy_secrets=[("jwt-token", ".github/w.yaml")], crit=[("CVE-1", "pillow", "backend/uv.lock")])
        uitz(self.d, regel(regel="jwt", pad="tests/c.py", aantal=2),
             regel(scanner="trivy-secret", regel="jwt-token", pad=".github/w.yaml"), vuln(regel="CVE-1", pakket="pillow"))
        p = run(self.d, BLOKKEREND="true")
        self.assertEqual(p.returncode, 0, p.stdout)
        t = self.t()
        self.assertEqual((t["secrets_blokkerend"], t["critical_met_fix_blokkerend"]), (0, 0))
        self.assertEqual((t["secrets_totaal"], t["critical_met_fix"]), (3, 1))  # totalen blijven zichtbaar

    def test_ander_pakket_valt_er_niet_onder(self):
        rapport(self.d, crit=[("CVE-1", "pillow", "uv.lock"), ("CVE-1", "lodash", "uv.lock")])
        uitz(self.d, vuln(regel="CVE-1", pakket="pillow"))
        run(self.d)
        self.assertEqual(self.t()["critical_met_fix_blokkerend"], 1)

    def test_verlopen_telt_weer_mee(self):
        rapport(self.d, leaks=[("aws-access-token", "tests/a.py")])
        uitz(self.d, regel(vastgelegd="2026-12-01", tot="2026-12-14"))
        p = run(self.d, BLOKKEREND="true")
        self.assertEqual(p.returncode, 1)
        self.assertEqual(self.t()["uitzonderingen"]["verlopen"], 1)
        self.assertIn("verlopen", p.stdout)

    def test_laatste_dag_geldt_nog(self):
        rapport(self.d, leaks=[("aws-access-token", "tests/a.py")])
        uitz(self.d, regel(vastgelegd="2026-12-01", tot="2026-12-15"))
        self.assertEqual(run(self.d, BLOKKEREND="true").returncode, 0)

    def test_ongeldige_regels_gelden_niet_en_falen_blokkerend(self):
        rapport(self.d, leaks=[("aws-access-token", "tests/a.py")])
        ongeldig = [regel(reden=""), regel(tot="2028-01-01"), regel(scanner="semgrep"), regel(tot="morgen"),
                    regel(eigenaar=None), regel(vastgelegd="2026-12-20", tot="2027-01-01"),  # vastgelegd in de toekomst
                    regel(pad=["tests/a.py"]), regel(pad="tests/*"), regel(pad=""), regel(pad=None),
                    regel(regel="*"), regel(aantal=None), regel(aantal=0), regel(aantal=True), regel(aantal="1"),
                    vuln(regel="*"), vuln(regel="CVE-1", pakket=7), regel(pakket="x"), vuln(regel="CVE-1", aantal=1)]
        uitz(self.d, *ongeldig)
        p = run(self.d, BLOKKEREND="true")
        t = self.t()
        self.assertEqual(t["uitzonderingen"]["ongeldig"], len(ongeldig))
        self.assertEqual(t["secrets_blokkerend"], 1)
        self.assertEqual(p.returncode, 1)

    def test_ongeldige_regel_faalt_ook_zonder_vondsten(self):
        rapport(self.d)
        uitz(self.d, regel(tot="2099-01-01"))
        self.assertEqual(run(self.d, BLOKKEREND="true").returncode, 1)
        self.assertEqual(run(self.d, BLOKKEREND="false").returncode, 0)

    def test_rapporterend_met_rare_types_crasht_niet(self):
        rapport(self.d, leaks=[("aws-access-token", "tests/a.py")])
        uitz(self.d, regel(pad=["x"]), regel(aantal=[1]), vuln(regel="CVE-1", pakket={"a": 1}), "geen dict")
        p = run(self.d, BLOKKEREND="false", SCAN_DATUM="kapot")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.t()["uitzonderingen"]["ongeldig"], 4)

    def test_aantal_begrenst(self):
        rapport(self.d, leaks=[("aws-access-token", "tests/a.py")] * 3)
        uitz(self.d, regel(aantal=2))
        p = run(self.d, BLOKKEREND="true")
        self.assertEqual(p.returncode, 1)
        self.assertEqual((self.t()["secrets_blokkerend"], self.t()["uitzonderingen"]["vondsten_uitgezonderd"]), (1, 2))

    def test_exact_pad_ook_met_haken(self):
        rapport(self.d, leaks=[("jwt", "app/[locale]/page.tsx"), ("jwt", "app/l/page.tsx")])
        uitz(self.d, regel(regel="jwt", pad="app/[locale]/page.tsx"))
        run(self.d)
        self.assertEqual(self.t()["uitzonderingen"]["ongeldig"], 1)  # glob-tekens in een secret-pad: ongeldig
        uitz(self.d, regel(regel="jwt", pad="app/l/page.tsx"))
        run(self.d)
        self.assertEqual(self.t()["secrets_blokkerend"], 1)  # alleen het exacte pad

    def test_voettekst_volgt_modus(self):
        rapport(self.d)
        self.assertIn("Rapporterend: vondsten blokkeren niet", run(self.d, BLOKKEREND="false").stdout)
        self.assertIn("Blokkerend op elk secret", run(self.d, BLOKKEREND="true").stdout)

    def test_nieuwe_uitzonderingen_in_pr_zichtbaar(self):
        import shutil
        repo = self.d / "repo"
        (repo / ".github/security-scan").mkdir(parents=True)
        g = lambda *a: subprocess.run(["git", "-C", str(repo), *a], capture_output=True, text=True, check=True)  # noqa: E731
        g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t")
        f = repo / ".github/security-scan/uitzonderingen.json"
        f.write_text(json.dumps({"uitzonderingen": [regel()]}))
        g("add", "."); g("commit", "-qm", "basis")
        base = g("rev-parse", "HEAD").stdout.strip()
        f.write_text(json.dumps({"uitzonderingen": [regel(), regel(pad="tests/b.py")]}))
        rapport(self.d)
        env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_STEP_SUMMARY", "BLOKKEREND")}
        env.update({"SCAN_DIR": str(self.d), "GITLEAKS_RC": "0", "TRIVY_RC": "0", "SEMGREP_RC": "0",
                    "SCAN_DATUM": "2026-12-15", "GITHUB_EVENT_NAME": "pull_request", "BASE_SHA": base})
        env.pop("UITZONDERINGEN", None)
        p = subprocess.run([sys.executable, "-I", str(SCRIPT)], env=env, capture_output=True, text=True, cwd=repo)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.t()["uitzonderingen"]["nieuw_in_pr"], 1)
        self.assertIn("voegt 1 uitzondering", p.stdout)
        shutil.rmtree(repo)

    def test_kapot_bestand_fail_closed(self):
        rapport(self.d)
        uitz(self.d, ruw="{geen json")
        self.assertEqual(run(self.d, BLOKKEREND="true").returncode, 1)

    def test_geen_bestand_is_geen_fout(self):
        rapport(self.d)
        self.assertEqual(run(self.d, BLOKKEREND="true").returncode, 0)

    def test_geen_ids_of_paden_in_uitvoer(self):
        rapport(self.d, leaks=[("aws-access-token", "geheim/pad.py")], crit=[("CVE-1", "lodash", "geheim/lock")])
        uitz(self.d, regel(pad="geheim/*"))
        p = run(self.d)
        uit = p.stdout + p.stderr + (self.d / "security-scan-tellingen.json").read_text()
        for verboden in (SECRET, "geheim/", "lodash", "aws-access-token", "CVE-1", "trein-x", "testwaarde"):
            self.assertNotIn(verboden, uit)


if __name__ == "__main__":
    unittest.main()
