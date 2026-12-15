import MarkdownIt from "markdown-it";

const markdown = new MarkdownIt("commonmark");

/** Source ranges of fenced code blocks, including fences nested in lists and block quotes. */
export function fencedLineRanges(text) {
  return markdown.parse(text, {}).filter(token => token.type === "fence").map(token => token.map);
}

function visibleInlineText(children, preserveCode) {
  return children.map(child => {
    if (child.type === "text") return child.content;
    if (child.type === "code_inline") return preserveCode ? "`" + child.content + "`" : child.content;
    return child.type === "softbreak" || child.type === "hardbreak" ? "\n" : "";
  }).join("");
}

/** Visible prose and source position for each heading or paragraph outside quoted or literal examples. */
export function markdownTextBlocks(text, { preserveCode = false, includeListContext = false } = {}) {
  const tokens = markdown.parse(text, {});
  const blocks = [];
  let quoteDepth = 0;
  const lists = [];
  for (const [index, token] of tokens.entries()) {
    if (token.type === "blockquote_open") quoteDepth++;
    if (token.type === "blockquote_close") quoteDepth--;
    if (includeListContext) {
      if (token.type === "ordered_list_open" || token.type === "bullet_list_open") {
        lists.push({ id: index, line: token.map[0], item: null });
      } else if (token.type === "ordered_list_close" || token.type === "bullet_list_close") {
        lists.pop();
      } else if (token.type === "list_item_open") {
        lists.at(-1).item = index;
      }
    }
    if (quoteDepth || token.type !== "inline") continue;
    const parent = tokens[index - 1]?.type;
    if (parent !== "paragraph_open" && parent !== "heading_open") continue;
    blocks.push({
      heading: parent === "heading_open",
      line: token.map[0],
      text: visibleInlineText(token.children, preserveCode),
      ...(includeListContext ? { endLine: token.map[1], lists: lists.map(list => ({ ...list })) } : {}),
    });
  }
  return blocks;
}
