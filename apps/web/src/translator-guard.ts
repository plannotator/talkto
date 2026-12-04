/**
 * Page translators (Chrome's Translate, Edge, Safari) replace the page's text with their own
 * elements. React still holds the old text nodes, so removing one, or inserting next to one, throws
 * NotFoundError and the whole page falls to the error screen (Sentry TALKTO-WEB-R and TALKTO-WEB-S,
 * December 4, 2026, in the Connect agents walkthrough). Skip only that impossible change: the
 * translated text stays where the translator put it, and the page keeps working. Every other call
 * is unchanged. The usual remedy for facebook/react#11538.
 */
export function tolerateTranslators(prototype: Pick<Node, "removeChild" | "insertBefore">) {
  const remove = prototype.removeChild;
  prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child.parentNode !== this) return child;
    remove.call(this, child);
    return child;
  };
  const insert = prototype.insertBefore;
  prototype.insertBefore = function <T extends Node>(this: Node, node: T, child: Node | null): T {
    if (child !== null && child.parentNode !== this) return node;
    insert.call(this, node, child);
    return node;
  };
}
