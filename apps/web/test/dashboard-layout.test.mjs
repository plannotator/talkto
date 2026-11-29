import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

/*
  The signed-in layout on wide screens, as the owner chose it (29 Nov 2026): the organization's
  sections across the top, the server's sections as a menu down the left of the page only inside a
  server, and every page in one steady width with the same two edges. No full-height rail.
*/

const layout = await readFile(new URL("../src/layout.css", import.meta.url), "utf8");
const wide = layout.slice(layout.indexOf("@media (min-width: 960px) {"));
const block = wide.slice(0, wide.indexOf("\n}\n") + 2);

test("every page sits in one steady width on the same two edges", () => {
  assert.match(block, /--page: 1280px;/);
  assert.match(block, /--edge: max\(var\(--gutter\), calc\(\(100% - var\(--page\)\) \/ 2\)\);/);
  assert.match(block, /\.ops-titlebar \{\s*padding-inline: var\(--edge\);/);
});

test("the organization's sections run across the top, not down a rail", () => {
  assert.match(block, /\.ops-account-bar \{\s*display: flex;/);
  assert.doesNotMatch(block, /float: left/, "no floated rail");
  assert.doesNotMatch(block, /var\(--rail\)/, "no rail width");
});

test("inside a server, its sections are a menu down the left of the page", () => {
  assert.match(block, /\.ops-console:has\(> \.ops-tabs a\) \{\s*display: grid;/);
  assert.match(block, /grid-auto-flow: row;/);
  assert.match(
    block,
    /\.ops-console:has\(> \.ops-tabs a\) > \.ops-tabs \{\s*grid-column: page-start \/ span 1;/,
  );
});

test("dialogs on a server page keep their own centring", () => {
  // The grid's reset of margins skips dialogs, whose auto margins centre them.
  assert.match(
    block,
    /\.ops-console:has\(> \.ops-tabs a\) > :not\(dialog\) \{\s*grid-column: main-start/,
  );
  assert.doesNotMatch(block, /\.ops-console:has\(> \.ops-tabs a\) > \* \{/);
});
