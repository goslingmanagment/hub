import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Avatar, type AvatarProps } from "../packages/ui/src/components/Avatar.tsx";

// A face on a screen: the letter is always there, the picture comes over it, and hidden names ask for no picture at all.

const KEY = "0123456789abcdef0123456789abcdef";
const drawn = (props: Partial<AvatarProps>) => renderToStaticMarkup(createElement(Avatar, { name: "alex", ...props }));

afterEach(() => vi.unstubAllGlobals());

describe("an avatar", () => {
  it("is the picture over the letter", () => {
    const html = drawn({ avatarKey: KEY, className: "fp-face", "aria-hidden": true });
    expect(html).toMatch(/^<span class="ui-avatar fp-face" aria-hidden="true">A<img /);
    expect(html).toContain(`src="/api/v1/avatars/${KEY}"`);
    for (const attribute of ['alt=""', 'loading="lazy"', 'decoding="async"']) expect(html).toContain(attribute);
  });

  it("is the letter alone when there is no picture", () => {
    for (const avatarKey of [undefined, null, ""]) expect(drawn({ avatarKey })).toBe('<span class="ui-avatar">A</span>');
    expect(drawn({ name: "  🌊 oz" })).toContain(">O<");
    expect(drawn({ name: "🌊" })).toContain(">?<");
  });

  it("asks for nothing while names are hidden", () => {
    const html = drawn({ avatarKey: KEY, masked: true });
    expect(html).toBe('<span class="ui-avatar">·</span>');
    expect(drawn({ avatarKey: KEY, masked: true, letters: "OF", mark: "OF" })).toBe('<span class="ui-avatar">OF</span>');
  });

  it("asks for nothing in ChatGoose's frame, which has no cookie", () => {
    vi.stubGlobal("window", { top: {} });
    expect(drawn({ avatarKey: KEY })).not.toContain("<img");
    const own = {};
    Object.assign(own, { top: own });
    vi.stubGlobal("window", own);
    expect(drawn({ avatarKey: KEY })).toContain("<img");
  });

  it("keeps the platform's badge whole until the picture has come", () => {
    const html = drawn({ avatarKey: KEY, letters: "F", mark: "F" });
    expect(html).toContain(">F<img");
    expect(html).not.toContain("ui-avatar__mark");
  });
});
