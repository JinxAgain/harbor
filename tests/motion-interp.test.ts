import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildMotionInterpProps,
  getExtraMpvOptionValue,
  isEmbeddedWindowsD3d11,
  motionInterpPreInitLine,
} from "../src/lib/player/motion-interp.ts";

const depth = (props: Array<[string, unknown]>) => props.find(([k]) => k === "swapchain-depth");

test("no swapchain-depth without options", () => {
  assert.equal(depth(buildMotionInterpProps(true)), undefined);
  assert.equal(depth(buildMotionInterpProps(false)), undefined);
});

test("embedded Windows D3D11 pins depth 1 when on and restores 2 when off", () => {
  const opts = { embedWindowsD3d11: true, userSwapchainDepth: false };
  assert.deepEqual(depth(buildMotionInterpProps(true, opts)), ["swapchain-depth", "1"]);
  assert.deepEqual(depth(buildMotionInterpProps(false, opts)), ["swapchain-depth", "2"]);
});

test("skipSwapchainDepth and restoreSwapchainDepth=false suppress redundant writes", () => {
  assert.equal(
    depth(buildMotionInterpProps(true, { embedWindowsD3d11: true, skipSwapchainDepth: true })),
    undefined,
  );
  assert.equal(
    depth(buildMotionInterpProps(false, { embedWindowsD3d11: true, restoreSwapchainDepth: false })),
    undefined,
  );
});

test("user-specified swapchain-depth is never overridden", () => {
  const opts = { embedWindowsD3d11: true, userSwapchainDepth: true };
  assert.equal(depth(buildMotionInterpProps(true, opts)), undefined);
  assert.equal(depth(buildMotionInterpProps(false, opts)), undefined);
});

test("non-embedded sessions are untouched", () => {
  assert.equal(depth(buildMotionInterpProps(true, { embedWindowsD3d11: false })), undefined);
});

test("getExtraMpvOptionValue parses lines, whitespace syntax, comments, tweaks and last-wins", () => {
  const raw =
    "# swapchain-depth=9\n--swapchain-depth=2\ngpu-api=vulkan\n// x=1\nswapchain-depth = 4\nswapchain-depth=";
  assert.equal(getExtraMpvOptionValue(raw, undefined, "swapchain-depth"), "4");
  assert.equal(getExtraMpvOptionValue(raw, undefined, "GPU-API"), "vulkan");
  assert.equal(getExtraMpvOptionValue("swapchain-depth 2", undefined, "swapchain-depth"), "2");
  assert.equal(
    getExtraMpvOptionValue("gpu-api=vulkan", { "gpu-api": "d3d11" }, "gpu-api"),
    "vulkan",
  );
  assert.equal(getExtraMpvOptionValue(raw, undefined, "scale"), undefined);
  assert.equal(getExtraMpvOptionValue("", { "gpu-api": "d3d11" }, "gpu-api"), "d3d11");
  assert.equal(getExtraMpvOptionValue(undefined, undefined, "gpu-api"), undefined);
});

test("isEmbeddedWindowsD3d11 respects gpu-api and gpu-context overrides", () => {
  const base = { isWindows: true, embed: true, hdrOpaqueWindow: false };
  assert.equal(isEmbeddedWindowsD3d11(base), true);
  assert.equal(isEmbeddedWindowsD3d11({ ...base, extraOptions: "gpu-api=vulkan" }), false);
  assert.equal(isEmbeddedWindowsD3d11({ ...base, extraOptions: "gpu-context=winvk" }), false);
  assert.equal(isEmbeddedWindowsD3d11({ ...base, extraOptions: "gpu-context=win" }), false);
  assert.equal(isEmbeddedWindowsD3d11({ ...base, extraOptions: "gpu-context=d3d11" }), true);
  assert.equal(isEmbeddedWindowsD3d11({ ...base, extraOptions: "gpu-context=auto" }), true);
  assert.equal(isEmbeddedWindowsD3d11({ ...base, hdrOpaqueWindow: true }), false);
  assert.equal(isEmbeddedWindowsD3d11({ ...base, isWindows: false }), false);
});

test("motionInterpPreInitLine emits swapchain-depth=1 only when eligible", () => {
  const base = {
    isWindows: true,
    embed: true,
    hdrOpaqueWindow: false,
    motionInterp: true,
    svpActive: false,
  };
  assert.equal(motionInterpPreInitLine(base), "swapchain-depth=1");
  assert.equal(motionInterpPreInitLine({ ...base, motionInterp: false }), undefined);
  assert.equal(motionInterpPreInitLine({ ...base, svpActive: true }), undefined);
  assert.equal(motionInterpPreInitLine({ ...base, extraOptions: "swapchain-depth=2" }), undefined);
  assert.equal(motionInterpPreInitLine({ ...base, extraOptions: "gpu-api=vulkan" }), undefined);
  assert.equal(motionInterpPreInitLine({ ...base, isWindows: false }), undefined);
});
