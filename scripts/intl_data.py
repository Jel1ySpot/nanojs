"""Extract supplementary CLDR patterns missing from ICU4X's ECMA-402 surface.

Run with the directory containing the merged Unicode CLDR 48.0.0 npm packages
cldr-{core,bcp47,dates-full,numbers-full,units-full,localenames-full}.
The generated files are checked in. Cargo never downloads or regenerates them.
"""

import json
from pathlib import Path
import re
import sys
import zlib

root = Path(sys.argv[1])
out = Path(__file__).resolve().parents[1] / "src/native/intl/data"
out.mkdir(exist_ok=True)


def read(path):
    return json.loads((root / (path + ".json")).read_text())


def supplemental(name):
    return read("supplemental/" + name)["supplemental"][name]


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


assert read("supplemental/weekData")["supplemental"]["version"]["_cldrVersion"] == "48"
(out / "LICENSE").write_bytes((root / "LICENSE").read_bytes())
units = sorted(re.findall(r'"([a-z-]+)"', (out.parents[2] / "js/intl/number.js")
                         .read_text().split("const SANCTIONED_SIMPLE_UNITS = [")[1].split("]")[0]))
aliases = {}
for path in sorted((root / "bcp47").glob("*.json")):
    for group in json.loads(path.read_text())["keyword"].values():
        for key, types in group.items():
            for name, item in types.items():
                if isinstance(item, dict):
                    for alias in item.get("_alias", "").split():
                        aliases.setdefault(key, {})[alias.lower()] = item.get("_preferred", name)
                    if "_preferred" in item:
                        aliases.setdefault(key, {})[name] = item["_preferred"]

zones = {}
primary = ["UTC"]
for code, item in read("bcp47/timezone")["keyword"]["u"]["tz"].items():
    if not isinstance(item, dict) or "_alias" not in item or code == "unk":
        continue
    name = item["_alias"].split()[0]
    region = "001" if name.startswith("Etc/") else code[:2].upper()
    zones.setdefault(region, []).append(name)
    if code not in ("gmt", "utc"):
        primary.append(name)

locales = read("availableLocales")["availableLocales"]["full"]
global_data = {
    "alias": aliases,
    "zones": {k: sorted(v) for k, v in zones.items()},
    "timeZone": sorted(primary),
    "calendar": sorted(k for k, v in read("bcp47/calendar")["keyword"]["u"]["ca"].items()
                       if isinstance(v, dict) and "_preferred" not in v and k not in ("islamic", "islamic-rgsa")),
    "prefs": {k: [aliases["ca"].get(c, c) for c in v]
              for k, v in supplemental("calendarPreferenceData").items()},
    "week": supplemental("weekData"),
    "hour": {k: v["_preferred"] for k, v in supplemental("timeData").items()},
    "digits": {k: v["_digits"] for k, v in supplemental("numberingSystems").items() if "_digits" in v},
    "fractions": {k: int(v["_digits"]) for k, v in supplemental("currencyData")["fractions"].items()},
    "unit": units,
    "pluralLocales": sorted(read("supplemental/plurals")["supplemental"]["plurals-type-cardinal"]),
    "locales": sorted(set(locales + read("defaultContent")["defaultContent"])),
    "index": {},
    "nu": {},
}


def extract(tag):
    def main(name):
        return read(f"main/{tag}/{name}")["main"][tag]

    numbers = main("numbers")["numbers"]
    global_data["nu"][tag] = numbers["defaultNumberingSystem"]
    cal = main("ca-gregorian")["dates"]["calendars"]["gregorian"]
    fields = main("dateFields")["dates"]["fields"]
    result = {
        "fields": {k: v["displayName"] for k, v in fields.items() if "displayName" in v},
        "calendar": main("localeDisplayNames")["localeDisplayNames"].get("types", {}).get("calendar", {}),
        "currency": main("currencies")["numbers"]["currencies"],
        "date": cal["dateFormats"],
        "time": cal["timeFormats"],
        "join": cal.get("dateTimeFormats-atTime", {}).get("standard", cal["dateTimeFormats"]),
        "skeleton": cal["dateTimeFormats"]["availableFormats"],
        "append": cal["dateTimeFormats"]["appendItems"],
        "interval": cal["dateTimeFormats"]["intervalFormats"]["intervalFormatFallback"],
    }
    unit_data = main("units")["units"]
    for width in ("long", "short", "narrow"):
        result[width] = {key.partition("-")[2] or key: value
                         for key, value in unit_data[width].items()
                         if key == "per" or all(s in units for s in key.partition("-")[2].split("-per-"))}
    for nu in sorted({"latn", numbers["defaultNumberingSystem"], "arab", "arabext"}):
        if "symbols-numberSystem-" + nu not in numbers:
            continue
        result[nu] = {k: numbers.get(k + "-numberSystem-" + nu) for k in
                      ("symbols", "decimalFormats", "percentFormats", "currencyFormats", "miscPatterns")}
    return result


# Store independent compressed blocks. Region variants share unchanged sections.
offsets = {}
with (out / "patterns.bin").open("wb") as blob:
    for tag in sorted(locales):
        data = extract(tag)
        if tag == "en":
            global_data["currency"] = sorted(data["currency"])
        for section, value in data.items():
            raw = encode(value)
            if raw not in offsets:
                block = zlib.compress(raw, 9)
                offsets[raw] = [blob.tell(), len(block)]
                blob.write(block)
            global_data["index"].setdefault(tag, {})[section] = offsets[raw]

# A language-region pair can imply a script. Use the region's CLDR data
# without exposing the inserted script in resolvedOptions (e.g. zh-TW).
available = set(global_data["locales"])
likely = supplemental("likelySubtags")
for tag in sorted(global_data["locales"]):
    parts = tag.split("-")
    if len(parts) != 3 or len(parts[1]) != 4:
        continue
    language, script, region = parts
    short = f"{language}-{region}"
    inferred = likely.get(short, likely.get(language, ""))
    if short in available or not inferred.startswith(f"{language}-{script}-"):
        continue
    base = next((k for k in (tag, f"{language}-{script}", language)
                 if k in global_data["index"]), None)
    if base:
        available.add(short)
        global_data["index"][short] = global_data["index"][base]
        global_data["nu"][short] = global_data["nu"][base]
global_data["locales"] = sorted(available)
(out / "index.json").write_bytes(encode(global_data) + b"\n")
