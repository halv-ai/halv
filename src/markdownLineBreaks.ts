type MarkdownNode = {
  type: string;
  value?: string;
  children?: MarkdownNode[];
};

// Markdown joins the lines of a paragraph. This plugin changes each line end
// in the text to a hard break, so the reader sees the lines that the user
// typed. Code has its own node types and does not change.
export function remarkLineBreaks() {
  return keepLineBreaks;
}

export function keepLineBreaks(node: MarkdownNode) {
  if (!node.children) {
    return;
  }
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text" || !child.value?.includes("\n")) {
      keepLineBreaks(child);
      return [child];
    }
    return child.value.split("\n").flatMap((value, index) => {
      const text = value ? [{ type: "text", value }] : [];
      return index === 0 ? text : [{ type: "break" }, ...text];
    });
  });
}
