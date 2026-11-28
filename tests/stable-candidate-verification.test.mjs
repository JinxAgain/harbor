import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function load(path, dependencies, globals = {}) {
  const source = readFileSync(new URL("../" + path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(
    (name) => {
      if (!(name in dependencies)) throw new Error("Unexpected dependency: " + name);
      return dependencies[name];
    },
    module,
    module.exports,
    ...Object.values(globals),
  );
  return module.exports;
}

async function fullscreenHarness(mode) {
  const calls = [];
  const settings = {
    fullscreenMode: mode,
    fullscreenRestorePosition: true,
    useNativeTitleBar: true,
  };
  const win = {
    isFullscreen: async () => false,
    isMaximized: async () => false,
    toggleMaximize: async () => {
      calls.push(["maximize"]);
    },
  };
  const api = load(
    "src/lib/fullscreen-state.ts",
    {
      "@/lib/settings/load": { loadStoredSettings: () => settings },
      "@tauri-apps/api/core": { invoke: async (command) => calls.push(["invoke", command]) },
      "@tauri-apps/api/window": {
        getCurrentWindow: () => win,
      },
    },
    { window: { __TAURI_INTERNALS__: {} }, document: {} },
  );
  await new Promise((resolve) => setImmediate(resolve));
  return { api, calls, settings };
}

test("legacy borderless and maximized preferences normalize to native true fullscreen", async () => {
  for (const legacyMode of ["borderless", "maximized"]) {
    const { api, calls } = await fullscreenHarness(legacyMode);
    assert.equal(api.fullscreenMode(), "fullscreen");
    await api.enterWindowFullscreen();
    assert.equal(api.getWindowFullscreen(), true);
    await api.exitAnyFullscreen();
    assert.deepEqual(
      calls.filter((c) => c[0] === "invoke"),
      [
        ["invoke", "window_fullscreen_enter"],
        ["invoke", "window_fullscreen_exit"],
      ],
    );
    assert.equal(calls.filter((c) => c[0] === "maximize").length, 0);
    assert.equal(api.getWindowFullscreen(), false);
  }
});

test("closing the player obeys the stay-fullscreen preference", async () => {
  const { api, settings } = await fullscreenHarness("fullscreen");
  await api.enterWindowFullscreen();
  settings.keepFullscreenOnExit = true;
  await api.exitWindowFullscreenOnPlayerClose();
  assert.equal(api.getWindowFullscreen(), true);
  settings.keepFullscreenOnExit = false;
  await api.exitWindowFullscreenOnPlayerClose();
  assert.equal(api.getWindowFullscreen(), false);
});

test("true fullscreen enter/exit calls the native lifecycle and skips duplicate reassert while entering", async () => {
  const { api, calls } = await fullscreenHarness("fullscreen");
  const enterPromise = api.enterWindowFullscreen();
  await api.reassertFullscreenMode();
  await enterPromise;
  await api.exitAnyFullscreen();
  assert.deepEqual(
    calls.filter((c) => c[0] === "invoke"),
    [
      ["invoke", "window_fullscreen_enter"],
      ["invoke", "window_fullscreen_exit"],
    ],
  );
  assert.equal(api.getWindowFullscreen(), false);
});
