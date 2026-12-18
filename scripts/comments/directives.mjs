const DIRECTIVE_START =
  /^(eslint-disable|eslint-enable|eslint |global |globals |jshint|istanbul |c8 |@ts-|prettier-ignore|#__PURE__|@__PURE__|#__NO_SIDE_EFFECTS__)/;
const DIRECTIVE_ANYWHERE = /webpackIgnore|webpackChunkName|webpackMode|turbopack[A-Za-z]*|@vite-ignore|@(license|preserve|jsx|jsxImportSource)\b/;

export function isDirectiveText(text) {
  const head = text.replace(/^[\s/*!]+/, "");
  return DIRECTIVE_START.test(head) || DIRECTIVE_ANYWHERE.test(text);
}
