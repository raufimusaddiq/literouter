const BIG_INTEGER = /\d{16,}/;
const KEY = /"(?:[^"\\]|\\.)*"\s*:/g;

export function looksLikeJson(text) {
  if (typeof text !== "string") return false;
  let start = 0;
  let end = text.length - 1;
  while (start <= end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end])) end--;
  if (end - start < 1) return false;
  const head = text[start];
  const tail = text[end];
  return (head === "{" && tail === "}") || (head === "[" && tail === "]");
}

function isUnsafeNumber(value) {
  return !Number.isFinite(value) || Object.is(value, -0);
}

function hasUnsafeNumber(value) {
  if (typeof value === "number") return isUnsafeNumber(value);
  if (Array.isArray(value)) return value.some(hasUnsafeNumber);
  if (value && typeof value === "object") return Object.values(value).some(hasUnsafeNumber);
  return false;
}

function keyCount(text) {
  return (text.match(KEY) || []).length;
}

export function minifyJson(input) {
  if (!looksLikeJson(input)) return input;
  const text = input.trim();
  if (BIG_INTEGER.test(text)) return input;

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return input;
  }

  let out;
  try {
    if (hasUnsafeNumber(value)) return input;
    out = JSON.stringify(value);
  } catch {
    return input;
  }

  if (out.length >= input.length) return input;
  if (keyCount(out) !== keyCount(text)) return input;
  return out;
}

minifyJson.filterName = "minify-json";
