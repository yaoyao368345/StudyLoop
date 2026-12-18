import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const notebookHosts = [
  "https://notebooklm.google.com/*",
  "https://notebook.google.com/*",
  "https://*.usercontent.goog/*"
];
const geminiHost = "https://gemini.google.com/*";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function assertStringArray(value, field) {
  assert.ok(Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString),
    field + " must be a non-empty array of non-empty strings");
}

function isIconMap(value) {
  return isPlainObject(value) && Object.keys(value).length > 0 &&
    Object.values(value).every(isNonEmptyString);
}

export function verifyManifest(directory = root) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  assert.ok(isPlainObject(manifest), "manifest must be a plain object");
  assert.equal(manifest.manifest_version, 3, "manifest_version must be 3");
  for (const field of ["name", "version"]) {
    assert.ok(isNonEmptyString(manifest[field]), field + " must be a non-empty string");
  }
  const gecko = manifest.browser_specific_settings?.gecko;
  assert.ok(isNonEmptyString(gecko?.id), "gecko.id must be a non-empty string");
  const minimum = gecko?.strict_min_version;
  assert.ok(
    typeof minimum === "string" && /^\d+(?:\.\d+)*$/.test(minimum) &&
      Number(minimum.split(".")[0]) >= 128,
    "gecko.strict_min_version must be at least 128"
  );

  assertStringArray(manifest.permissions, "permissions");
  for (const permission of ["storage", "tabs"]) {
    assert.ok(manifest.permissions.includes(permission), "Missing permission: " + permission);
  }
  assertStringArray(manifest.host_permissions, "host_permissions");
  for (const host of [...notebookHosts, geminiHost]) {
    assert.ok(manifest.host_permissions.includes(host), "Missing host permission: " + host);
  }

  const background = manifest.background;
  assertStringArray(background?.scripts, "background.scripts");

  const action = manifest.action;
  assert.ok(isPlainObject(action), "action must be a plain object");
  assert.ok(isNonEmptyString(action.default_popup), "action.default_popup must be a non-empty string");
  if (manifest.icons !== undefined) {
    assert.ok(isIconMap(manifest.icons) && Object.keys(manifest.icons).every(isNonEmptyString),
      "icons must be a non-empty object with non-empty string keys and values");
  }
  if (action.default_icon !== undefined) {
    assert.ok(isNonEmptyString(action.default_icon) || isIconMap(action.default_icon),
      "action.default_icon must be a non-empty string or a non-empty object with non-empty string values");
  }

  assert.ok(Array.isArray(manifest.content_scripts), "content_scripts must be an array");
  for (const [index, entry] of manifest.content_scripts.entries()) {
    const field = "content_scripts[" + index + "]";
    assert.ok(isPlainObject(entry), field + " must be a plain object");
    assertStringArray(entry.matches, field + ".matches");
    assertStringArray(entry.js, field + ".js");
    if (entry.css !== undefined) assertStringArray(entry.css, field + ".css");
    if (entry.world !== undefined) {
      assert.ok(["MAIN", "ISOLATED"].includes(entry.world), field + ".world must be MAIN or ISOLATED");
    }
    if (entry.run_at !== undefined) {
      assert.ok(["document_start", "document_end", "document_idle"].includes(entry.run_at),
        field + ".run_at must be document_start, document_end or document_idle");
    }
  }
  const scripts = manifest.content_scripts.filter(({ matches }) =>
    notebookHosts.some((host) => matches.includes(host))
  );
  assert.equal(scripts.length, 2, "Expected two NotebookLM content script entries");
  for (const [world, requiredScript] of [
    ["MAIN", "content/nlm_interceptor.js"],
    ["ISOLATED", "content/nlm_bridge.js"]
  ]) {
    const script = scripts.find((entry) => entry.world === world);
    assert.ok(script, "Missing NotebookLM " + world + " entry");
    assert.ok(script.js.includes(requiredScript), world + " missing script: " + requiredScript);
    const parserIndex = script.js.indexOf("content/quiz_parser.js");
    assert.ok(parserIndex >= 0 && parserIndex < script.js.indexOf(requiredScript),
      world + " must load content/quiz_parser.js before " + requiredScript);
    for (const host of notebookHosts) {
      assert.ok(script.matches.includes(host), world + " missing match: " + host);
    }
    assert.equal(script.all_frames, true, world + " must enable all_frames");
    assert.equal(script.match_origin_as_fallback, true, world + " must enable match_origin_as_fallback");
    assert.ok(!Object.hasOwn(script, "match_about_blank"), world + " must omit match_about_blank");
  }
  const geminiScripts = manifest.content_scripts.filter(({ matches, js }) =>
    matches.includes(geminiHost) && js.includes("content/gemini_injector.js")
  );
  assert.ok(geminiScripts.length > 0,
    "Missing Gemini content script for " + geminiHost + ": content/gemini_injector.js");
  assert.ok(geminiScripts.every(({ world }) => world === "ISOLATED"), "Gemini content script world must be ISOLATED");

  const actionIcons = typeof action.default_icon === "string"
    ? [action.default_icon]
    : Object.values(action.default_icon ?? {});
  const sidebar = manifest.sidebar_action;
  if (sidebar !== undefined) {
    assert.ok(isPlainObject(sidebar), "sidebar_action must be a plain object");
    assert.ok(isNonEmptyString(sidebar.default_panel), "sidebar_action.default_panel must be a non-empty string");
    if (sidebar.default_icon !== undefined) {
      assert.ok(isNonEmptyString(sidebar.default_icon) || isIconMap(sidebar.default_icon),
        "sidebar_action.default_icon must be a non-empty string or a non-empty object with non-empty string values");
    }
  }
  const sidebarIcons = typeof sidebar?.default_icon === "string"
    ? [sidebar.default_icon]
    : Object.values(sidebar?.default_icon ?? {});
  const files = [
    ...Object.values(manifest.icons ?? {}),
    ...actionIcons,
    ...sidebarIcons,
    action.default_popup,
    ...[sidebar?.default_panel].filter((path) => path !== undefined),
    ...[background.service_worker].filter((path) => path !== undefined),
    ...background.scripts,
    ...manifest.content_scripts.flatMap(({ js, css = [] }) => [...js, ...css])
  ];
  const resources = new Set(files);
  const paths = Array.from(resources, (file) => {
    assert.ok(isNonEmptyString(file), "Invalid manifest resource path");
    const cleanFile = file.split(/[?#]/)[0];
    const path = relative(directory, resolve(directory, cleanFile));
    assert.ok(path && path !== ".." && !path.startsWith(".." + sep), "Resource outside extension: " + file);
    return { path, file };
  });
  for (const { path, file } of paths) {
    assert.ok(statSync(join(directory, path), { throwIfNoEntry: false })?.isFile(),
      "Missing manifest resource: " + file);
  }
  return manifest;
}

function* javascriptFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && ![".git", "node_modules"].includes(entry.name)) {
      yield* javascriptFiles(path);
    } else if (entry.isFile() && /\.m?js$/.test(entry.name)) {
      yield path;
    }
  }
}

function runNode(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status === 0;
}

function verify() {
  let failed = false;
  try {
    verifyManifest();
    console.log("Manifest check passed.");
  } catch (error) {
    console.error("Manifest check failed:", error.message);
    failed = true;
  }

  const sources = [...javascriptFiles(root)].sort();
  let syntaxFailed = false;
  let lineCountFailed = false;
  for (const file of sources) {
    const source = readFileSync(file, "utf8");
    const breaks = /\r\n|[\r\n\u2028\u2029]/g;
    const lines = [...source.matchAll(breaks)].length + Number(
      source.length > 0 && !/[\r\n\u2028\u2029]$/.test(source)
    );
    if (lines >= 1000) {
      console.error(relative(root, file) + ": " + lines + " lines (must be < 1000)");
      lineCountFailed = true;
    }
    if (!runNode(["--check", file])) syntaxFailed = true;
  }
  console.log("Syntax check " + (syntaxFailed ? "failed" : "passed") + " (" + sources.length + " files).");
  if (!lineCountFailed) console.log("Line count check passed.");

  const tests = sources.filter((file) => relative(root, file) === join("tests", basename(file)) &&
    file.endsWith(".test.mjs"));
  assert.ok(tests.length > 0, "No tests/*.test.mjs files found");
  const testsPassed = runNode(["--test", ...tests]);
  process.exitCode = Number(failed || syntaxFailed || lineCountFailed || !testsPassed);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) verify();
