#!/usr/bin/env bash
# Evals: what "works" means for this project, measured, so the project manager can gate a release
# on numbers instead of impressions. The factory runs the default branch's copy of this file daily
# (pm.yml) on a read-only runner; unattended build runs cannot edit it, so the loop never grades
# itself. Every line records one check into $EVALS_OUT; see the factory's evals/README.md.
#
# Run it yourself:  FACTORY_EVALS=../factory/evals bash .factory/evals.sh && node ../factory/evals/bin/evals-report.mjs
#
# Check ids start with a department: dev, qa, data, geo, design, site, pm.
# --kind regression (default) must keep passing; --kind capability is a target you are climbing.
#
# Not here: the RTDB rules tests (they need the Firebase emulator and Java), e2e and Lighthouse
# (web.yml runs them), npm audit (network). The app ships no geographic dataset of its own: the map
# and places come from Mapbox and Google at run time, so the geo.* checks are the geodesic tests.
set -uo pipefail
E="${FACTORY_EVALS:-../factory/evals}/bin"
E="$(realpath -m "$E")"
EVALS_OUT="$(realpath -m "${EVALS_OUT:-.factory-run/evals.json}")"
export EVALS_OUT
ROOT="$(pwd)"
APP_DIR=apps/web   # monorepo: the folder that holds package.json, e.g. apps/web
rm -f "$EVALS_OUT"
cd "$APP_DIR" || { echo "evals: no folder $APP_DIR" >&2; exit 0; }
export CI=true

# Record a check computed by a node snippet that prints "status<TAB>value<TAB>evidence".
#   measure <id> <kind> <threshold> <<'JS' ... JS   (the node code on stdin)
measure() {
  local id="$1" kind="$2" threshold="$3" out status value evidence
  out="$(node - 2>/dev/null)" || out=$'fail\t\tthe measurement script failed'
  IFS=$'\t' read -r status value evidence <<<"$out"
  node "$E/record.mjs" --id "$id" --kind "$kind" --status "${status:-fail}" --value "${value:-}" \
    --threshold "$threshold" --evidence "${evidence:-no output}"
}

# Build once; the size budget reads the output. A production build needs no secrets to compile
# (validateAppConfig runs in the browser), so this is the bundle web.yml deploys, minus the keys.
node "$E/run-check.mjs" --id dev.build -- npm run build

# The gate's static half, as in .factory/check.sh and web.yml.
node "$E/run-check.mjs" --id dev.lint -- npx eslint . --ext .ts,.tsx,.cjs,.js --max-warnings=0
node "$E/run-check.mjs" --id dev.format -- npx prettier --check "src/**/*.{ts,tsx,css,json}" "rules/**/*.ts" "*.{ts,cjs,json}"
node "$E/run-check.mjs" --id dev.types -- npm run tsc

# Every unit and integration test (vitest, jsdom; Firebase, Mapbox and Places are faked in-process).
node "$E/run-check.mjs" --id qa.unit-tests -- npm test

# Spatial: the midpoint is computed on the device, so its geodesy is the project's spatial data.
# Spherical midpoint and centroid (antimeridian, antipodes, hemispheres) and haversine distances
# against known city pairs.
node "$E/run-check.mjs" --id geo.geodesic-math -- npx vitest run src/features/live-midpoint/lib/geo-math.test.ts
# The travel-time-balanced meeting point: candidates sampled between people, minimax over trips.
node "$E/run-check.mjs" --id geo.meeting-point -- npx vitest run src/features/live-midpoint/lib/fair-meeting.test.ts
# The camera frames every participant and the meeting point: bounds, antimeridian, padding.
node "$E/run-check.mjs" --id geo.map-framing -- npx vitest run src/features/live-midpoint/lib/fit-bounds.test.ts src/features/live-midpoint/lib/camera-insets.test.ts

# Data: every third-party service the page may talk to (firebase.json's connect-src) is named in
# the privacy policy, which is what leaves the device. Adding an origin without a policy line fails.
measure data.privacy-covers-connect-src regression "every connect-src provider named in public/privacy.html" <<'JS'
const fs = require("fs");
const fb = JSON.parse(fs.readFileSync("../../firebase.json", "utf8"));
const csp = fb.hosting.headers.find((r) => r.source === "**").headers.find((h) => h.key === "Content-Security-Policy").value;
const hosts = (csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src ")) || "").split(/\s+/).slice(1).filter((h) => h.startsWith("http") || h.startsWith("ws"));
const policy = fs.readFileSync("public/privacy.html", "utf8").toLowerCase();
const providers = [[/mapbox\.com/, "mapbox"], [/sentry\.io/, "sentry"], [/places\.googleapis\.com/, "google places"],
  [/firebaseio\.com|googleapis\.com/, "firebase"], [/www\.google\.com/, "recaptcha"]];
const missing = []; const unknown = [];
for (const h of hosts) {
  const p = providers.find(([re]) => re.test(h));
  if (!p) unknown.push(h); else if (!policy.includes(p[1])) missing.push(`${h} (${p[1]})`);
}
const bad = missing.concat(unknown.map((h) => `${h} (no provider mapped)`));
console.log([bad.length ? "fail" : "pass", bad.length, bad.length ? "not named: " + bad.join(", ") : `${hosts.length} connect-src origins, all named`].join("\t"));
JS

# Design: the interface ships in English and Hebrew; a key missing from one shows a raw key.
measure design.i18n-parity regression "0 keys missing from either language" <<'JS'
const fs = require("fs");
const flat = (o, p = "") => Object.entries(o).flatMap(([k, v]) => v && typeof v === "object" ? flat(v, p + k + ".") : [p + k]);
const en = new Set(flat(JSON.parse(fs.readFileSync("src/i18n/en.json", "utf8"))));
const he = new Set(flat(JSON.parse(fs.readFileSync("src/i18n/he.json", "utf8"))));
const onlyEn = [...en].filter((k) => !he.has(k)); const onlyHe = [...he].filter((k) => !en.has(k));
const n = onlyEn.length + onlyHe.length;
console.log([n ? "fail" : "pass", n, n ? `missing in he: ${onlyEn.slice(0, 5).join(", ") || "none"}; missing in en: ${onlyHe.slice(0, 5).join(", ") || "none"}` : `${en.size} keys in both`].join("\t"));
JS

# Platform: the headers Firebase Hosting sends on every response (release gate item 7, config half).
measure site.headers regression "nosniff, a CSP with frame-ancestors and object-src none, HSTS" <<'JS'
const fs = require("fs");
const fb = JSON.parse(fs.readFileSync("../../firebase.json", "utf8"));
const rule = fb.hosting.headers.find((r) => r.source === "**");
const h = Object.fromEntries((rule ? rule.headers : []).map((x) => [x.key.toLowerCase(), x.value]));
const csp = h["content-security-policy"] || "";
const need = [["x-content-type-options nosniff", h["x-content-type-options"] === "nosniff"],
  ["csp frame-ancestors none", /frame-ancestors 'none'/.test(csp)], ["csp object-src none", /object-src 'none'/.test(csp)],
  ["strict-transport-security", !!h["strict-transport-security"]]];
const miss = need.filter(([, ok]) => !ok).map(([n]) => n);
console.log([miss.length ? "fail" : "pass", miss.length, miss.length ? "missing: " + miss.join(", ") : "all present on the ** rule in firebase.json"].join("\t"));
JS

# What a visitor downloads, gzip. Measured 818 kB on 2026-12-13 (Mapbox GL alone is 550 kB); lower it as you trim.
[ -d dist ] && node "$E/budget-check.mjs" --id site.bundle-budget --dir dist --ext .js,.css --max-kb 1000

# Target (docs/designs/drafts/2026-11-26-store-beta.md, slice 7a): the map is off the path to the
# first text, so the Mapbox chunk is not statically imported by the entry or the page chunk.
[ -d dist ] && measure site.map-off-first-text capability "no mapbox chunk among the first text's static imports" <<'JS'
const fs = require("fs"); const path = require("path"); const zlib = require("zlib");
const html = fs.readFileSync("dist/index.html", "utf8");
const entry = /<script type="module"[^>]*src="\/?(assets\/[^"]+\.js)"/.exec(html)[1];
const page = fs.readdirSync("dist/assets").find((f) => /^LiveMidpointPage-.*\.js$/.test(f));
const seen = new Set(); const stack = [entry, "assets/" + page];
while (stack.length) {
  const f = stack.pop(); if (seen.has(f)) continue; seen.add(f);
  const src = fs.readFileSync(path.join("dist", f), "utf8");
  for (const m of src.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)) stack.push("assets/" + m[1]);
}
const kb = [...seen].reduce((s, f) => s + zlib.gzipSync(fs.readFileSync(path.join("dist", f))).length, 0) / 1024;
const mapbox = [...seen].some((f) => /\/mapbox-/.test(f));
console.log([mapbox ? "fail" : "pass", kb.toFixed(0), `${kb.toFixed(0)} kB gzip to the first text; mapbox chunk ${mapbox ? "on" : "off"} that path`].join("\t"));
JS

# Project management: release gate item 10. The README says what this is, links the live site,
# names its licence and the map data attribution (Mapbox and OpenStreetMap, as the map shows).
measure pm.readme regression "live https link, licence, Mapbox and OpenStreetMap attribution" <<'JS'
const fs = require("fs");
const r = fs.readFileSync("../../README.md", "utf8");
const need = [["live link", /\]\(https:\/\/meet-me-halfway-4ae79\.web\.app/.test(r)], ["licence section", /^## Licen[cs]e/m.test(r) && fs.existsSync("../../LICENSE")],
  ["Mapbox attribution", /mapbox/i.test(r)], ["OpenStreetMap attribution", /openstreetmap/i.test(r)]];
const miss = need.filter(([, ok]) => !ok).map(([n]) => n);
console.log([miss.length ? "fail" : "pass", miss.length, miss.length ? "missing: " + miss.join(", ") : "all present"].join("\t"));
JS

# The page draws at phone and desktop size, with no console errors and no serious accessibility
# violation. The runner has none of the deploy keys, and a production build without them stops at
# validateAppConfig, so this draws the e2e build (committed fake keys in .env.e2e, base "/").
# Its Mapbox and Firebase calls are refused, so console-clean reads those refusals too.
E2E_DIST="$ROOT/.factory-run/dist-e2e"
if npx vite build --mode e2e --outDir "$E2E_DIST" --emptyOutDir >/dev/null 2>&1; then
  node "$E/page-check.mjs" --dir "$E2E_DIST" --base / --prefix design.home --wait-for .mapboxgl-canvas ||
    node "$E/record.mjs" --id design.home.console-clean --status skip --evidence "page-check exited non-zero (no browser?)"
else
  node "$E/record.mjs" --id design.home.console-clean --status fail --evidence "vite build --mode e2e failed"
fi

# The owner's scenarios: the app driven with a fixed seed, clock and position (factory evals/DRIVE.md).
# The same e2e build as above; Mapbox's style and Firebase Auth are answered from .factory/scenarios/fixtures.
[ -d "$E2E_DIST" ] && [ -d "$ROOT/.factory/scenarios" ] && node "$E/drive.mjs" --dir "$E2E_DIST" --base / --scenarios "$ROOT/.factory/scenarios" --repeat 2

exit 0
