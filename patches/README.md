# Patched dependencies

Applied by `pnpm install` (`package.json`, `pnpm.patchedDependencies`). An
upgrade past the named version makes the install fail until the patch is
removed or made again, so none of these can be lost silently.

## `next@15.5.18.patch` — FORM-HYDRATION-002

Next 15.5 bundles React 19.2.0-canary-0bdb9206. When an element is rendered a
second time during hydration because a child's script arrived just then, that
React does not step back to the element's own place in the markup. It reports a
hydration mismatch (#418) on markup that matches and redraws the whole page in
the browser; text the visitor had already typed is lost.

The patch is the correction React made later, unchanged, in
`replaySuspendedUnitOfWork` of the four `react-dom-client` / `react-dom-profiling`
builds. It is in the React that Next 16.5.2 bundles, and not in Next 15.5.31.

Remove it when Next is upgraded to a version whose bundled React has the fix.
The test is "a script that arrives while React hydrates" in
`e2e/tests/form-hydration.spec.ts`: it must pass without the patch.
