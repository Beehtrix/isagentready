/**
 * Inline code in a blog post can hold a URL, a path or an expression without a break opportunity.
 * On a phone, such a token must wrap inside the text column of the article. A token that runs into
 * the padding of the column fits a phone of 375 px in one font and overflows it in another, so the
 * test checks the edge of the column, not of the viewport. The test reads every
 * `<InlineCode>` token of the blog posts, so a new post with a long token also runs here.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { InlineCode, Prose, ProseText } from "../src/atoms/prose.tsx";
import { buildCss, siteStylesheetEntry } from "./build-css.ts";

const blogDir = path.join(import.meta.dirname, "../../../apps/web/content/blog");

/**
 * The page of the test has no origin, so the URL of the mono font in the built stylesheet does not
 * load. The test puts the font file in its place as a data URL. Then each token has its width on
 * the site.
 */
const monoFontUrl = `url(data:font/woff2;base64,${readFileSync(
  path.join(import.meta.dirname, "../src/styles/fonts/jetbrains-mono/JetBrainsMono-Variable.woff2"),
).toString("base64")})`;

const monoFontPattern = /url\([^)]*JetBrainsMono[^)]*\)/g;

const entities: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decodes the character references in MDX text, as the MDX compiler does. */
const decodeEntities = (text: string): string =>
  text.replaceAll(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (reference: string, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    }
    if (name.startsWith("#")) {
      return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    }
    return entities[name.toLowerCase()] ?? reference;
  });

/** The text of each `<InlineCode>` element in the blog posts, without the MDX escapes. */
const blogTokens = (): ReadonlyArray<string> => {
  const files = readdirSync(blogDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((locale) =>
      readdirSync(path.join(blogDir, locale.name))
        .filter((name) => name.endsWith(".mdx"))
        .map((name) => path.join(blogDir, locale.name, name)),
    );
  const tokens = files.flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/<InlineCode>([^<]*)<\/InlineCode>/g)].map((match) =>
      decodeEntities((match[1] ?? "").replaceAll(/\\(.)/g, "$1")),
    ),
  );
  return [...new Set(tokens)];
};

/** A token without a break opportunity that is wider than a phone column. */
const longToken = `cdn.example.com/${"segment/".repeat(8)}loader-0.1.1.js`;

describe("inline code", () => {
  let css = "";
  let browser: Browser | null = null;

  beforeAll(async () => {
    const built = await buildCss(siteStylesheetEntry);
    expect(built).toMatch(monoFontPattern);
    css = built.replaceAll(monoFontPattern, monoFontUrl);
    browser = await chromium.launch();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("keeps each inline code token of the blog inside the text column of a phone", async () => {
    const tokens = [...blogTokens(), longToken];
    expect(tokens.length).toBeGreaterThan(1);
    const markup = renderToStaticMarkup(
      <Prose>
        {tokens.map((token, index) => (
          <ProseText key={index}>
            The loader checks <InlineCode>{token}</InlineCode> before it registers a tool.
          </ProseText>
        ))}
      </Prose>,
    );
    const page = await (browser ?? (await chromium.launch())).newPage({
      viewport: { width: 375, height: 812 },
    });
    await page.setContent(
      `<!doctype html><html data-theme="light"><head><style>${css}</style></head><body><article class="content-reading px-4">${markup}</article></body></html>`,
    );
    const result = await page.evaluate(async (synthetic) => {
      const faces = await document.fonts.load('14px "JetBrains Mono"', "cdn.example");
      const codes = [...document.querySelectorAll("code")];
      const width = document.documentElement.clientWidth;
      return {
        fontLoaded: faces.length > 0,
        fonts: [...new Set(codes.map((code) => getComputedStyle(code).fontFamily.split(",")[0]))],
        hidden: codes
          .filter((code) => code.getClientRects().length === 0)
          .map((code) => code.textContent),
        syntheticLines: codes.find((code) => code.textContent === synthetic)?.getClientRects()
          .length,
        overflow: document.documentElement.scrollWidth - width,
        outside: codes
          .filter((code) => {
            const column = code.closest("p")?.getBoundingClientRect().right ?? width;
            return [...code.getClientRects()].some((line) => line.right > column + 0.5);
          })
          .map((code) => code.textContent),
      };
    }, longToken);
    expect(result).toEqual({
      fontLoaded: true,
      fonts: ['"JetBrains Mono"'],
      hidden: [],
      syntheticLines: expect.any(Number),
      overflow: 0,
      outside: [],
    });
    // The synthetic token is wider than the column, so it must break over more than one line.
    expect(result.syntheticLines).toBeGreaterThan(1);
    await page.close();
  });
});
