// What a dollar sign in a model's text means: the start of math, or an amount
// of money. remark-math takes everything between any two dollars on a line for
// math, so "from $5 to $10" would show as an equation. So the text is prepared
// first, and remark-math is told to read only $$…$$ as math
// (singleDollarTextMath: false), which is inline within a line.

// Math as models write it: $$…$$ and \[…\] are display math, \(…\) and $…$
// inline. A single $ opens only when not followed by a space, and closes only
// when not preceded by a space or followed by a digit, so "$5 and $10" is text.
export const MATH =
  /(?<!\\)\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\\$])\$(?=[^\s$])((?:\\\$|[^$\n])*?[^\s\\$])\$(?![\d$])/g;

// Placeholders for text set aside, in Unicode's private use area
const STASHED = /(\d+)/g;

// Fenced blocks (also one still being written), then inline code
const FENCED = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g;
const INLINE_CODE = /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?[^`]\1(?!`)/g;

/**
 * Whether what stands between two single dollars is math. Not when it reads as
 * text between two amounts, as in "$5, then got 3$" or "$20/mo ($X)": words in
 * a row, a word after a number, bold text or code, or a loose end.
 */
export function isMath(tex: string): boolean {
  if (tex.includes("**") || tex.includes("")) return false;
  if (/(?<!\\)[([,;:/~–—]$/.test(tex) || /^\d[\d.,]*-$/.test(tex)) return false;
  // Without TeX's commands and the text in them, such as \text{if x is even}
  const plain = tex.replace(/\\[a-zA-Z]+\*?(?:\s*\{[^{}]*\})*/g, " \\ ");
  return !/\p{L}{2,}[,;:.]?\s+\p{L}{2,}/u.test(plain) && !/^\s*\d.*\s\p{L}{2,}\s/u.test(plain);
}

/**
 * A reply's markdown with its math as $$…$$, the only form remark-math then
 * reads. Math that fills its own lines becomes a block, which renders as
 * display math (and scrolls sideways when it is too wide); other math stays in
 * its line. Code stays as written, and so does a dollar that is not math.
 */
export function prepareMath(markdown: string): string {
  if (!markdown.includes("$") && !markdown.includes("\\")) return markdown;
  const stash: string[] = [];
  const setAside = (s: string) => `${stash.push(s) - 1}`;

  let text = markdown.replace(FENCED, setAside).replace(INLINE_CODE, setAside);

  const toBlock = (_: string, indent: string, inner: string) =>
    setAside(`${indent}$$\n${indent}${inner.trim()}\n${indent}$$`);
  text = text.replace(/^([ \t]*)\\\[([\s\S]*?)\\\][ \t]*$/gm, toBlock);
  text = text.replace(/^([ \t]*)\$\$((?:(?!\$\$)[^\n])+)\$\$[ \t]*$/gm, toBlock);

  type Group = string | undefined;
  text = text.replace(MATH, (match: string, dollars: Group, brackets: Group, parens: Group, dollar: Group) => {
    if (dollars !== undefined) return setAside(match);
    if (brackets !== undefined) return setAside(`$$${brackets}$$`);
    const inline = parens ?? dollar ?? "";
    if (!inline.trim() || (dollar !== undefined && !isMath(dollar))) return match;
    // On one line: a line that starts with $$ and does not close it would open a block
    return setAside(`$$${inline.replace(/\s*\n\s*/g, " ")}$$`);
  });

  // Put back what was set aside (math can contain set-aside code)
  for (let i = 0; i < 2 && text.includes(""); i++) text = text.replace(STASHED, (_, n: string) => stash[Number(n)]);
  return text;
}
