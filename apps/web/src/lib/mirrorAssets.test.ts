import { expect, it } from "bun:test";
import { absorbAssets, heldAssets, resolveAssets } from "./mirrorAssets.ts";

it("resolves asset references from the cache and reports a missing one", () => {
  absorbAssets({ "0123456789abcdef": "data:image/webp;base64,QUJD" });
  expect(heldAssets()).toContain("0123456789abcdef");
  expect(resolveAssets([{ src: "ovis-asset:0123456789abcdef", style: 'url("ovis-asset:0123456789abcdef")' }]))
    .toEqual([{ src: "data:image/webp;base64,QUJD", style: 'url("data:image/webp;base64,QUJD")' }]);
  expect(resolveAssets([{ src: "ovis-asset:fedcba9876543210" }])).toBeNull();
  expect(resolveAssets([{ src: "https://example.com/a.png" }])).toEqual([{ src: "https://example.com/a.png" }]);
});
