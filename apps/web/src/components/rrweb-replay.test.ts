import { describe, expect, it } from "bun:test";
import { imagePlugin, IMAGE_TAG, replayConfig, stampEvent, waapiPlugin, WAAPI_TAG } from "./rrweb-replay.ts";

describe("live rrweb replay configuration (issue #130)", () => {
  it("does not pause CSS animations or divert mutations to the virtual DOM", () => {
    const config = replayConfig({} as HTMLElement);
    expect(config.liveMode).toBe(true);
    expect(config.pauseAnimation).toBe(false);
    expect(config.useVirtualDom).toBe(false);
    expect(config.triggerFocus).toBe(false);
    expect(config.plugins).toEqual([waapiPlugin, imagePlugin]);
  });

  it("stamps a catch-up batch at arrival, with no per-event backlog", () => {
    const now = 1_700_000_000_000;
    const batch = Array.from({ length: 10_000 }, (_, index) => ({ type: 3, timestamp: index }));
    const stamped = batch.map(event => stampEvent(event, now));
    expect(stamped.every(event => event.timestamp === now)).toBe(true);
    expect(stamped.map(event => event.type)).toEqual(batch.map(event => event.type));
  });

  it("applies a WAAPI sample to the mirrored node and clears it when the animation ends", () => {
    const applied: Record<string, string> = {};
    const removed: string[] = [];
    const node = {
      style: {
        set transform(value: string) { applied["transform"] = value; },
        set opacity(value: string) { applied["opacity"] = value; },
        removeProperty(name: string) { removed.push(name); },
      },
    };
    const replayer = { getMirror: () => ({ getNode: (id: number) => (id === 10 ? node : null) }) } as never;
    const send = (payload: unknown, tag = WAAPI_TAG, type = 5) =>
      waapiPlugin.handler!({ type, data: { tag, payload } } as never, false, { replayer });

    send({ id: 10, transform: "matrix(1, 0, 0, 1, 120, 0)", opacity: "0.5" });
    expect(applied).toEqual({ transform: "matrix(1, 0, 0, 1, 120, 0)", opacity: "0.5" });

    send({ id: 10, transform: null, opacity: null });
    expect(removed).toEqual(["transform", "opacity"]);

    // Other custom events, other event types and unknown nodes are left alone.
    send({ id: 10, transform: "none", opacity: "1" }, "something-else");
    send({ id: 10, transform: "none", opacity: "1" }, WAAPI_TAG, 3);
    send({ id: 99, transform: "none", opacity: "1" });
    expect(applied).toEqual({ transform: "matrix(1, 0, 0, 1, 120, 0)", opacity: "0.5" });
  });

  it("applies a captured image to the mirrored node and drops the srcset that outranked it (issue #148)", () => {
    const removed: string[] = [];
    const img = {
      tagName: "IMG", src: "blob:https://muse.ai/1234", style: {} as Record<string, string>,
      removeAttribute: (name: string) => { removed.push(name); },
      setAttribute: () => {},
    };
    const div = {
      tagName: "DIV", src: "", style: {} as Record<string, string>,
      removeAttribute: () => {}, setAttribute: () => {},
    };
    const nodes = new Map([[10, img], [11, div]]);
    const replayer = { getMirror: () => ({ getNode: (id: number) => nodes.get(id) ?? null }) } as never;
    const send = (payload: unknown, tag = IMAGE_TAG, type = 5) =>
      imagePlugin.handler!({ type, data: { tag, payload } } as never, false, { replayer });

    send({ id: 10, src: "data:image/webp;base64,AAA" });
    expect(img.src).toBe("data:image/webp;base64,AAA");
    expect(removed).toEqual(["srcset"]);

    send({ id: 11, backgroundImage: 'url("data:image/webp;base64,BBB")' });
    expect(div.style["backgroundImage"]).toBe('url("data:image/webp;base64,BBB")');

    // A patch may never point the replay at a script or an unbounded payload.
    send({ id: 10, src: "javascript:alert(1)" });
    send({ id: 10, src: "data:image/webp;base64," + "A".repeat(1_000_001) });
    send({ id: 11, backgroundImage: 'url("javascript:alert(1)")' });
    send({ id: 99, src: "data:image/webp;base64,CCC" });
    expect(img.src).toBe("data:image/webp;base64,AAA");
    expect(div.style["backgroundImage"]).toBe('url("data:image/webp;base64,BBB")');
  });
});
