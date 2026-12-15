use super::common::*;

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
