import { describe, expect, it } from "bun:test";
import { absolutizeUrl, cssUrls, isReplayableUrl, rewriteCssUrls, rewriteSrcset } from "./browser-images.ts";

const base = "https://muse.ai/c/abc";

describe("co-browsed image URLs (issue #148)", () => {
  it("absolutizes relative and protocol-relative URLs against the recorded page", () => {
    expect(absolutizeUrl("/img/a.png", base)).toBe("https://muse.ai/img/a.png");
    expect(absolutizeUrl("img/a.png", base)).toBe("https://muse.ai/c/img/a.png");
    expect(absolutizeUrl("//cdn.example.com/a.png", base)).toBe("https://cdn.example.com/a.png");
    expect(absolutizeUrl("https://cdn.example.com/a.png?sig=1", base)).toBe("https://cdn.example.com/a.png?sig=1");
  });

  it("leaves inline and tab-local URLs alone", () => {
    expect(absolutizeUrl("data:image/png;base64,AAA", base)).toBe("data:image/png;base64,AAA");
    expect(absolutizeUrl("blob:https://muse.ai/1234", base)).toBe("blob:https://muse.ai/1234");
    expect(absolutizeUrl("#icon", base)).toBe("#icon");
    expect(isReplayableUrl("data:image/webp;base64,AAA")).toBe(true);
    expect(isReplayableUrl("blob:https://muse.ai/1234")).toBe(false);
    expect(isReplayableUrl("/img/a.png")).toBe(false);
  });

  it("rewrites CSS url() forms and never touches a data URL", () => {
    const css = '.a{background:url(/a.png)}.b{background:url( "b.png" )}.c{background:url(data:image/png;base64,AAA)}';
    expect(cssUrls(css)).toEqual(["/a.png", "b.png", "data:image/png;base64,AAA"]);
    expect(rewriteCssUrls(css, url => absolutizeUrl(url, base))).toBe(
      '.a{background:url("https://muse.ai/a.png")}.b{background:url("https://muse.ai/c/b.png")}.c{background:url(data:image/png;base64,AAA)}',
    );
  });

  it("rewrites srcset candidates with their descriptors", () => {
    expect(rewriteSrcset("/a.png 1x, /b.png 2x", url => absolutizeUrl(url, base)))
      .toBe("https://muse.ai/a.png 1x, https://muse.ai/b.png 2x");
    expect(rewriteSrcset("data:image/png;base64,AAA 1x", url => url)).toBe("data:image/png;base64,AAA 1x");
  });
});
