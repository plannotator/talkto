import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer as createVite } from "vite";

/** A node that throws as the DOM does when asked to remove or insert next to a stranger. */
class FakeNode {
  parentNode = null;
  children = [];
  removeChild(child) {
    const at = this.children.indexOf(child);
    if (at < 0) throw new DOMException("The node to be removed is not a child.", "NotFoundError");
    this.children.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  insertBefore(node, child) {
    const at = child === null ? this.children.length : this.children.indexOf(child);
    if (at < 0) throw new DOMException("The reference node is not a child.", "NotFoundError");
    this.children.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
}

test("a page translator's moved text does not crash React's removes and inserts", async (t) => {
  const vite = await createVite({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  t.after(() => vite.close());
  const { tolerateTranslators } = await vite.ssrLoadModule("/src/translator-guard.ts");
  const paragraph = new FakeNode();
  const text = new FakeNode();
  paragraph.insertBefore(text, null);
  // A translator moves the text into its own element; React still holds the old node.
  const font = new FakeNode();
  paragraph.removeChild(text);
  font.insertBefore(text, null);
  paragraph.insertBefore(font, null);
  assert.throws(() => paragraph.removeChild(text), { name: "NotFoundError" });
  assert.throws(() => paragraph.insertBefore(new FakeNode(), text), { name: "NotFoundError" });

  tolerateTranslators(FakeNode.prototype);
  assert.equal(paragraph.removeChild(text), text, "the moved node is skipped, not thrown on");
  assert.equal(font.children[0], text, "the translator's text stays where it put it");
  const added = new FakeNode();
  assert.equal(paragraph.insertBefore(added, text), added);
  assert.equal(added.parentNode, null, "nothing is inserted next to a stranger");
  // Every other call is unchanged.
  const own = new FakeNode();
  paragraph.insertBefore(own, font);
  assert.deepEqual(paragraph.children, [own, font]);
  paragraph.removeChild(own);
  assert.deepEqual(paragraph.children, [font]);
  paragraph.insertBefore(own, null);
  assert.deepEqual(paragraph.children, [font, own]);
});
