/** More would slow the page down, and nobody goes through them. */
export const MAX_MATCHES = 1_000;

// Text that never shows as such.
const HIDDEN_TEXT = 'script, style, noscript, template, textarea, select, title';
// Stands between two texts that aren't next to each other. No query can match it.
const GAP = '\0';

/** Finds text as it shows on the page: in any case, with any spacing, and across links and bold words. */
export function findMatches(root: Element, query: string): Range[] {
  if (!query.trim()) return [];
  const { text, nodes } = readText(root);
  const wanted = query.replace(/[$()*+./?[\\\]^{|}]/g, '\\$&').replace(/\s+/g, '\\s+');
  const matches: Range[] = [];
  let index = 0;
  for (const { index: from, 0: { length } } of text.matchAll(new RegExp(wanted, 'giu'))) {
    // Matches come in order, so each search starts where the last one ended.
    while (nodes[index + 1] && nodes[index + 1]!.at <= from) index++;
    let last = index;
    while (nodes[last + 1] && nodes[last + 1]!.at < from + length) last++;
    const range = document.createRange();
    range.setStart(nodes[index]!.node, Math.min(from - nodes[index]!.at, nodes[index]!.node.length));
    range.setEnd(nodes[last]!.node, Math.min(from + length - nodes[last]!.at, nodes[last]!.node.length));
    matches.push(range);
    if (matches.length === MAX_MATCHES) break;
  }
  return matches;
}

function readText(root: Element) {
  const nodes: { node: Text; at: number }[] = [];
  const places = new Map<Element, { shows: boolean; block: Element }>();
  let text = '';
  let block: Element | undefined;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!(node instanceof Text)) {
      if (node instanceof HTMLBRElement) text += '\n';
      continue;
    }
    const parent = node.parentElement!;
    let place = places.get(parent);
    if (!place) {
      const isClosed = parent instanceof HTMLDetailsElement && !parent.open;
      const shows = !isClosed && !parent.closest(HIDDEN_TEXT) && parent.checkVisibility({ visibilityProperty: true });
      place = { shows, block: blockOf(parent) };
      places.set(parent, place);
    }
    if (!place.shows) continue;
    if (place.block !== block) text += GAP;
    block = place.block;
    nodes.push({ node, at: text.length });
    text += node.data;
  }
  return { text, nodes };
}

/** The element that keeps this text apart from what's around it, such as a paragraph or a cell. */
function blockOf(element: Element): Element {
  let block = element;
  while (block.parentElement && /^(inline|contents)/.test(getComputedStyle(block).display)) block = block.parentElement;
  return block;
}

/** Scrolls a match into view, together with every box that it's in. */
export function revealRange(range: Range): void {
  const page = document.scrollingElement;
  for (let box = range.startContainer.parentElement; box; box = box.parentElement) {
    const { scrollHeight, clientHeight, scrollWidth, clientWidth } = box;
    if (scrollHeight <= clientHeight && scrollWidth <= clientWidth) continue;
    if (box !== page && !/auto|scroll/.test(getComputedStyle(box).overflow)) continue;
    const match = range.getBoundingClientRect();
    const frame = box === page ? { top: 0, left: 0 } : box.getBoundingClientRect();
    const [top, left] = [match.top - frame.top, match.left - frame.left];
    // The bar itself covers the top.
    if (top < 80 || top + match.height > clientHeight - 20) box.scrollTop += top - clientHeight / 2;
    if (left < 0 || left + match.width > clientWidth) box.scrollLeft += left - clientWidth / 2;
  }
}