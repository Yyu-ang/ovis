import { expect, it } from "bun:test";
import { assetHash, coalesceEvents, extractAssets } from "./mirror-stream.ts";

const scroll = (id: number, y: number) => ({ type: 3, timestamp: y, data: { source: 3, id, x: 0, y } });
const mutation = (text: string) => ({ type: 3, timestamp: 1, data: { source: 0, texts: [{ id: 9, value: text }] } });

it("coalesces superseded scroll, WAAPI and image samples, keeps mutations and clicks", () => {
  const waapi = (transform: string) => ({ type: 5, timestamp: 1, data: { tag: "ovis-waapi", payload: { id: 4, transform, opacity: "1" } } });
  const image = (src: string) => ({ type: 5, timestamp: 1, data: { tag: "ovis-image", payload: { id: 5, src } } });
  const click = { type: 3, timestamp: 1, data: { source: 2, type: 2, id: 4 } };
  const move = { type: 3, timestamp: 1, data: { source: 1, positions: [] } };
  const events = [scroll(1, 10), mutation("a"), scroll(1, 20), scroll(2, 5), waapi("a"), waapi("b"),
    image("x"), image("y"), click, move, mutation("ab")];
  expect(coalesceEvents(events)).toEqual([mutation("a"), scroll(1, 20), scroll(2, 5), waapi("b"), image("y"), click, mutation("ab")]);
});

it("replaces repeated image data URLs with one asset reference, honoring what the client holds", () => {
  const data = "data:image/webp;base64,QUJD";
  const events = [
    { type: 2, data: { node: { tagName: "img", attributes: { src: data, style: `background:url("${data}")` } } } },
    { type: 5, data: { tag: "ovis-image", payload: { id: 3, src: data } } },
  ];
  const hash = assetHash(data);
  const first = extractAssets(events, new Set());
  expect(first.assets).toEqual({ [hash]: data });
  expect(JSON.stringify(first.events)).not.toContain("base64");
  expect(JSON.stringify(first.events).match(new RegExp(`ovis-asset:${hash}`, "g"))).toHaveLength(3);
  expect(extractAssets(events, new Set([hash])).assets).toEqual({});
  expect(JSON.stringify(events)).toContain("base64");
});
