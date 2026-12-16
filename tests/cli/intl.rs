use super::common::*;

#[cfg(all(feature = "node", not(feature = "icu4x"), target_os = "linux"))]
#[test]
fn date_zone_names_follow_the_startup_locale() {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env_remove("LC_ALL")
        .env_remove("LC_MESSAGES")
        .env_remove("LC_TIME")
        .env("LANG", "fr_FR.UTF-8")
        .env("TZ", "Europe/Zurich")
        .args([
            "-e",
            r#"
const d=new Date('2025-01-01T12:00:00Z');
const formatter=new Intl.DateTimeFormat('fr-FR',{timeZoneName:'long'});
const zone=formatter.formatToParts(d).find(p=>p.type==='timeZoneName').value;
const suffix='('+zone+')';
if (!d.toString().endsWith(suffix) || !d.toTimeString().endsWith(suffix)) throw Error(d.toString());
process.stdout.write(formatter.resolvedOptions().timeZone);
"#,
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "Europe/Zurich");
}

#[test]
fn intl_feature_and_api_selection() {
    let dir = TempDir::new("intl-features");
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"import {{ features }} from "nanojs:runtime-info";
if (features().includes("icu4x") !== {}) throw new Error("wrong ICU4X feature flag");
if ((typeof Intl === "object") !== {}) throw new Error("wrong Intl exposure");"#,
            cfg!(feature = "icu4x"),
            cfg!(any(feature = "node", feature = "winter-tc")),
        ),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
fn run_intl_fixture(name: &str, source: &str) {
    // Select the expectations from the build, independently of the observed output.
    let icu4x = cfg!(feature = "icu4x");
    run_node_fixture(name, &format!("globalThis.testICU4X = {icu4x};\n{source}"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_core_fixture() {
    run_intl_fixture("intl-core", include_str!("../fixtures/intl-core.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_number_fixture() {
    run_intl_fixture("intl-number", include_str!("../fixtures/intl-number.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_date_fixture() {
    run_intl_fixture("intl-date", include_str!("../fixtures/intl-date.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_text_fixture() {
    run_intl_fixture("intl-text", include_str!("../fixtures/intl-text.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_names_fixture() {
    run_intl_fixture("intl-names", include_str!("../fixtures/intl-names.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_duration_fixture() {
    run_intl_fixture(
        "intl-duration",
        include_str!("../fixtures/intl-duration.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_vm_realm_installs_intl() {
    let dir = TempDir::new("intl-vm");
    let entry = dir.write(
        "entry.mjs",
        r#"
import vm from "node:vm";
const sandbox = {};
const context = vm.createContext(sandbox);
const result = vm.runInContext(
  "[Intl.getCanonicalLocales('sh')[0], new Intl.Locale('sr-Latn-RS').region, new Intl.Locale('th').getCalendars()[0], 'İ'.toLocaleLowerCase('tr')]",
  context,
);
const expected = ["sr-Latn", "RS", "buddhist", "i"];
if (JSON.stringify(result) !== JSON.stringify(expected)) {
  throw new Error("vm Intl mismatch: " + JSON.stringify(result));
}
if (typeof sandbox.Intl !== "undefined") {
  throw new Error("Intl leaked into the sandbox object");
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}
