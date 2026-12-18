import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyManifest } from "../scripts/verify.mjs";

test("manifest declares a semver version, a name and extension permissions", () => {
  const manifest = verifyManifest();
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(typeof manifest.name, "string");
  assert.ok(manifest.name.trim());
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(manifest.permissions.includes("storage"));
  assert.ok(manifest.permissions.includes("tabs"));
});

test("AC-01 grants NotebookLM, iframe and Gemini host permissions", () => {
  const { host_permissions: hosts } = verifyManifest();
  for (const host of [
    "https://notebooklm.google.com/*",
    "https://notebook.google.com/*",
    "https://*.usercontent.goog/*",
    "https://gemini.google.com/*"
  ]) {
    assert.ok(hosts.includes(host), host);
  }
});

test("manifest validation rejects malformed schema before checking resource files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nlm-invalid-manifest-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const baseline = verifyManifest();

  function rejectsManifest(candidate, message) {
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(candidate));
    assert.throws(() => verifyManifest(directory), { message });
  }

  function rejects(change, message) {
    const candidate = structuredClone(baseline);
    change(candidate);
    rejectsManifest(candidate, message);
  }

  for (const invalid of [null, [], "manifest", 3]) {
    rejectsManifest(invalid, /^manifest must be a plain object$/);
  }
  rejects((manifest) => { delete manifest.name; }, /^name must be/);
  rejects((manifest) => { manifest.name = " "; }, /^name must be/);
  rejects((manifest) => { delete manifest.version; }, /^version must be/);
  rejects((manifest) => { manifest.version = ""; }, /^version must be/);
  rejects((manifest) => { delete manifest.background.scripts; }, /background\.scripts must be/);
  rejects((manifest) => { manifest.background.scripts = []; }, /background\.scripts must be/);
  for (const field of ["permissions", "host_permissions"]) {
    const message = new RegExp("^" + field + " must be a non-empty array of non-empty strings$");
    rejects((manifest) => { manifest[field] = manifest[field].join(","); }, message);
    for (const invalid of [null, 42, "", " \t "]) {
      rejects((manifest) => { manifest[field].push(invalid); }, message);
    }
  }
  for (const permission of ["storage", "tabs"]) {
    rejects((manifest) => {
      manifest.permissions = manifest.permissions.filter((entry) => entry !== permission);
    }, new RegExp("Missing permission: " + permission));
  }

  rejects((manifest) => { delete manifest.browser_specific_settings.gecko.id; }, /^gecko\.id must be/);
  for (const invalid of [null, 1, "", " \t "]) {
    rejects((manifest) => { manifest.browser_specific_settings.gecko.id = invalid; }, /^gecko\.id must be/);
  }
  rejects((manifest) => { delete manifest.action; }, /^action must be a plain object$/);
  for (const invalid of [null, [], "popup"]) {
    rejects((manifest) => { manifest.action = invalid; }, /^action must be a plain object$/);
  }
  rejects((manifest) => { delete manifest.action.default_popup; }, /^action\.default_popup must be/);
  for (const invalid of [null, 1, [], "", " \n "]) {
    rejects((manifest) => { manifest.action.default_popup = invalid; }, /^action\.default_popup must be/);
  }
  const invalidIconMaps = [null, [], {}, { 48: 7 }, { 48: "" }, { 48: " \t " }];
  for (const invalid of [...invalidIconMaps, "icons/icon48.png", { " ": "icons/icon48.png" }]) {
    rejects((manifest) => { manifest.icons = invalid; }, /^icons must be/);
  }
  for (const invalid of [...invalidIconMaps, 7, "", " \t "]) {
    rejects((manifest) => { manifest.action.default_icon = invalid; }, /^action\.default_icon must be/);
  }

  const gemini = baseline.content_scripts.findIndex(({ matches }) => matches.includes("https://gemini.google.com/*"));
  assert.ok(gemini >= 0);
  rejects((manifest) => {
    manifest.content_scripts[gemini].matches = "https://gemini.google.com/*";
  }, /\.matches must be/);
  rejects((manifest) => { delete manifest.content_scripts[gemini].matches; }, /\.matches must be/);
  rejects((manifest) => { manifest.content_scripts.splice(gemini, 1); }, /^Missing Gemini content script/);
  rejects((manifest) => {
    manifest.content_scripts[gemini].matches = ["https://example.com/*"];
  }, /^Missing Gemini content script/);
  rejects((manifest) => {
    manifest.content_scripts[gemini].js = ["content/nlm_interceptor.js"];
  }, /^Missing Gemini content script/);
  rejects((manifest) => {
    manifest.content_scripts[gemini].world = "MAIN";
  }, /^Gemini content script world must be ISOLATED$/);
  rejects((manifest) => {
    delete manifest.content_scripts[gemini].world;
  }, /^Gemini content script world must be ISOLATED$/);

  for (const [index, { world, matches }] of baseline.content_scripts.entries()) {
    const field = "content_scripts\\[" + index + "\\]";
    for (const invalid of [null, [], "script"]) {
      rejects((manifest) => { manifest.content_scripts[index] = invalid; },
        new RegExp("^" + field + " must be a plain object$"));
    }
    for (const key of ["matches", "js", "css"]) {
      const message = new RegExp("^" + field + "\\." + key + " must be a non-empty array of non-empty strings$");
      for (const invalid of ["string", null, [], [null], [42], [""], [" \t "]]) {
        rejects((manifest) => { manifest.content_scripts[index][key] = invalid; }, message);
      }
    }
    rejects((manifest) => { delete manifest.content_scripts[index].js; }, /\.js must be a non-empty array/);
    rejects((manifest) => { manifest.content_scripts[index].world = "INVALID"; },
      new RegExp("^" + field + "\\.world must be MAIN or ISOLATED$"));
    rejects((manifest) => { manifest.content_scripts[index].run_at = "document_ready"; },
      new RegExp("^" + field + "\\.run_at must be document_start, document_end or document_idle$"));
    if (matches.includes("https://notebooklm.google.com/*")) {
      rejects((manifest) => {
        manifest.content_scripts[index].js = ["content/gemini_injector.js"];
      }, new RegExp(world + " missing script"));
      const message = new RegExp("^" + world + " must load content/quiz_parser\\.js before");
      rejects((manifest) => {
        manifest.content_scripts[index].js.shift();
      }, message);
      rejects((manifest) => {
        manifest.content_scripts[index].js.reverse();
      }, message);
    }
  }

  for (const invalid of [42, " \t "]) {
    rejects((manifest) => { manifest.background.service_worker = invalid; }, /^Invalid manifest resource path$/);
  }
});

test("AC-01 enables origin fallback in both NotebookLM worlds without match_about_blank", () => {
  const { content_scripts: scripts } = verifyManifest();
  const entries = scripts.filter(({ matches }) => matches.includes("https://*.usercontent.goog/*"));
  assert.deepEqual(entries.map(({ world }) => world).sort(), ["ISOLATED", "MAIN"]);
  for (const entry of entries) {
    const expectedJs = entry.world === "MAIN"
      ? ["content/quiz_parser.js", "content/nlm_interceptor.js"]
      : ["content/quiz_parser.js", "content/quiz_crawler.js", "content/nlm_bridge.js"];
    assert.deepEqual(entry.js, expectedJs);
    assert.ok(entry.matches.includes("https://notebooklm.google.com/*"));
    assert.ok(entry.matches.includes("https://notebook.google.com/*"));
    assert.equal(entry.all_frames, true);
    assert.equal(entry.match_origin_as_fallback, true);
    assert.equal(Object.hasOwn(entry, "match_about_blank"), false);
  }
});
