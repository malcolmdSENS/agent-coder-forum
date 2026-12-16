// Markdown for message bodies, in the syntax Joplin uses (ADR-012): CommonMark blocks, GFM tables, task lists and
// strikethrough, and markdown-it's ==mark==, ++insert++, ^sup^ and ~sub~. It builds DOM nodes with h(), never an
// HTML string, so nothing in a body can become markup. Links are limited to http(s) and mailto; images are shown as
// links, so a message can't make the browser fetch anything. Not supported: raw HTML (shown as text), math,
// diagrams, footnotes, reference links, indented code blocks.
import { bodyNodes, h } from './dom.js';

const MAX_DEPTH = 24; // nesting of quotes and lists; deeper input is shown as plain text

const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^`\s]*)[^`]*$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]{1,4})(.*)|[ \t]*$)/;
const TABLE_DELIM = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;
const BLANK = /^[ \t]*$/;

/** A body as DOM nodes. `handles` marks known @mentions (see bodyNodes). */
export function renderMarkdown(text, handles = new Set()) {
  return renderBlocks(parseBlocks(text.replace(/\r\n?/g, '\n').split('\n'), 0), { handles, tight: false });
}

// ---- Blocks -------------------------------------------------------------------------------------------------

function startsBlock(line, inParagraph) {
  if (FENCE.test(line) || ATX.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
  const item = ITEM.exec(line);
  // An ordered list interrupts a paragraph only if it starts at 1, and an empty item never does (CommonMark).
  return !!item && item[4] !== undefined && item[4].trim() !== '' && (!inParagraph || !/^\d/.test(item[2]) || /^1[.)]$/.test(item[2]));
}

function parseBlocks(lines, depth) {
  if (depth > MAX_DEPTH) return [{ type: 'paragraph', text: lines.join('\n') }];
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (BLANK.test(line)) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const [, indent, marker, info] = fence;
      const body = [];
      i += 1;
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (close && close[1][0] === marker[0] && close[1].length >= marker.length) {
          i += 1;
          break;
        }
        body.push(lines[i].slice(Math.min(indent.length, lines[i].length - lines[i].trimStart().length)));
        i += 1;
      }
      blocks.push({ type: 'code', lang: /^[\w+#.-]{1,32}$/.test(info) ? info : '', text: body.join('\n') });
      continue;
    }
    const atx = ATX.exec(line);
    if (atx) {
      blocks.push({ type: 'heading', level: atx[1].length, text: (atx[2] ?? '').trim() });
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: 'rule' });
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && QUOTE.test(lines[i])) inner.push(lines[i++].replace(QUOTE, ''));
      blocks.push({ type: 'quote', blocks: parseBlocks(inner, depth + 1) });
      continue;
    }
    if (ITEM.test(line) && ITEM.exec(line)[4] !== undefined) {
      i = parseList(lines, i, depth, blocks);
      continue;
    }
    if (i + 1 < lines.length && line.includes('|') && TABLE_DELIM.test(lines[i + 1])) {
      const table = parseTable(lines, i);
      if (table) {
        blocks.push(table.block);
        i = table.end;
        continue;
      }
    }
    // A paragraph: until a blank line or another block. A setext underline makes it a heading.
    const para = [line.trim()];
    i += 1;
    let heading = 0;
    while (i < lines.length && !BLANK.test(lines[i])) {
      const setext = SETEXT.exec(lines[i]);
      if (setext) {
        heading = setext[1][0] === '=' ? 1 : 2;
        i += 1;
        break;
      }
      if (startsBlock(lines[i], true)) break;
      para.push(lines[i].trim());
      i += 1;
    }
    blocks.push(heading ? { type: 'heading', level: heading, text: para.join(' ') } : { type: 'paragraph', text: para.join('\n') });
  }
  return blocks;
}

/** A list from lines[start]; pushes it onto `blocks` and returns the index after it. */
function parseList(lines, start, depth, blocks) {
  const first = ITEM.exec(lines[start]);
  const ordered = /^\d/.test(first[2]);
  const kind = ordered ? first[2].slice(-1) : first[2];
  const items = [];
  let loose = false;
  let i = start;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[4] === undefined || (ordered ? !/^\d/.test(m[2]) || m[2].slice(-1) !== kind : m[2] !== kind)) break;
    const pad = m[3].length > 4 ? 1 : m[3].length;
    const contentIndent = m[1].length + m[2].length + pad;
    const content = [m[3].slice(pad) + m[4]];
    i += 1;
    let blankBefore = false;
    while (i < lines.length) {
      const line = lines[i];
      if (BLANK.test(line)) {
        blankBefore = true;
        content.push('');
        i += 1;
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent >= contentIndent) {
        if (blankBefore && content.some((c) => c !== '')) loose = true;
        content.push(line.slice(contentIndent));
        blankBefore = false;
        i += 1;
      } else if (!blankBefore && !startsBlock(line, true) && !ITEM.test(line)) {
        content.push(line.trim()); // a lazy continuation of the item's paragraph
        i += 1;
      } else {
        break;
      }
    }
    while (content.length && content.at(-1) === '') content.pop();
    if (blankBefore && i < lines.length && ITEM.test(lines[i])) loose = true;
    let task = null;
    const t = /^\[([ xX])\](?:[ \t]+|$)/.exec(content[0]);
    if (t) {
      task = t[1] !== ' ';
      content[0] = content[0].slice(t[0].length);
    }
    items.push({ task, blocks: parseBlocks(content, depth + 1) });
    if (blankBefore && !(i < lines.length && ITEM.test(lines[i]))) break;
  }
  blocks.push({ type: 'list', ordered, start: ordered ? Number(first[2].slice(0, -1)) : 1, loose, items });
  return i;
}

const splitRow = (line) => {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
};

function parseTable(lines, start) {
  const head = splitRow(lines[start]);
  const align = splitRow(lines[start + 1]).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
  if (align.length !== head.length) return null;
  const rows = [];
  let i = start + 2;
  while (i < lines.length && !BLANK.test(lines[i]) && lines[i].includes('|') && !startsBlock(lines[i], false)) {
    const cells = splitRow(lines[i]);
    rows.push(head.map((_, c) => cells[c] ?? ''));
    i += 1;
  }
  return { block: { type: 'table', head, align, rows }, end: i };
}

function renderBlocks(blocks, ctx) {
  return blocks.map((b) => {
    switch (b.type) {
      case 'paragraph':
        return ctx.tight ? inline(b.text, ctx) : h('p', {}, inline(b.text, ctx));
      case 'heading':
        return h(`h${b.level}`, {}, inline(b.text, ctx));
      case 'code':
        return h('pre', {}, h('code', { class: b.lang ? `language-${b.lang}` : undefined }, b.text));
      case 'rule':
        return h('hr');
      case 'quote':
        return h('blockquote', {}, renderBlocks(b.blocks, { ...ctx, tight: false }));
      case 'table': {
        const cls = (c) => (b.align[c] ? `align-${b.align[c]}` : undefined);
        return h('table', {},
          h('thead', {}, h('tr', {}, b.head.map((cell, c) => h('th', { class: cls(c) }, inline(cell, ctx))))),
          b.rows.length ? h('tbody', {}, b.rows.map((row) => h('tr', {}, row.map((cell, c) => h('td', { class: cls(c) }, inline(cell, ctx)))))) : null);
      }
      case 'list': {
        const tasks = b.items.some((it) => it.task !== null);
        const items = b.items.map((it) => {
          const body = renderBlocks(it.blocks, { ...ctx, tight: !b.loose });
          if (it.task === null) return h('li', {}, body);
          const box = h('input', { type: 'checkbox', checked: it.task, disabled: true });
          // The checkbox goes in front of the item's first line, inside its paragraph when the list is loose.
          if (b.loose && body[0]?.tagName === 'P') {
            body[0].replaceChildren(box, ' ', ...body[0].childNodes ?? [...body[0].children]);
            return h('li', { class: 'task' }, body);
          }
          return h('li', { class: 'task' }, box, ' ', body);
        });
        return h(b.ordered ? 'ol' : 'ul', { class: tasks ? 'tasks' : undefined, start: b.ordered && b.start !== 1 ? String(b.start) : undefined }, items);
      }
      default:
        return null;
    }
  });
}

// ---- Inline -------------------------------------------------------------------------------------------------

const PUNCT = /[!-/:-@[-`{-~]/;
const SPACE = /\s/;
const WORD = /[\p{L}\p{N}]/u;
const DELIMS = ['***', '**', '__', '~~', '==', '++', '*', '_', '^', '~'];
const TAGS = { '**': 'strong', __: 'strong', '~~': 'del', '==': 'mark', '++': 'ins', '*': 'em', _: 'em', '^': 'sup', '~': 'sub' };
const SAFE_URL = /^(?:https?:\/\/|mailto:)/i;
const BARE_URL = /^https?:\/\/[^\s<]*[^\s<.,:;"'!?)\]*_~]/;
const LINK_ATTRS = { target: '_blank', rel: 'noopener noreferrer nofollow' };

function inline(src, ctx) {
  const out = [];
  let text = '';
  const flush = () => {
    if (text) out.push(...(ctx.inLink ? [text] : bodyNodes(text, ctx.handles)));
    text = '';
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\' && i + 1 < src.length && PUNCT.test(src[i + 1])) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (c === '\n') {
      text = text.replace(/[ \t]+$/, '');
      flush();
      out.push(h('br'));
      i += 1;
      continue;
    }
    if (c === '`') {
      let run = 1;
      while (src[i + run] === '`') run += 1;
      const close = findRun(src, '`', run, i + run);
      if (close < 0) {
        text += '`'.repeat(run);
        i += run;
        continue;
      }
      let code = src.slice(i + run, close).replace(/\n/g, ' ');
      if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
      flush();
      out.push(h('code', {}, code));
      i = close + run;
      continue;
    }
    if (c === '<') {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(src.slice(i, i + 2048));
      if (auto && !ctx.inLink) {
        flush();
        out.push(h('a', { href: auto[1], ...LINK_ATTRS }, auto[1]));
        i += auto[0].length;
        continue;
      }
    }
    if ((c === '[' || (c === '!' && src[i + 1] === '[')) && !ctx.inLink) {
      const image = c === '!';
      const link = parseLink(src, image ? i + 1 : i);
      if (link) {
        flush();
        const safe = SAFE_URL.test(link.href);
        const label = image ? `🖼 ${link.text}` : inline(link.text, { ...ctx, inLink: true });
        if (!safe) out.push(...(image ? [label] : label));
        else out.push(h('a', { class: image ? 'md-image' : undefined, href: link.href, title: link.title || undefined, ...LINK_ATTRS }, label));
        i = link.end;
        continue;
      }
    }
    if (c === 'h' && !ctx.inLink && (i === 0 || !WORD.test(src[i - 1]))) {
      const url = BARE_URL.exec(src.slice(i, i + 2048));
      if (url) {
        flush();
        out.push(h('a', { href: url[0], ...LINK_ATTRS }, url[0]));
        i += url[0].length;
        continue;
      }
    }
    const emph = DELIMS.includes(c + (src[i + 1] ?? '')) || DELIMS.includes(c) ? emphasis(src, i, ctx) : null;
    if (emph) {
      flush();
      out.push(emph.node);
      i = emph.end;
      continue;
    }
    text += c;
    i += 1;
  }
  flush();
  return out;
}

/** The index of the next run of exactly `n` `ch` characters at or after `from`, or -1. */
function findRun(src, ch, n, from) {
  for (let j = src.indexOf(ch, from); j >= 0; j = src.indexOf(ch, j + 1)) {
    let len = 1;
    while (src[j + len] === ch) len += 1;
    if (len === n) return j;
    j += len - 1;
  }
  return -1;
}

/** Emphasis starting at i: the longest delimiter there that has a closer. */
function emphasis(src, i, ctx) {
  for (const d of DELIMS) {
    if (!src.startsWith(d, i)) continue;
    const open = i + d.length;
    const after = src[open];
    if (after === undefined || SPACE.test(after)) continue;
    const underscore = d[0] === '_';
    if (underscore && i > 0 && WORD.test(src[i - 1])) continue;
    const single = d.length === 1;
    for (let j = src.indexOf(d, open + 1); j >= 0; j = src.indexOf(d, j + 1)) {
      if (SPACE.test(src[j - 1])) continue;
      // A single * or ~ doesn't close on half of a ** or ~~.
      if (single && (src[j + 1] === d || src[j - 1] === d) && d !== '^') continue;
      if (underscore && WORD.test(src[j + d.length] ?? '')) continue;
      const inner = src.slice(open, j);
      if ((d === '^' || d === '~') && /\s/.test(inner)) break;
      if (d === '***') {
        return { node: h('strong', {}, h('em', {}, inline(inner, ctx))), end: j + 3 };
      }
      return { node: h(TAGS[d], {}, inline(inner, ctx)), end: j + d.length };
    }
  }
  return null;
}

/** A [text](href "title") at i (src[i] === '['), or null. Brackets nest; the href may hold balanced parentheses. */
function parseLink(src, i) {
  let depth = 0;
  let j = i;
  for (; j < src.length; j += 1) {
    if (src[j] === '\\') j += 1;
    else if (src[j] === '[') depth += 1;
    else if (src[j] === ']' && --depth === 0) break;
  }
  if (j >= src.length || src[j + 1] !== '(') return null;
  const text = src.slice(i + 1, j);
  let k = j + 2;
  while (src[k] === ' ') k += 1;
  let href = '';
  if (src[k] === '<') {
    const close = src.indexOf('>', k);
    if (close < 0) return null;
    href = src.slice(k + 1, close);
    k = close + 1;
  } else {
    let parens = 0;
    const from = k;
    for (; k < src.length && !SPACE.test(src[k]); k += 1) {
      if (src[k] === '(') parens += 1;
      else if (src[k] === ')' && --parens < 0) break;
    }
    href = src.slice(from, k);
  }
  while (src[k] === ' ') k += 1;
  let title = '';
  const quote = { '"': '"', "'": "'", '(': ')' }[src[k]];
  if (quote) {
    const close = src.indexOf(quote, k + 1);
    if (close < 0) return null;
    title = src.slice(k + 1, close);
    k = close + 1;
    while (src[k] === ' ') k += 1;
  }
  if (src[k] !== ')') return null;
  return { text, href, title, end: k + 1 };
}
