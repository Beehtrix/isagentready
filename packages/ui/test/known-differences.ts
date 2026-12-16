/**
 * The differences between the Phoenix output and the React output that the port accepts.
 * Each entry has the reason. The pull request of the port lists them.
 *
 * - `phoenix` rewrites the Phoenix output before the comparison. The rest of the group must match.
 * - Without `phoenix`, the group is not compared. The test then checks that the group still
 *   differs, so a fix removes the entry.
 */
import { stepStatusText } from "../src/atoms/scan-progress.tsx";
import { formatBlogTag } from "../src/features/blog-card.tsx";
import { countText } from "../src/hooks/count-up.ts";

/**
 * The contrast fix of the category score chip (#42): the score keeps the text color on hover, and
 * both progress tracks use the theme track token without a darker hover tint.
 */
const withChipContrast = (html: string): string =>
  html
    .replaceAll(
      /text-sm font-bold tabular-nums leading-none transition-colors duration-200 group-hover\/chip:text-\[var\(--color-cat-[a-z]+\)\]/g,
      "text-sm font-bold tabular-nums leading-none",
    )
    .replaceAll(
      "flex-1 h-1 rounded-full bg-base-content/[0.06] overflow-hidden self-center transition-colors duration-200 group-hover/chip:bg-base-content/[0.10]",
      "flex-1 h-1 rounded-full bg-[var(--progress-track)] overflow-hidden self-center",
    )
    .replaceAll(
      "h-1.5 rounded-full bg-base-content/[0.06] overflow-hidden",
      "h-1.5 rounded-full bg-[var(--progress-track)] overflow-hidden",
    );

/** The step status of a Phoenix scan progress step, from the classes of its icon. */
const phoenixStepStatus = (step: string): string => {
  if (step.includes("bg-success/15")) {
    return "done";
  }
  if (step.includes("bg-error/15")) {
    return "error";
  }
  if (step.includes("bg-primary/15")) {
    return "active";
  }
  return step.includes("size-4 text-base-content/30") ? "pending" : "skip";
};

/** Adds the status text, the hidden status icon and the current step to a Phoenix step. */
const withStepStatus = (step: string): string => {
  const status = phoenixStepStatus(step);
  return step
    .replace('role="listitem"', status === "active" ? 'role="listitem" aria-current="step"' : "$&")
    .replaceAll(
      /<span class="(ph-[^"]*size-4[^"]*)"><\/span>/g,
      '<span class="$1" aria-hidden="true"></span>',
    )
    .replace(
      /(<span class="text-sm font-medium block[^"]*">\s*)([^<]*?)(\s*<\/span>)/,
      `$1$2<span class="sr-only">, ${stepStatusText(status)}</span>$3`,
    );
};

/** The value of an attribute of an HTML start tag, or `undefined`. */
const attribute = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

type KnownDifference = {
  /** The story, or `*` for each story. */
  readonly story: string;
  readonly group: number | "all";
  readonly reason: string;
  readonly phoenix?: (html: string) => string;
};

export const knownDifferences: ReadonlyArray<KnownDifference> = [
  {
    story: "*",
    group: "all",
    reason:
      "The Phoenix chart stories give the Agent Protocols item the color name `api`. The chart color table has no `api` entry, so the browser painted the item black (#164). The stories now use `protocols`.",
    phoenix: (html) =>
      html.replaceAll(
        "&quot;color&quot;:&quot;api&quot;",
        "&quot;color&quot;:&quot;protocols&quot;",
      ),
  },
  {
    story: "*",
    group: "all",
    reason:
      "A coral, teal, cyan or gold card names its fill in `data-card-fill`. The charts in the card read it and draw in ink, because no palette color has 3:1 contrast on these fills. Phoenix has no such attribute.",
    phoenix: (html) =>
      html.replaceAll(
        /<([a-z]+)\b(?=[^>]*\sdata-theme="light")(?=[^>]*\sclass="(?:[^"]*\s)?bg-card-(coral|teal|cyan|gold)[\s"])([^>]*)>/g,
        '<$1$3 data-card-fill="$2">',
      ),
  },
  {
    story: "*",
    group: "all",
    reason:
      'Phoenix renders `src=""` on a hidden favicon image (company badge, URL input). React does not render an empty `src`. The browser makes no request in both cases, and the behaviour sets `src` on mount.',
    phoenix: (html) => html.replaceAll(/(<img[^>]*?) src(?:="")?(?=[\s>])/g, "$1"),
  },
  {
    story: "*",
    group: "all",
    reason:
      'Phoenix renders `style=""` when a conditional style is false (category score chip). React does not render an empty `style`. Both give the element no inline style.',
    phoenix: (html) => html.replaceAll(/(<[^>]*?) style(?:="")?(?=[\s>])/g, "$1"),
  },
  {
    story: "*",
    group: "all",
    reason:
      "Phoenix renders the start value (`data-from`) of a count-up stat card, because its first HTML is a LiveView render with JavaScript. React renders the final text (`countText`), so a page without JavaScript and a crawler read the real value. The animation still starts at `data-from`.",
    phoenix: (html) =>
      html.replaceAll(
        /(<[^>]*\sdata-to="(\d+)"[^>]*>)(\s*<span data-count-value(?:="")?>)[^<]*(<\/span>)/g,
        (_match, tag: string, to: string, open: string, close: string) =>
          `${tag}${open}${countText(Number(to), {
            format: attribute(tag, "data-format"),
            prefix: attribute(tag, "data-prefix"),
            suffix: attribute(tag, "data-suffix"),
          })}${close}`,
      ),
  },
  {
    story: "*",
    group: "all",
    reason:
      "The heading font is Archivo since 2026-12-07 (plan `ui-improvements-2026-12`, item 6). Scores and grades use weight 800 through `text-score`, so a class string with `text-score` has no weight utility. The heading font has no weight 900, so `font-black` became `font-extrabold`.",
    phoenix: (html) =>
      html.replaceAll(/class="([^"]*)"/g, (match, value: string) => {
        const classes = value.split(/\s+/).filter((name) => name !== "");
        const score = classes.includes("text-score");
        const next = classes.flatMap((name) => {
          if (score && (name === "font-bold" || name === "font-semibold")) {
            return [];
          }
          if (name === "font-black" && classes.includes("font-display")) {
            return ["font-extrabold"];
          }
          return [name];
        });
        // Leave an unchanged attribute as it is, so the rewrites of other entries still match.
        return next.join(" ") === classes.join(" ") ? match : `class="${next.join(" ")}"`;
      }),
  },
  {
    story: "prose/default",
    group: "all",
    reason:
      "The article headings set their weight through `text-editorial-heading` (Archivo 700) only. Phoenix adds `font-bold` to the `h2` and `font-semibold` to the `h3`. Archivo has no weight 600, so the browser drew the `h3` at 700 in both.",
    phoenix: (html) =>
      html
        .replaceAll(
          'class="text-editorial-heading text-2xl font-bold mt-10',
          'class="text-editorial-heading text-2xl mt-10',
        )
        .replaceAll(
          'class="text-editorial-heading text-xl font-semibold mt-8',
          'class="text-editorial-heading text-xl mt-8',
        ),
  },
  {
    story: "prose/default",
    group: "all",
    reason:
      "Inline code wraps anywhere: a long URL or path without a break opportunity made the page wider than a phone (`inline-code-wrap.test.tsx`).",
    phoenix: (html) =>
      html.replaceAll(
        'class="bg-base-content/8 px-1.5 py-0.5 rounded text-[0.875em]"',
        'class="bg-base-content/8 px-1.5 py-0.5 rounded text-[0.875em] wrap-anywhere"',
      ),
  },
  {
    story: "result_summary_card",
    group: "all",
    reason:
      "The large score of the result summary card uses `text-score` (Archivo 800) instead of `font-display font-bold` (700), as each score figure does since 2026-12-07.",
    phoenix: (html) =>
      html.replaceAll(
        'class="font-display mt-1 text-4xl font-bold ',
        'class="text-score mt-1 text-4xl ',
      ),
  },
  {
    story: "atoms/code_block",
    group: 0,
    reason:
      "Makeup splits a single-quoted HTML attribute value at each space and lexes HEEx expressions as Elixir. The React lexer keeps a single-quoted value as one string. The HEEx and HTML examples of the story use single quotes. The Elixir and plain examples match.",
  },
  {
    story: "*",
    group: "all",
    reason:
      "CodeBlock borders the card, wraps the copy button and pre in .code-block-body for overflow fade cues, and makes non-wrapped pre elements keyboard-scrollable with tabIndex=0.",
    phoenix: (html) =>
      html
        .replaceAll(
          "code-block group relative mb-6 overflow-hidden rounded-box bg-base-200",
          "code-block group relative mb-6 overflow-hidden rounded-box border border-base-content/10 bg-base-200",
        )
        .replaceAll(
          /(<button\b[^>]*code-block-copy[^>]*>[\s\S]*?<\/button>\s*<pre\b[^>]*class="highlight"[^>]*>[\s\S]*?<\/pre>)/g,
          (block) =>
            `<div class="code-block-body relative">${block
              .replace(
                "code-block-copy absolute right-2.5 bottom-2.5",
                "code-block-copy absolute right-2.5 bottom-2.5 z-10",
              )
              .replace(
                '<pre class="highlight"',
                '<pre tabindex="0" class="highlight focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"',
              )}</div>`,
        ),
  },
  {
    story: "features/scan_form",
    group: "all",
    reason:
      "New scans run under methodology 2027-01 with 4 headline categories. Phoenix keeps the tool description of methodology 2026-10-30 with 5 categories.",
    phoenix: (html) =>
      html.replaceAll(
        "AI agent readiness across 5 categories",
        "AI agent readiness across 4 categories",
      ),
  },
  {
    story: "features/empty_state",
    group: "all",
    reason:
      "The description wraps anywhere: a typed domain with a label of 63 characters made the page wider than a phone (`empty-state-wrap.test.tsx`).",
    phoenix: (html) =>
      html.replaceAll(
        "text-sm text-base-content/65 max-w-sm mt-2 leading-relaxed",
        "text-sm text-base-content/65 max-w-sm mt-2 leading-relaxed wrap-anywhere",
      ),
  },
  {
    story: "features/stage_strip",
    group: 1,
    reason:
      "Neutral stage counts use text-base-content/65 instead of text-base-content/55 to meet 4.5:1 contrast in light theme.",
    phoenix: (html) => html.replaceAll("text-base-content/55", "text-base-content/65"),
  },
  {
    story: "page/footer",
    group: "all",
    reason:
      "The resources group ends with a link to the public source code repository. Phoenix has no such link.",
    phoenix: (html) =>
      html.replace(
        /(Site audit\s*<\/a>\s*<\/li>)/,
        '$1<li><a href="https://github.com/isagentready/isagentready" target="_blank" rel="noopener noreferrer" class="text-sm text-current/65 hover:text-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring rounded-sm transition-colors duration-200 inline-flex items-center gap-1">Source code<span class="ph-arrow-up-right-bold size-3" aria-hidden="true"></span></a></li>',
      ),
  },
  {
    story: "page/footer",
    group: "all",
    reason:
      "New scans run under methodology 2027-01 with 4 headline categories. The Phoenix footer keeps the 5 categories of methodology 2026-10-30.",
    phoenix: (html) =>
      html.replaceAll(
        "actionable recommendations across 5 categories.",
        "actionable recommendations across 4 categories.",
      ),
  },
  {
    story: "*",
    group: "all",
    reason:
      "Every interactive component uses the single --color-focus-ring token without pulsing opacity, with rounded inset focus rings on linked card overlays and non-layout transitions on buttons and tabs.",
    phoenix: (html) =>
      html
        .replaceAll(
          "focus-visible:outline-primary/70 focus-visible:animate-focus-ring",
          "focus-visible:outline-focus-ring",
        )
        .replaceAll(
          "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-base-content/30",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
        )
        .replaceAll("focus-visible:outline-primary/70", "focus-visible:outline-focus-ring")
        .replaceAll("focus-visible:outline-primary-content", "focus-visible:outline-focus-ring")
        .replaceAll("focus-visible:outline-primary", "focus-visible:outline-focus-ring")
        .replaceAll(
          "inline-flex items-center justify-center rounded-full transition-all duration-200 cursor-pointer",
          "inline-flex items-center justify-center rounded-full transition-colors duration-200 cursor-pointer",
        )
        .replaceAll(
          'class="absolute inset-0 z-10"',
          'class="absolute inset-0 z-10 rounded-[inherit] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"',
        )
        .replaceAll(
          "overflow-x-auto scrollbar-none gap-2",
          "overflow-x-auto scrollbar-none gap-2 p-1 -m-1",
        ),
  },
  {
    story: "*",
    group: "all",
    reason:
      "Tab buttons render a focus-visible ring using the focus-ring token (outset on pill tabs, inset inside overflow-x-auto containers), raise inactive tab and badge contrast to pass WCAG AA, and avoid transitioning outline width.",
    phoenix: (html) =>
      html
        .replaceAll(
          /(class="inline-flex items-center gap-2 shrink-0 cursor-pointer whitespace-nowrap) (transition-all duration-200[^"]*")/g,
          (_match, before: string, after: string) => {
            const offset =
              after.includes("bg-primary text-primary-content") ||
              after.includes("text-base-content/60 rounded-full hover:text-base-content")
                ? "focus-visible:outline-offset-2"
                : "focus-visible:-outline-offset-2";
            return `${before} focus-visible:outline-2 focus-visible:outline-focus-ring ${offset} ${after
              .replace("transition-all duration-200", "transition-colors duration-200")
              .replace(
                "text-base-content/60 rounded-full hover:text-base-content",
                "text-base-content/65 rounded-full hover:text-base-content",
              )
              .replace(
                "text-base-content/50 border-b-2 border-transparent",
                "text-base-content/65 border-b-2 border-transparent",
              )}`;
          },
        )
        .replaceAll(
          "bg-base-content/10 text-base-content/50",
          "bg-base-content/10 text-base-content/75",
        ),
  },
  {
    story: "actions/text_link",
    group: "all",
    reason:
      "Muted TextLink uses text-base-content/65 instead of /60 for 4.5:1 contrast on light surfaces.",
    phoenix: (html) =>
      html.replaceAll(
        "text-base-content/60 hover:text-base-content hover:underline",
        "text-base-content/65 hover:text-base-content hover:underline",
      ),
  },
  {
    story: "callout/note",
    group: "all",
    reason:
      "Callout renders a non-landmark div[role=note] and uses strong tone tokens for 4.5:1 label contrast.",
    phoenix: (html) =>
      html
        .replace("<aside ", '<div role="note" ')
        .replace("</aside>", "</div>")
        .replaceAll("text-info", "text-info-strong"),
  },
  {
    story: "callout/warning",
    group: "all",
    reason:
      "Callout renders a non-landmark div[role=note] and uses strong tone tokens for 4.5:1 label contrast.",
    phoenix: (html) =>
      html
        .replace("<aside ", '<div role="note" ')
        .replace("</aside>", "</div>")
        .replaceAll("text-warning", "text-warning-strong"),
  },
  {
    story: "page/app_nav",
    group: "all",
    reason:
      "Sub-nav controls declare aria-controls and aria-expanded, hide the closed settings panel with hidden/inert/aria-hidden, keep the scan input focus outline inset, add a focus ring on the scan submit button, and raise cross-link contrast.",
    phoenix: (html) =>
      html
        .replaceAll(
          /(<button\b[^>]*\baria-label="Settings"[^>]*?)>/g,
          '$1 id="nav-settings-desktop" data-nav-settings-trigger aria-controls="sub-nav" aria-expanded="false">',
        )
        .replaceAll(
          /(<button\b[^>]*\bdata-nav-scan-trigger[^>]*?)>/g,
          '$1 aria-controls="sub-nav" aria-expanded="false">',
        )
        .replaceAll(
          /(<input\b[^>]*\bid="nav-scan-url"[^>]*?)focus-visible:outline-offset-2/g,
          "$1focus-visible:-outline-offset-2",
        )
        .replaceAll(
          'class="flex items-center gap-2.5 shrink-0 group"',
          'class="flex items-center gap-2.5 shrink-0 group rounded-lg"',
        )
        .replaceAll(
          "focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1",
          "focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-2",
        )
        .replaceAll(
          "hover:bg-base-content/5 focus-visible:outline-2 focus-visible:outline-focus-ring",
          "hover:bg-base-content/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
        )
        .replaceAll(
          "focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-4",
          "focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-2",
        )
        .replaceAll(
          /(<button\b[^>]*\baria-label="Scan"[^>]*?)hover:brightness-110/g,
          "$1focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring hover:brightness-110",
        )
        .replaceAll(
          '<div class="sub-nav-settings hidden">',
          '<div aria-hidden="true" class="sub-nav-settings hidden" hidden inert>',
        )
        .replaceAll(
          "mobile-menu-link group relative flex items-center gap-3 px-3 py-3 rounded-2xl text-display text-xl sm:text-2xl",
          "mobile-menu-link group relative flex items-center gap-3 px-3 py-2 min-h-11 rounded-2xl text-display text-lg sm:text-2xl",
        )
        .replaceAll(
          "flex items-center justify-center size-10 sm:size-11 rounded-full shrink-0",
          "flex items-center justify-center size-9 sm:size-11 rounded-full shrink-0",
        )
        .replaceAll(
          "flex-1 overflow-y-auto px-6 py-4 sm:px-10",
          "min-h-0 flex-1 overflow-y-auto px-6 py-2 sm:px-10",
        )
        .replaceAll("mobile-nav-group py-3 first:pt-0", "mobile-nav-group py-2 first:pt-0")
        .replaceAll("px-3 pb-2", "px-3 pb-1.5")
        .replaceAll(
          "shrink-0 px-8 pb-10 pt-6 flex items-center justify-center gap-4 mobile-menu-item",
          "shrink-0 border-t border-base-content/10 bg-base-100/95 px-6 py-4 pb-[max(1rem,env(safe-area-inset-bottom,0px))] flex items-center justify-center gap-4 mobile-menu-item",
        )
        .replaceAll("Scan Now", "Scan now"),
  },
  {
    story: "page/footer",
    group: "all",
    reason:
      "Footer column headings use h2 for a valid heading outline, footer adds mt-auto so short pages push the footer to the bottom of the viewport, and footer links include keyboard focus-visible rings with full hover contrast.",
    phoenix: (html) =>
      html
        .replaceAll(/<h4\b([^>]*mb-4[^>]*)>([\s\S]*?)<\/h4>/g, "<h2$1>$2</h2>")
        .replaceAll(
          'class="bg-ink text-ink-content dark:bg-base-200 dark:text-base-content "',
          'class="mt-auto bg-ink text-ink-content dark:bg-base-200 dark:text-base-content"',
        )
        .replaceAll(
          'class="hover:opacity-60 transition-opacity underline underline-offset-2"',
          'class="hover:text-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring rounded-sm transition-colors underline underline-offset-2"',
        )
        .replaceAll(
          'class="text-sm text-current/65 hover:text-current transition-colors duration-200"',
          'class="text-sm text-current/65 hover:text-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring rounded-sm transition-colors duration-200"',
        ),
  },
  {
    story: "atoms/pagination",
    group: "all",
    reason:
      "React pagination renders disabled arrows as disabled buttons with visible muted contrast, hides arrow icons from assistive technology, raises inactive text contrast to /65, adds focus-visible outlines on links and localizes page link aria-labels with the total page count.",
    phoenix: (html) =>
      html
        .replaceAll(/<nav\b[^>]*>[\s\S]*?<\/nav>/g, (nav) => {
          const numbers = [...nav.matchAll(/>\s*(\d+)\s*<\/(?:a|button|span)>/g)].map((match) =>
            Number(match[1]),
          );
          const total = numbers.length > 0 ? Math.max(...numbers) : 1;
          return nav.replaceAll(/aria-label="Page (\d+)"/g, `aria-label="Page $1 of ${total}"`);
        })
        .replaceAll(
          /<span\b[^>]*class="inline-flex items-center justify-center size-8 rounded-full text-base-content\/15 cursor-default"[^>]*aria-disabled="true"[^>]*aria-label="([^"]+)"[^>]*>([\s\S]*?)<\/span>/g,
          '<button type="button" disabled class="inline-flex items-center justify-center size-8 rounded-full text-base-content/40 cursor-not-allowed" aria-label="$1">$2</button>',
        )
        .replaceAll(
          /(<span\b[^>]*class="ph-caret-(?:left|right)-bold size-3\.5"[^>]*)>/g,
          '$1 aria-hidden="true">',
        )
        .replaceAll(
          "text-base-content/60 hover:text-base-content hover:bg-base-content/8 active:scale-95 transition-all duration-150",
          "text-base-content/65 hover:text-base-content hover:bg-base-content/8 active:scale-95 transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
        )
        .replaceAll(
          "text-base-content/50 hover:text-base-content hover:bg-base-content/8 active:scale-90 transition-all duration-150",
          "text-base-content/65 hover:text-base-content hover:bg-base-content/8 active:scale-90 transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
        )
        .replaceAll("text-base-content/30 select-none", "text-base-content/65 select-none"),
  },
  {
    story: "pill_nav/default",
    group: "all",
    reason:
      "React PillNav raises inactive pill contrast from /50 to /65 to meet the design system floor.",
    phoenix: (html) =>
      html.replaceAll(
        "text-base-content/50 hover:bg-base-content/[0.08] hover:text-base-content/70",
        "text-base-content/65 hover:bg-base-content/[0.08] hover:text-base-content/85",
      ),
  },
  {
    story: "category_score_chip",
    group: "all",
    reason:
      "React CategoryScoreChip hides the hover-only popout from assistive technology, raises skipped checkpoint text contrast to /65, and keeps the score and bar contrast on hover (#42).",
    phoenix: (html) =>
      withChipContrast(html)
        .replaceAll("data-popout-content", 'data-popout-content="" aria-hidden="true"')
        .replaceAll('data-popout-content=""=""', 'data-popout-content=""')
        .replaceAll(
          "bg-base-content/10 text-base-content/40",
          "bg-base-content/10 text-base-content/65",
        )
        .replaceAll(
          "text-xs tabular-nums font-semibold shrink-0 text-base-content/40",
          "text-xs tabular-nums font-semibold shrink-0 text-base-content/65",
        ),
  },
  {
    story: "ranking_row",
    group: "all",
    reason:
      "React RankingRow adds podium rank tones for ranks 1 to 3, card hover ring feedback, focus-visible outlines on links, wider compact category spacing, mt-auto bar alignment, /65 contrast and aria-hidden on hover popouts. The category chips keep the score and bar contrast on hover (#42).",
    phoenix: (html) =>
      withChipContrast(html)
        .replace(
          'class="block"',
          'class="group block rounded-[1.25rem] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"',
        )
        .replaceAll(
          "group !overflow-visible",
          "!overflow-visible transition-[box-shadow] duration-200 group-hover:ring-1 group-hover:ring-base-content/20",
        )
        .replaceAll(
          /<span\b[^>]*class="([^"]*?size-(?:7|9)[^"]*?)"[^>]*>\s*(\d+)\s*<\/span>/g,
          (full, classes: string, rank: string) => {
            if (!classes.includes("tabular-nums")) return full;
            const tone =
              rank === "1"
                ? "bg-warning/20 text-warning-strong ring-1 ring-warning/35"
                : rank === "2"
                  ? "bg-info/15 text-info-strong ring-1 ring-info/30"
                  : rank === "3"
                    ? "bg-primary/15 text-primary ring-1 ring-primary/30"
                    : "bg-base-content/[0.05] text-base-content/65";
            const cleaned = classes
              .replace(/\bbg-base-content\/\[0\.05\]\s*/g, "")
              .replace(/\btext-base-content\/50\b/g, "")
              .replace(/\s+/g, " ")
              .trim();
            return `<span class="${cleaned} ${tone}">${rank}</span>`;
          },
        )
        .replaceAll("mt-3 grid grid-cols-5 gap-1", "mt-3 grid grid-cols-5 gap-2 sm:gap-3")
        .replaceAll(
          "mt-3 grid grid-flow-col auto-cols-fr gap-1",
          "mt-3 grid grid-flow-col auto-cols-fr gap-2 sm:gap-3",
        )
        .replaceAll(
          "w-full rounded-full bg-base-content/[0.06] overflow-hidden",
          "mt-auto w-full rounded-full bg-base-content/[0.06] overflow-hidden",
        )
        .replaceAll("data-popout-content", 'data-popout-content="" aria-hidden="true"')
        .replaceAll('data-popout-content=""=""', 'data-popout-content=""'),
  },
  {
    story: "blog_card",
    group: "all",
    reason:
      "BlogCard tag badges render readable localized labels without uppercase styling instead of raw slugs.",
    phoenix: (html) =>
      html.replaceAll(
        /<span\b[^>]*class="inline-flex items-center rounded-full font-semibold uppercase tracking-wide text-xs gap-1\.5 px-3 py-1 bg-transparent text-base-content ring-1 ring-base-content\/20"[^>]*>\s*([^<]+?)\s*<\/span>/g,
        (_match, rawTag: string) =>
          `<span class="inline-flex items-center rounded-full font-semibold uppercase tracking-wide text-xs gap-1.5 px-3 py-1 bg-transparent text-base-content ring-1 ring-base-content/20 normal-case tracking-normal">${formatBlogTag(rawTag.trim(), "en")}</span>`,
      ),
  },
  {
    story: "*",
    group: "all",
    reason:
      "CommandBlock scrolls single-line commands horizontally with keyboard focus instead of breaking flags mid-word, and CtaCard sets min-w-0 on the action column to contain horizontal scrolling. The command panels of the platform cards also scroll with keyboard focus instead of clipping the end of a long command.",
    phoenix: (html) =>
      html
        .replaceAll(
          /(<(?:code|span)\b[^>]*?)class="font-mono (text-(?:xs|sm)) flex-1 min-w-0 truncate( text-base-content\/\d+)?( hidden)?\s*"/g,
          (_match, start: string, size: string, color = "", hidden = "") =>
            `${start}tabindex="0" class="font-mono ${size}${color} flex-1 min-w-0 overflow-x-auto whitespace-nowrap py-0.5 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring${hidden}"`,
        )
        .replaceAll(
          /(<code\b[^>]*?)class="font-mono text-sm flex-1 min-w-0 wrap-break-word"/g,
          '$1tabindex="0" class="font-mono text-xs sm:text-[0.8125rem] flex-1 min-w-0 overflow-x-auto whitespace-nowrap py-0.5 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"',
        )
        .replaceAll(
          'class="md:col-span-2 flex flex-col justify-center"',
          'class="md:col-span-2 min-w-0 flex flex-col justify-center"',
        ),
  },
  {
    story: "skill_install_card",
    group: "all",
    reason:
      "SkillInstallCard uses sentence case for badge and button labels and links to the isagentready organisation repository.",
    phoenix: (html) =>
      html
        .replaceAll("Fix with AI Skills", "Fix with AI skills")
        .replaceAll("AI Skills", "AI skills")
        .replaceAll(
          "https://github.com/bartwaardenburg/isagentready-skills",
          "https://github.com/isagentready/isagentready-skills",
        ),
  },
  ...["features/checkpoint_row", "features/category_section"].map((story): KnownDifference => ({
    story,
    group: "all",
    reason:
      "A checkpoint row puts its badge below the label on a phone, so a long label and its category do not wrap into each other. From the `sm` width the row keeps the Phoenix layout. An open row also allows a long label to break.",
    phoenix: (html) =>
      html
        .replaceAll(
          'class="flex flex-wrap items-center gap-2 text-sm font-medium"',
          'class="flex flex-col items-start gap-1 text-sm font-medium sm:flex-row sm:flex-wrap sm:items-center sm:gap-2"',
        )
        .replaceAll(
          'class="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm font-medium"',
          'class="flex min-w-0 flex-1 flex-col items-start gap-1 text-sm font-medium break-words sm:flex-row sm:flex-wrap sm:items-center sm:gap-2"',
        ),
  })),
  {
    story: "dev_tools_card",
    group: "all",
    reason:
      "DevToolsCard uses sentence case for badge, heading and link labels and links to the isagentready organisation repository. The MCP server link goes to npmx.dev, as the maintainer asked on 2026-12-08.",
    phoenix: (html) =>
      html
        .replaceAll("DEVELOPER TOOLS", "Developer tools")
        .replaceAll("Developer Tools", "Developer tools")
        .replaceAll("MCP Server", "MCP server")
        .replaceAll("AI Skills", "AI skills")
        .replaceAll(
          "https://github.com/bartwaardenburg/isagentready-skills",
          "https://github.com/isagentready/isagentready-skills",
        )
        .replaceAll("https://www.npmjs.com/package/", "https://npmx.dev/package/"),
  },
  ...["cta_card", "skill_install_card", "dev_tools_card"].map((story): KnownDifference => ({
    story,
    group: "all",
    reason:
      "CtaCard has a second, inline layout for a page where another action must stay the strongest element. The section names its layout in `data-layout`. The split layout keeps the Phoenix markup.",
    phoenix: (html) =>
      html.replaceAll(/(<section\b[^>]*\bclass="relative\s*")/g, '$1 data-layout="split"'),
  })),
  {
    story: "file_upload",
    group: "all",
    reason:
      "The helper text of a field uses `text-base-content/80`. Phoenix used `/50`, which axe measured at 3.36:1 on the light page background.",
    phoenix: (html) =>
      html.replaceAll(
        'class="text-sm text-base-content/50"',
        'class="text-sm text-base-content/80"',
      ),
  },
  {
    story: "atoms/scan_progress",
    group: "all",
    reason:
      "A done or failed step shows its status icon (check or cross) instead of its category icon, so a completed step differs from a running step by shape and not only by color.",
    phoenix: (html) =>
      html
        .replaceAll(/ph-[a-z-]+(-bold size-4 text-success)/g, "ph-check$1")
        .replaceAll(/ph-[a-z-]+(-bold size-4 text-error)/g, "ph-x$1"),
  },
  {
    story: "atoms/scan_progress",
    group: "all",
    reason:
      'Each step has a status text for assistive technology (issue 302). Phoenix showed the status only with an icon. The status icon is hidden from assistive technology, and the running step has `aria-current="step"`.',
    phoenix: (html) =>
      html.replaceAll(
        /<div class="[^"]*" role="listitem"[\s\S]*?(?=<div class="[^"]*" role="listitem"|<\/div>\s*<\/div>\s*$)/g,
        withStepStatus,
      ),
  },
];
