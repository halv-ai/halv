// About the number of characters in one row of the transcript. The check uses
// the text and not the layout, so a long conversation has no extra layout.
const CHARACTERS_PER_ROW = 100;
// The fold shows about 10 rows. A message that is only a little longer stays
// open, because a fold would hide almost nothing.
const MAX_OPEN_ROWS = 16;

export function isLongMessage(content: string) {
  let rows = 0;
  for (const line of content.trim().split("\n")) {
    rows += Math.ceil(line.trim().length / CHARACTERS_PER_ROW);
    if (rows > MAX_OPEN_ROWS) {
      return true;
    }
  }
  return false;
}
