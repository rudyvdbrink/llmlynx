// The slash commands in a message of the user, as chips in its text (see
// MarkdownMessage.tsx). Not in code or links.

import type { Element, ElementContent, Root } from "hast";
import { findCommands } from "@/lib/skills";

const SKIPPED = new Set(["code", "pre", "a"]);

function chips(parent: Root | Element, commands: readonly string[], className: string) {
  parent.children = parent.children.flatMap((child): ElementContent[] => {
    if (child.type === "element" && !SKIPPED.has(child.tagName)) chips(child, commands, className);
    if (child.type !== "text") return [child as ElementContent];
    const parts: ElementContent[] = [];
    let from = 0;
    for (const { start, end } of findCommands(child.value, commands)) {
      if (start > from) parts.push({ type: "text", value: child.value.slice(from, start) });
      parts.push({
        type: "element",
        tagName: "span",
        properties: { className: [className] },
        children: [{ type: "text", value: child.value.slice(start, end) }],
      });
      from = end;
    }
    if (!parts.length) return [child];
    if (from < child.value.length) parts.push({ type: "text", value: child.value.slice(from) });
    return parts;
  });
}

/** Shows those of `commands` that are in the text as elements with the class `className`. */
export default function rehypeCommandChips({ commands, className }: { commands: readonly string[]; className: string }) {
  return (tree: Root) => chips(tree, commands, className);
}
