// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";

const windowControlsSource = readFileSync(
  new URL("../src/components/player/transport/window-control-buttons.tsx", import.meta.url),
  "utf8",
);

test("the player window maximize button always maximizes or exits fullscreen rather than entering true fullscreen", () => {
  assert.match(
    windowControlsSource,
    /import \{ exitWindowFullscreen \} from "@\/lib\/fullscreen-state";/,
  );
  assert.match(
    windowControlsSource,
    /import \{ useWindowFullscreen \} from "@\/lib\/use-window-fullscreen";/,
  );
  assert.match(
    windowControlsSource,
    /import \{ close, minimize, toggleMaximize, useMaximized \} from "@\/lib\/window";/,
  );
  assert.match(windowControlsSource, /const localFullscreen = useWindowFullscreen\(\);/);
  assert.match(windowControlsSource, /const localMaximized = useMaximized\(\);/);
  assert.match(windowControlsSource, /const fullscreen = fullscreenProp \?\? localFullscreen;/);
  assert.match(windowControlsSource, /const maximized = maximizedProp \?\? localMaximized;/);
  assert.match(windowControlsSource, /else void exitWindowFullscreen\(\);/);
  assert.match(windowControlsSource, /else void toggleMaximize\(\);/);
  assert.doesNotMatch(windowControlsSource, /toggleWindowFullscreen/);
  assert.match(windowControlsSource, /t\("chrome\.restore"\)/);
  assert.match(windowControlsSource, /t\("chrome\.maximize"\)/);
  assert.match(windowControlsSource, /t\("Exit fullscreen"\)/);
});
