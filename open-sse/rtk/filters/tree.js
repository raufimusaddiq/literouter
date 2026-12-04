export function tree(input) {
  const lines = input.split("\n");
  if (lines.length === 0) return input;

  const filtered = [];
  for (const line of lines) {
    if (line.includes("director") && line.includes("file")) continue;
    if (line.trim() === "" && filtered.length === 0) continue;
    filtered.push(line);
  }

  while (filtered.length > 0 && filtered[filtered.length - 1].trim() === "") {
    filtered.pop();
  }

  return filtered.join("\n");
}

tree.filterName = "tree";
