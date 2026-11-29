import assert from "node:assert/strict";
import test from "node:test";
import { createMpvRateController } from "../src/lib/player/mpv-rate.ts";

const withTimeout = <T>(promise: Promise<T>, ms = 200): Promise<T | "timeout"> =>
  Promise.race([promise, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);

test("a synchronous reset does not wedge later resets (player exit must release mpv)", async () => {
  const writes: Array<[string, unknown]> = [];
  const controller = createMpvRateController(async (name, value) => {
    writes.push([name, value]);
  });

  // Media load path: completes without awaiting any property write.
  assert.equal(await withTimeout(controller.reset({ restoreNative: false })), false);
  // Player exit path at speed 1: also needs no write, but must still resolve.
  assert.equal(
    await withTimeout(controller.reset({ restoreNative: true, resetSpeedToOne: true })),
    false,
  );
  assert.equal(controller.isBusy(), false);

  await controller.setRate(1.5);
  assert.deepEqual(writes, [["speed", 1.5]]);
});
