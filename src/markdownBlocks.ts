const BLANK = /^[ \t]*$/;
const LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const LIST_ITEM_WITH_FENCE =
  /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t].*(?:`{3}|~{3})/;
const FENCE = /^([ \t]*)(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_END = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
// A definition can change text anywhere in the message.
const DEFINITION = /^[ \t>*+\-\d.)]*\[(?:\\.|[^\]\\]){0,999}\]:/m;
// An HTML block can continue after a blank line.
const HTML = /^[ \t>*+\-\d.)]*</m;

// A short message is quick to parse, and each part has a cost of its own.
const MIN_BLOCK_LENGTH = 1_000;

/**
 * Cuts Markdown into parts that give the same result when each is rendered
 * alone. While a reply streams in, only the last part changes, so the earlier
 * parts do not need another parse. When it is not sure, it does not cut.
 */
export function splitMarkdownBlocks(
  content: string,
  minLength = MIN_BLOCK_LENGTH,
): string[] {
  if (content.length <= minLength) return [content];
  if (content.includes("\r") || DEFINITION.test(content) || HTML.test(content)) {
    return [content];
  }

  const blocks: string[] = [];
  let blockStart = 0;
  let afterBlank = false;
  let fence: { marker: string; indent: string } | null = null;

  for (let start = 0; start < content.length; ) {
    const newline = content.indexOf("\n", start);
    const end = newline === -1 ? content.length : newline;
    const line = content.slice(start, end);
    const lineStart = start;
    start = end + 1;

    if (fence) {
      const close = FENCE_END.exec(line);
      const indent = close?.[2].startsWith(fence.marker) ? close[1] : null;
      if (fence.indent === "") {
        // With more than three spaces, or a tab, the line is still code.
        if (indent !== null && /^ {0,3}$/.test(indent)) fence = null;
      } else if (indent === fence.indent) {
        fence = null;
      } else if (
        indent !== null ||
        (!BLANK.test(line) && !line.startsWith(fence.indent))
      ) {
        // Only the list above can tell if the fence ends here. Keep the rest
        // in one part.
        break;
      }
      afterBlank = false;
      continue;
    }
    if (BLANK.test(line)) {
      afterBlank = true;
      continue;
    }
    // Indented text and list items can belong to the list above.
    if (
      afterBlank &&
      lineStart - blockStart >= minLength &&
      !/^[ \t]/.test(line) &&
      !LIST_ITEM.test(line) &&
      content.slice(blockStart, lineStart).trim() !== ""
    ) {
      blocks.push(content.slice(blockStart, lineStart));
      blockStart = lineStart;
    }
    afterBlank = false;
    if (LIST_ITEM_WITH_FENCE.test(line)) break;
    const open = FENCE.exec(line);
    if (open) fence = { marker: open[2], indent: open[1] };
  }

  blocks.push(content.slice(blockStart));
  return blocks;
}
