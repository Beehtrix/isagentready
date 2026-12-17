import type { ReactElement, ReactNode } from "react";
import { cx } from "../lib/cx.ts";

type ProseProps = { readonly className?: string | undefined; readonly children: ReactNode };

/** The wrapper of article prose. It sets the line height and the styles of inline elements. */
export const Prose = ({ className, children }: ProseProps): ReactElement => (
  <div
    className={cx(
      "leading-[1.75] text-base-content/85",
      "[&_strong]:text-base-content [&_strong]:font-semibold",
      "[&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2 hover:[&_a]:opacity-80",
      "[&_li]:mb-1.5",
      className,
    )}
  >
    {children}
  </div>
);

const headingClasses = {
  h2: "text-editorial-heading text-2xl mt-10 mb-4 text-base-content",
  h3: "text-editorial-heading text-xl mt-8 mb-3 text-base-content",
} as const;

/** An article section heading in Archivo. */
export const ProseHeading = ({
  level: Tag,
  id,
  className,
  children,
}: ProseProps & {
  readonly level: "h2" | "h3";
  readonly id?: string | undefined;
}): ReactElement => (
  <Tag id={id} className={cx(headingClasses[Tag], className)}>
    {children}
  </Tag>
);

/** An article paragraph. */
export const ProseText = ({ className, children }: ProseProps): ReactElement => (
  <p className={cx("mb-5", className)}>{children}</p>
);

/** A list in article content. */
export const ProseList = ({
  type: Tag = "ul",
  className,
  children,
}: ProseProps & { readonly type?: "ul" | "ol" | undefined }): ReactElement => (
  <Tag className={cx("mb-5 pl-6", Tag === "ul" ? "list-disc" : "list-decimal", className)}>
    {children}
  </Tag>
);

/**
 * An inline code snippet. A URL or a path has few break opportunities, so `wrap-anywhere` breaks
 * a token that is wider than the line. The padding stays on the outer ends of the token only: the
 * line breaker does not count a padding that `box-decoration-clone` repeats on each line.
 */
export const InlineCode = ({ className, children }: ProseProps): ReactElement => (
  <code
    className={cx(
      "bg-base-content/8 px-1.5 py-0.5 rounded text-[0.875em] wrap-anywhere",
      className,
    )}
  >
    {children}
  </code>
);
