/**
 * The function leaves of `stripEffects` in `patches/alchemy@2.0.0-beta.87.patch`. Alchemy's
 * `diff` gives the Worker and container props to `stripEffects` before it bundles them. A
 * bundler plugin in `build.input.plugins` keeps its hooks only when `stripEffects` keeps each
 * hook function. The coverage plugin of `@fallow-cli/beacon` has an `async` hook, so an `async`
 * function must stay as well. Without it, each bundle of `diff` fails or has another hash.
 */
import { describe, expect, it } from "@effect/vitest";
import { fallowCoveragePlugin } from "@fallow-cli/beacon/coverage-plugin";
import { stripEffects } from "alchemy/Diff";

const plainHook = (code: string): string => code;

describe("stripEffects of the patched alchemy", () => {
  it("keeps plain and async plugin hooks and the filter of a plugin", () => {
    const filter = /\.ts$/;
    const props = {
      build: {
        input: {
          plugins: [
            { name: "plain", transform: { filter: { id: filter }, handler: plainHook } },
            fallowCoveragePlugin({ root: "/repo", enabled: false }),
          ],
        },
      },
    };
    const [, coverage] = props.build.input.plugins;
    // The hook of the coverage plugin is an `async` function, not a plain one.
    expect(Object.getPrototypeOf(coverage?.transform.handler)).not.toBe(Function.prototype);
    expect(stripEffects(props)).toEqual(props);
  });
});
