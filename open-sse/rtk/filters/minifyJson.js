const BIG_INTEGER = /\d{16,}/;

export function minifyJson(input) {
  if (typeof input !== "string") return input;
  const text = input.trim();
  if (text.length < 2) return input;
  const head = text[0];
  const tail = text[text.length - 1];
  if (!((head === "{" && tail === "}") || (head === "[" && tail === "]"))) return input;
  if (BIG_INTEGER.test(text)) return input;

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return input;
  }
  let out;
  try {
    out = JSON.stringify(value);
  } catch {
    return input;
  }
  return out.length < input.length ? out : input;
}

minifyJson.filterName = "minify-json";
