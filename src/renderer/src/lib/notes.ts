import { checkRelPath, relativeHref, resolveHref } from "../../../shared/paths";
import { decodeEntities, scanXml, type XmlToken } from "../../../shared/xml-scan";

// 주석 달기(TASK-03, 2026-12-11 사용자 결정). 본문의 단어와 주석 페이지의 항목이 서로를 가리키는 양방향 링크로 주석을 만든다.
//   본문:   <a href="../Text/caption.xhtml#b01" id="a01">야료</a>
//   주석:   <p><a href="../Text/part1C.xhtml#a01" id="b01">야료</a>: 설명</p>
// 주석 페이지의 모양(번호 방식, 구분 기호, epub:type)은 이미 있는 항목을 따른다. 파일은 다시 직렬화하지 않고 글자 위치로 끼워 넣는다.

export type Page = { id: string; text: string };
export type NoteStyle = { refPrefix: string; notePrefix: string; width: number; separator: string; refType: boolean; noteType: boolean };
export const DEFAULT_NOTE_STYLE: NoteStyle = { refPrefix: "a", notePrefix: "b", width: 2, separator: ": ", refType: false, noteType: false };
/** 주석 페이지가 없을 때 새로 만드는 파일 이름. */
export const NOTES_FILE_NAME = "caption.xhtml";

type Start = Extract<XmlToken, { type: "start" }>;
/** 본문 안의 <a>. start·end는 여는 태그부터 닫는 태그까지, text는 그 안의 글. */
export type Anchor = { href: string; id: string; epubType: string; start: number; openEnd: number; end: number; text: string };

const attr = (source: string, token: Start, name: string) => {
  const found = token.attrs.find((item) => item.name === name);
  return found ? decodeEntities(source.slice(found.valueStart, found.valueEnd)) : "";
};

function checkedBodyTokens(text: string): XmlToken[] | null {
  const scanned = scanXml(text);
  if ("error" in scanned) return null;
  const open = scanned.tokens.findIndex((token) => token.type === "start" && token.name === "body");
  let close = scanned.tokens.length - 1;
  while (close >= 0 && !(scanned.tokens[close].type === "end" && (scanned.tokens[close] as { name: string }).name === "body")) close--;
  if (open < 0 || close < open) return null;
  const tokens = scanned.tokens.slice(open + 1, close);
  const stack: string[] = [];
  for (const token of tokens) {
    if (token.type === "start" && !token.selfClosing) stack.push(token.name);
    if (token.type === "end" && stack.pop() !== token.name) return null;
  }
  return stack.length ? null : tokens;
}

const bodyTokens = (text: string) => checkedBodyTokens(text) ?? [];

/** 본문의 링크(<a>)와 그 안의 글. */
export function anchorsOf(text: string): Anchor[] {
  const tokens = bodyTokens(text);
  const out: Anchor[] = [];
  tokens.forEach((token, index) => {
    if (token.type !== "start" || token.name !== "a" || token.selfClosing) return;
    let depth = 0;
    let words = "";
    let end = token.end;
    for (const next of tokens.slice(index + 1)) {
      if (next.type === "start" && next.name === "a" && !next.selfClosing) depth++;
      if (next.type === "end" && next.name === "a" && depth-- === 0) {
        end = next.end;
        break;
      }
      if (next.type === "text" || next.type === "cdata") words += text.slice(next.start, next.end);
    }
    out.push({ href: attr(text, token, "href"), id: attr(text, token, "id"), epubType: attr(text, token, "epub:type"), start: token.start, openEnd: token.end, end, text: decodeEntities(words) });
  });
  return out;
}

/** href가 가리키는 파일과 조각(#뒤). 같은 파일 안의 조각이면 파일은 from. */
export function hrefTarget(from: string, href: string): { path: string; fragment: string } | null {
  let fragment = href.includes("#") ? href.slice(href.indexOf("#") + 1) : "";
  try {
    fragment = decodeURIComponent(fragment);
  } catch {
    return null;
  }
  if (href.startsWith("#")) return { path: from, fragment };
  const target = resolveHref(from, href);
  return target.kind === "path" ? { path: target.path, fragment } : null;
}

/** 파일 안의 id. */
export function idsOf(text: string): Set<string> {
  return tokenIds(text, bodyTokens(text));
}

function tokenIds(text: string, tokens: XmlToken[]): Set<string> {
  const ids = new Set<string>();
  for (const token of tokens) if (token.type === "start") {
    for (const name of ["id", "xml:id"]) {
      const id = attr(text, token, name);
      if (id) ids.add(id);
    }
  }
  return ids;
}

/**
 * 주석 페이지를 찾는다. 다른 본문 페이지의 "#위치" 링크가 가장 많이 가리키고, 자신도 본문 페이지의 "#위치"를 되가리키는 페이지.
 * 그런 페이지가 없으면 null.
 */
export function findNotesPage(pages: Page[]): string | null {
  const ids = new Set(pages.map((page) => page.id));
  const incoming = new Map<string, number>();
  const backlinks = new Set<string>();
  for (const page of pages) for (const anchor of anchorsOf(page.text)) {
    const target = hrefTarget(page.id, anchor.href);
    if (!target?.fragment || target.path === page.id || !ids.has(target.path)) continue;
    incoming.set(target.path, (incoming.get(target.path) ?? 0) + 1);
    backlinks.add(page.id);
  }
  let best: string | null = null;
  for (const [path, count] of incoming) if (backlinks.has(path) && count > (best ? incoming.get(best)! : 0)) best = path;
  return best;
}

/** 주석 페이지에서 한 항목이 차지하는 범위와 본문으로 돌아가는 링크. */
export type Entry = { start: number; end: number; tag: string; back: Anchor; target: { path: string; fragment: string } };

const itemTags = new Set(["p", "li", "aside", "div", "section"]);
const inlineTags = new Set(["a", "abbr", "b", "br", "cite", "code", "em", "i", "q", "ruby", "rp", "rt", "s", "small", "span", "strong", "sub", "sup", "u"]);
const isNote = (type: string) => type.split(/\s+/).some((value) => ["footnote", "endnote", "note", "rearnote", "backlink"].includes(value));

function itemRanges(text: string, tokens: XmlToken[]) {
  type Frame = { open: Start; inlineOnly: boolean; typed: boolean; inItem: boolean };
  type Range = { open: Start; end: number; typed: boolean; inItem: boolean };
  const stack: Frame[] = [];
  const ranges: Range[] = [];
  for (const token of tokens) {
    if (token.type === "start") {
      const parent = stack.at(-1);
      if (parent && !inlineTags.has(token.name)) parent.inlineOnly = false;
      if (!token.selfClosing) {
        const typed = !inlineTags.has(token.name) && isNote(attr(text, token, "epub:type"));
        const inItem = !!parent && (parent.inItem || parent.typed || parent.open.name === "li" || parent.open.name === "aside");
        stack.push({ open: token, inlineOnly: true, typed, inItem });
      }
    } else if (token.type === "end") {
      const { open, inlineOnly, typed, inItem } = stack.pop()!;
      const parent = stack.at(-1);
      if (parent && !inlineOnly) parent.inlineOnly = false;
      const child = ranges.at(-1);
      // 한 문단으로 된 목록 항목이나 각주는 바깥 태그까지 한 항목이다.
      if (child?.open.name === "p" && child.open.start >= open.end && child.end <= token.start &&
          (typed || open.name === "li" || open.name === "aside") &&
          !text.slice(open.end, child.open.start).trim() && !text.slice(child.end, token.start).trim()) {
        ranges.pop();
        ranges.push({ open, end: token.end, typed: typed || child.typed, inItem });
      } else if (inlineOnly && (itemTags.has(open.name) || typed)) {
        ranges.push({ open, end: token.end, typed, inItem });
      }
    }
  }
  return ranges.filter(({ open, typed, inItem }) => !inItem || typed || open.name === "li" || open.name === "aside");
}

const splitNumber = (id: string) => /^(.*?)(\d+)$/.exec(id);

function numberingPair(noteId: string, refId: string): string | null {
  const note = splitNumber(noteId);
  const ref = splitNumber(refId);
  return note?.[1] && ref?.[1] && note[1] !== ref[1] && note[2] === ref[2] ? JSON.stringify([note[1], ref[1]]) : null;
}

export function entriesOf(notes: Page, pages: Page[]): Entry[] {
  const tokens = bodyTokens(notes.text);
  const backlinks = anchorsOf(notes.text).flatMap((back) => {
    const target = hrefTarget(notes.id, back.href);
    return target?.fragment && target.path !== notes.id ? [{ back, target }] : [];
  });
  const refs = new Map<string, Map<string, string>>();
  for (const page of pages) {
    if (page.id === notes.id) continue;
    const incoming = new Map<string, string>();
    for (const anchor of anchorsOf(page.text)) {
      const target = hrefTarget(page.id, anchor.href);
      if (anchor.id && target?.path === notes.id) incoming.set(anchor.id, target.fragment);
    }
    refs.set(page.id, incoming);
  }
  const patterns = new Set([numberingPair("b01", "a01")]);
  let index = 0;
  const candidates = itemRanges(notes.text, tokens).flatMap(({ open, end, typed }) => {
    while (index < backlinks.length && backlinks[index].back.start < open.end) index++;
    const link = backlinks[index];
    if (!link?.back.id || link.back.end > end || (backlinks[index + 1]?.back.start ?? Infinity) < end) return [];
    const { back, target } = link;
    const ref = refs.get(target.path)?.get(target.fragment);
    const reciprocal = !!ref && (ref === back.id || ref === attr(notes.text, open, "id"));
    const before = notes.text.slice(open.end, back.start).replace(/<[^>]*>/g, "");
    const conventional = numberingPair(back.id, target.fragment);
    if (reciprocal && conventional) patterns.add(conventional);
    return [{ entry: { start: open.start, end, tag: open.name, back, target }, reciprocal, typed: typed || isNote(back.epubType), conventional: !before.trim() && conventional }];
  });
  return candidates.filter(({ entry, reciprocal, typed, conventional }) => reciprocal ||
    ((typed || (conventional && patterns.has(conventional))) &&
      (refs.has(entry.target.path) || (!checkRelPath(entry.target.path) && /\.x?html?$/i.test(entry.target.path)))))
    .map(({ entry }) => entry);
}

/** 이미 있는 항목에서 모양을 읽는다. 항목이 없으면 기본 모양. */
export function noteStyleOf(notes: Page, pages: Page[]): NoteStyle {
  const entries = entriesOf(notes, pages);
  const entry = entries.find((item) => pages.some((page) => page.id === item.target.path)) ?? entries[0];
  if (!entry) return DEFAULT_NOTE_STYLE;
  const note = splitNumber(entry.back.id);
  const ref = splitNumber(entry.target.fragment);
  const after = notes.text.slice(entry.back.end, entry.end);
  const separator = /^[^<\p{L}\p{N}]*/u.exec(decodeEntities(after.replace(/<[^>]*>/g, "")))?.[0] ?? ": ";
  const entryTag = notes.text.slice(entry.start, entry.back.start);
  const refPage = pages.find((page) => page.id === entry.target.path);
  const refAnchor = refPage ? anchorsOf(refPage.text).find((anchor) => anchor.id === entry.target.fragment) : undefined;
  return {
    refPrefix: ref?.[1] ?? DEFAULT_NOTE_STYLE.refPrefix,
    notePrefix: note?.[1] ?? DEFAULT_NOTE_STYLE.notePrefix,
    width: note?.[2].length ?? DEFAULT_NOTE_STYLE.width,
    separator,
    refType: refAnchor?.epubType.split(/\s+/).includes("noteref") ?? false,
    noteType: /epub:type="[^"]*\b(foot|end)?note\b/.test(entryTag) || entry.back.epubType.includes("note"),
  };
}

/** 두 접두어로 쓰인 가장 큰 번호 다음. */
export function nextNoteNumber(pages: Page[], style: NoteStyle): number {
  let max = 0;
  const pattern = new RegExp(`^(?:${escapeRegex(style.refPrefix)}|${escapeRegex(style.notePrefix)})(\\d+)$`);
  for (const page of pages) for (const id of idsOf(page.text)) {
    const match = pattern.exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const noteId = (prefix: string, number: number, width: number) => `${prefix}${String(number).padStart(width, "0")}`;

const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (text: string) => escapeText(text).replace(/"/g, "&quot;");

/** 주석 페이지에 넣을 항목. back은 주석 페이지에서 본문 위치로 가는 href. */
export function entryHtml(style: NoteStyle, back: string, id: string, word: string, description: string): string {
  const type = style.noteType ? ` epub:type="footnote"` : "";
  return `<p${type}><a href="${escapeAttr(back)}" id="${escapeAttr(id)}">${escapeText(word)}</a>${escapeText(style.separator)}${escapeText(description)}</p>`;
}

/** 본문 위치의 읽기 순서 열쇠(페이지 순서, 페이지 안의 위치). 찾지 못하면 맨 뒤. */
function orderKey(pages: Page[], path: string, id: string): number {
  const index = pages.findIndex((page) => page.id === path);
  if (index < 0) return Number.MAX_SAFE_INTEGER;
  const at = pages[index].text.indexOf(`id="${id}"`);
  return index * 1e9 + (at < 0 ? 1e9 - 1 : at);
}

/**
 * 주석 페이지 글에 항목을 읽기 순서에 맞는 자리에 끼워 넣는다. ref는 그 항목이 되가리킬 본문 위치.
 * 들여쓰기와 줄 끝은 이웃 항목을 따른다.
 */
export function insertEntry(notes: Page, pages: Page[], html: string, ref: { path: string; id: string }): string {
  const text = notes.text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const entries = entriesOf(notes, pages).filter((entry) => pages.some((page) => page.id === entry.target.path));
  const key = orderKey(pages, ref.path, ref.id);
  const later = entries.find((entry) => orderKey(pages, entry.target.path, entry.target.fragment) > key);
  const indentOf = (at: number) => /[ \t]*$/.exec(text.slice(0, at))![0];
  const itemHtml = (entry: Entry) => entry.tag === "li" ? `<li>${html}</li>` : html;
  if (later) return `${text.slice(0, later.start)}${itemHtml(later)}${eol}${indentOf(later.start)}${text.slice(later.start)}`;
  const last = entries.at(-1);
  if (last) return `${text.slice(0, last.end)}${eol}${indentOf(last.start)}${itemHtml(last)}${text.slice(last.end)}`;
  const close = text.lastIndexOf("</body>");
  if (close < 0) return text;
  const before = text.slice(0, close).replace(/\s*$/, "");
  return `${before}${eol}${html}${eol}${text.slice(close)}`;
}

/** 본문에서 주석 페이지의 없는 위치를 가리키는 링크(주석 항목이 아직 없는 것). */
export type MissingNote = { page: string; anchor: Anchor; fragment: string };
export function missingNotes(page: Page, notes: Page): MissingNote[] {
  if (page.id === notes.id) return [];
  const ids = idsOf(notes.text);
  return anchorsOf(page.text).flatMap((anchor) => {
    const target = hrefTarget(page.id, anchor.href);
    return target?.path === notes.id && target.fragment && !ids.has(target.fragment) ? [{ page: page.id, anchor, fragment: target.fragment }] : [];
  });
}

/** 되가리키는 본문 위치가 사라진 주석 항목. */
export function orphanEntries(notes: Page, pages: Page[], otherPaths: ReadonlySet<string> = new Set()): Entry[] {
  const idsByPage = new Map(pages.map((page) => {
    const tokens = checkedBodyTokens(page.text);
    return [page.id, tokens ? tokenIds(page.text, tokens) : null];
  }));
  const counts = new Map<string, number>();
  for (const token of bodyTokens(notes.text)) {
    if (token.type !== "start") continue;
    for (const name of ["id", "xml:id"]) {
      const id = attr(notes.text, token, name);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return entriesOf(notes, pages).filter((entry) => {
    if (counts.get(entry.back.id) !== 1 || otherPaths.has(entry.target.path)) return false;
    const ids = idsByPage.get(entry.target.path);
    return ids === undefined || (ids !== null && !ids.has(entry.target.fragment));
  });
}

/** 본문 링크로부터 주석 항목을 만들어 넣은 주석 페이지 글. 링크에 id가 없으면 되돌아올 수 없으므로 null. */
export function addEntryFor(missing: MissingNote, notes: Page, pages: Page[], description = ""): string | null {
  if (!missing.anchor.id) return null;
  const style = noteStyleOf(notes, pages);
  const back = `${relativeHref(notes.id, missing.page)}#${missing.anchor.id}`;
  const html = entryHtml(style, back, missing.fragment, missing.anchor.text, description);
  return insertEntry(notes, pages, html, { path: missing.page, id: missing.anchor.id });
}

/** 항목들을 지운 주석 페이지 글. 항목이 차지하던 줄도 함께 지운다. */
export function removeEntries(notes: Page, entries: Entry[]): string {
  let text = notes.text;
  for (const entry of [...entries].sort((a, b) => b.start - a.start)) {
    const lineStart = text.lastIndexOf("\n", entry.start - 1) + 1;
    const onlyIndent = /^[ \t]*$/.test(text.slice(lineStart, entry.start));
    const lineEnd = /^[ \t]*\r?\n/.exec(text.slice(entry.end));
    text = onlyIndent && lineEnd ? text.slice(0, lineStart) + text.slice(entry.end + lineEnd[0].length) : text.slice(0, entry.start) + text.slice(entry.end);
  }
  return text;
}
