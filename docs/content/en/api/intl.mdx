# Internationalization

Format dates, numbers and durations with the built-in `Intl` object. Both the node and winter-tc features install it.

```js
const seconds = new Intl.NumberFormat("en", { style: "unit", unit: "second" });
console.log(seconds.format(42));
```

## API coverage

The engine installs an ECMA-402 `Intl` global for every `node` or
`winter-tc` build, including each `node:vm` realm and Worker engine. The
constructors, locale matching, Unicode extension handling, and error behavior
are implemented in JavaScript; language data, calendars, collations,
time-zone and currency tables come from the ICU4C 78.3 library linked through
`pkg-config icu-i18n` / `icu-uc`. The Nix flake pins `icu78`, the same major
data version as the flake's Node 24. ICU's shared libraries are a runtime
dependency in addition to the build-time headers. `std-api`-only and
featureless builds do not probe or link ICU and do not expose `Intl`.

Implemented entry points:

- `Intl.getCanonicalLocales`, `Intl.supportedValuesOf`
  (`calendar`, `collation`, `currency`, `numberingSystem`, `timeZone`,
  `unit`).
- `Intl.Locale` with `language`, `script`, `region`, `baseName`, `calendar`,
  `caseFirst`, `collation`, `firstDayOfWeek`, `hourCycle`, `numeric`,
  `numberingSystem`, `toString`, `maximize`, `minimize`, and the
  `getCalendars`/`getCollations`/`getHourCycles`/`getNumberingSystems`/
  `getTextInfo`/`getTimeZones`/`getWeekInfo` methods plus their legacy
  accessor aliases, and the ECMA-402 2026 `variants` option/getter. Option
  overrides, `-u-` keyword canonicalization (including `yes`/`true` alias
  handling), duplicate keyword handling, CLDR language/territory/script and
  subdivision aliases, and the `rg`/`sd`/likely-subtags region preference for
  locale-info methods follow ECMA-402 2026 with CLDR 48 data.
- `Intl.Collator`, `Intl.DateTimeFormat`, `Intl.DisplayNames`,
  `Intl.DurationFormat`, `Intl.ListFormat`, `Intl.NumberFormat`,
  `Intl.PluralRules`, `Intl.RelativeTimeFormat`, and `Intl.Segmenter`. The
  shared 2026 fallback symbol (`IntlLegacyConstructedSymbol`) is used by the
  legacy-called `Intl.NumberFormat`/`Intl.DateTimeFormat` paths.
- Prototype integration: `String.prototype.localeCompare`,
  `toLocaleLowerCase`, `toLocaleUpperCase`; `Number.prototype.toLocaleString`;
  `BigInt.prototype.toLocaleString`; `Date.prototype.toLocaleString`,
  `toLocaleDateString`, `toLocaleTimeString` with the V8 component defaults;
  `Array.prototype.toLocaleString` and `%TypedArray%.prototype.toLocaleString`
  forward `locales`/`options` to element formatters.

Data-driven values reflect the installed constructors and the pinned ICU
build, not a frozen English table:

- `calendar` is the ECMA-402 era-monthcode required set (16 canonical
  identifiers; `islamic` and `islamic-rgsa` are excluded because formatting
  canonicalizes them to `islamic-civil`).
- `collation` and `currency` are filtered through the installed `Intl.Collator`
  and `Intl.DisplayNames` implementations, so the enumeration and the
  constructors agree; with ICU 78.3 the current fixture observes 11 collations
  and 307 ISO-4217 codes.
- `numberingSystem` is the concrete non-algorithmic ICU list (78 identifiers
  with ICU 78.3).
- `timeZone` follows ECMA-402 2026 `AvailablePrimaryTimeZoneIdentifiers`:
  sorted unique canonical IDs including `UTC` and the `Etc/GMT±N` zones,
  excluding `SystemV/*`, `Etc/UTC`, and `Etc/GMT` (445 identifiers with ICU
  78.3).
- `unit` is the ECMA-402 fixed whitelist.

All lists are sorted, unique, and returned as fresh arrays. Unsupported
locales fall back to the process default locale (`en-US` when the environment
reports the POSIX locale). The implementation does not call Node or link V8.

## Test262 snapshot

The official Test262 `intl402` tree at commit
`2e58f87d8350ad51224617a041c6e041d52f8444` was run against this checkout with
the pinned ICU 78.3 data:

| Status | Count |
| --- | ---: |
| pass | 1272 |
| fail | 0 |
| skip | 2122 |

All `Locale/` tests pass (189 pass, 1 host-realm skip), and the `Intl/`
namespace tests pass (66). Skips are runner limitations, not Intl failures:
Temporal (2111), host-realm/agent tests (11), and tests that require the
`module`/`async`/`raw` flags. These counts are a point-in-time Test262 snapshot
for the pinned data. They cover the implemented ECMA-402 2026 surface and do
not claim complete ECMA-402 or Node 24 parity; `Temporal` remains out of scope,
and CLDR-dependent output can change with the linked ICU data version.
