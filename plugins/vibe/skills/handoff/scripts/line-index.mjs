// Line numbers for offsets in one text. The newline offsets are found once, then each lookup is a binary
// search, so a file with many matches costs one pass instead of one split of its whole prefix per match.

/**
 * A function from a 0-based offset in `text` to its 1-based line number, the same value as
 * `text.slice(0, offset).split("\n").length` for any offset from 0 up.
 */
export function lineIndex(text) {
  const newlines = [];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) newlines.push(index);
  return (offset) => firstAtLeast(newlines, offset) + 1;
}

/** Whether an inclusive range meets any of the supplied changed lines. */
export function changedLineRange(lines) {
  const sorted = [...lines].sort((a, b) => a - b);
  return (first, last) => {
    const index = firstAtLeast(sorted, first);
    return index < sorted.length && sorted[index] <= last;
  };
}

function firstAtLeast(values, target) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}
