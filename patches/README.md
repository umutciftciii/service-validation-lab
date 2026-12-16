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

The first part of the patch is the correction React made later, unchanged, in
`replaySuspendedUnitOfWork` of the four `react-dom-client` / `react-dom-profiling`
builds. It is in the React that Next 16.5.2 bundles, and not in Next 15.5.31.

## The same patch — FORM-HYDRATION-003

A `<textarea>` rendered with text in it (`defaultValue`) was put back to that
text when React hydrated it, whatever the visitor had changed by then. An
`<input>` never was: React already leaves its value alone while hydrating. The
second part of the patch (`initTextarea`) gives the textarea the same rule: if
its text is no longer the server's, it stays. This one is ours; React has no
such correction, and Next 16.5.2 still behaves the old way.

## Removing it

Each part has its tests in `e2e/tests/form-hydration.spec.ts`, and they must
pass without it: "a script that arrives while React hydrates" for the first,
"a prefilled text field edited before hydration" for the second. After an
upgrade to a React with the first correction the second part is still needed.
