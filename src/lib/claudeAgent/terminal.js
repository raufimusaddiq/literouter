const SEQUENCE = /\x1b\[([0-?]*)[ -/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|[\r\n\b]|[^\x00-\x1f\x7f]+/g;
const MAX_COLUMN = 2000;
const MAX_STEP = 100;

export function renderTerminal(raw) {
  const rows = [[]];
  let row = 0;
  let col = 0;
  let saved = [0, 0];
  const goTo = (next) => {
    row = Math.max(0, next);
    while (rows.length <= row) rows.push([]);
  };
  for (const [token, params, final] of raw.matchAll(SEQUENCE)) {
    if (final) {
      const value = Number.parseInt(params, 10) || 0;
      const step = Math.min(value || 1, MAX_STEP);
      if (final === "A") goTo(row - step);
      else if (final === "B") goTo(row + step);
      else if (final === "C") col = Math.min(MAX_COLUMN, col + step);
      else if (final === "D") col = Math.max(0, col - step);
      else if (final === "G") col = Math.min(MAX_COLUMN, Math.max(0, value - 1));
      else if (final === "K" && value === 2) rows[row] = [];
      else if (final === "K" && value === 0) rows[row].length = Math.min(rows[row].length, col);
    } else if (token === "\x1b7") saved = [row, col];
    else if (token === "\x1b8") {
      goTo(saved[0]);
      col = saved[1];
    } else if (token === "\r") col = 0;
    else if (token === "\n") {
      goTo(row + 1);
      col = 0;
    } else if (token === "\b") col = Math.max(0, col - 1);
    else if (token[0] !== "\x1b") {
      for (const char of token) rows[row][col++] = char;
    }
  }
  return rows.map((cells) => Array.from(cells, (cell) => cell ?? " ").join("").trimEnd()).join("\n");
}
