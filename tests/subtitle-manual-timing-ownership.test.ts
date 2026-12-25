// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import ts from "typescript";

function callback(name: string, scope: Record<string, unknown>) {
  const source = readFileSync(
    new URL("../src/views/player/hooks/use-auto-sync.ts", import.meta.url),
    "utf8",
  );
  const ast = ts.createSourceFile("hook.ts", source, ts.ScriptTarget.Latest, true);
  let found: ts.Node | undefined;
  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(ast) === name &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    )
      found = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `${name} must exist`);
  const compiled = ts.transpileModule(`const callback = ${found.getText(ast)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(scope), `${compiled}; return callback;`)(
    ...Object.values(scope),
  );
}

test("manual timing cancels background work without reverting the chosen delay", () => {
  let disposed = 0;
  let published = 0;
  const manualTimingMediaRef = { current: null as string | null };
  const makeSlot = () => ({
    revertToken: 0,
    activeDispose: () => disposed++,
    committingScope: null as { mediaKey: string; trackId: string } | null,
    awaitingCommit: null as unknown,
    applied: { changed: true } as unknown,
    statusScope: {} as unknown,
    snapshot: { status: "synced", canRevert: true } as unknown,
  });
  const slotsRef = { current: { primary: makeSlot(), secondary: makeSlot() } };
  const batchRef = {
    current: { slots: new Set(["primary"]), pending: new Set(), trigger: "automatic" },
  };
  const scope = {
    manualTimingMediaRef,
    slotsRef,
    batchRef,
    EMPTY_APPLIED_STATE: { changed: false },
    EMPTY_SLOT_SNAPSHOT: { status: "idle", canRevert: false },
    srcRef: { current: "movie-A" },
    autoSyncMediaKey: (src: string) => src,
    publishSummary() {
      published += 1;
    },
  };
  callback("suspendForManualTiming", scope)();
  assert.equal(disposed, 2);
  assert.equal(slotsRef.current.primary.revertToken, 1);
  assert.equal(slotsRef.current.secondary.revertToken, 1);
  assert.equal(manualTimingMediaRef.current, "movie-A");
  assert.equal(slotsRef.current.primary.statusScope, null);
  assert.equal(slotsRef.current.secondary.statusScope, null);
  assert.equal((slotsRef.current.primary.snapshot as { canRevert: boolean }).canRevert, false);
  assert.equal(published, 1);
  const isCurrent = callback("isCurrentAutoSyncScope", {
    ...scope,
    liveSnapRef: { current: { subtitleTracks: [] } },
    activeTrackForRole: () => null,
    isSyncedTrack: () => false,
    isAutoSyncScopeCurrent: () => true,
  });
  assert.equal(
    isCurrent("primary", { mediaKey: "movie-A", trackId: "1" }),
    false,
    "late automatic work must not overwrite manual timing even on the same track",
  );
  assert.equal(
    isCurrent("secondary", { mediaKey: "movie-A", trackId: "2" }, true),
    true,
    "explicit Live Sync save re-alignment may bypass manual timing pause",
  );
  scope.srcRef.current = "movie-B";
  assert.equal(isCurrent("primary", { mediaKey: "movie-B", trackId: "1" }), true);
});
