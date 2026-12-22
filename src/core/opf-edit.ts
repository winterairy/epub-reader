// OPF 부분 수정(design.md 3.1, ADR-05). 문서 전체를 다시 직렬화하지 않고 xml-scan이 찾은 위치에서
// 해당 요소만 끼워 넣거나 빼거나 글만 바꾼다. 고친 글은 부르는 쪽이 verifyOpf로 다시 읽어 확인한 뒤에만 쓴다.

import { NS, readOpf, type OpfModel } from "./opf";
import { childOf, escapeXml, findAll, parseXml, scanXml, type XmlElement } from "../shared/xml-scan";
import type { BookInfo } from "../shared/ipc";

type Parsed = { root: XmlElement; metadata: XmlElement; manifest: XmlElement; spine: XmlElement };

function parse(text: string): Parsed | null {
  const parsed = parseXml(text);
  if ("error" in parsed) return null;
  const root = parsed.root;
  const metadata = childOf(root, NS.opf, "metadata");
  const manifest = childOf(root, NS.opf, "manifest");
  const spine = childOf(root, NS.opf, "spine");
  return metadata && manifest && spine ? { root, metadata, manifest, spine } : null;
}

const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

/** pos가 있는 줄에서 pos 앞이 공백뿐이면 그 공백, 아니면 null. */
function lineIndent(text: string, pos: number): string | null {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const before = text.slice(lineStart, pos);
  return /^[ \t]*$/.test(before) ? before : null;
}

const splice = (text: string, start: number, end: number, insert: string) => text.slice(0, start) + insert + text.slice(end);

/** 요소를 지울 범위. 요소가 한 줄을 혼자 차지하면 그 줄 전체. */
function removalRange(text: string, element: XmlElement): { start: number; end: number } {
  const indent = lineIndent(text, element.start);
  const after = /^[ \t]*\r?\n/.exec(text.slice(element.end));
  if (indent !== null && after) return { start: element.start - indent.length, end: element.end + after[0].length };
  return { start: element.start, end: element.end };
}

/** 형제 요소 ref 뒤에 같은 들여쓰기로 한 줄을 넣는다. */
function insertAfter(text: string, ref: XmlElement, xml: string): string {
  const indent = lineIndent(text, ref.start) ?? "";
  return splice(text, ref.end, ref.end, `${eolOf(text)}${indent}${xml}`);
}

/** 형제 요소 ref 앞에 같은 들여쓰기로 한 줄을 넣는다. */
function insertBefore(text: string, ref: XmlElement, xml: string): string {
  const indent = lineIndent(text, ref.start);
  if (indent === null) return splice(text, ref.start, ref.start, xml);
  const lineStart = ref.start - indent.length;
  return splice(text, lineStart, lineStart, `${indent}${xml}${eolOf(text)}`);
}

/** parent의 마지막 자식으로 넣는다. */
function appendChild(text: string, parent: XmlElement, xml: string): string {
  const last = parent.children.at(-1);
  if (last) return insertAfter(text, last, xml);
  const eol = eolOf(text);
  const parentIndent = lineIndent(text, parent.start) ?? "";
  const indent = `${parentIndent}  `;
  if (!parent.close) {
    // <spine/>처럼 스스로 닫힌 요소는 여는 태그와 닫는 태그로 바꾼다.
    const open = text.slice(parent.open.start, parent.open.end - 2).trimEnd();
    return splice(text, parent.open.start, parent.open.end, `${open}>${eol}${indent}${xml}${eol}${parentIndent}</${parent.name}>`);
  }
  const closeIndent = lineIndent(text, parent.close.start);
  if (closeIndent !== null) {
    const lineStart = parent.close.start - closeIndent.length;
    return splice(text, lineStart, lineStart, `${indent}${xml}${eol}`);
  }
  return splice(text, parent.close.start, parent.close.start, `${eol}${indent}${xml}${eol}${parentIndent}`);
}

const prefixOf = (element: XmlElement) => (element.name.includes(":") ? element.name.slice(0, element.name.indexOf(":") + 1) : "");

/** 책 정보(제목·저자·언어)의 첫 요소 글만 바꾼다. 저자 요소가 없고 값이 있으면 요소를 더한다. */
export function setBookInfo(text: string, info: BookInfo): string | null {
  const fields: [keyof BookInfo, string][] = [["title", "title"], ["author", "creator"], ["language", "language"]];
  for (const [key, localName] of fields) {
    const parsed = parse(text);
    if (!parsed) return null;
    const value = info[key];
    const element = findAll(parsed.metadata, NS.dc, localName)[0];
    if (element) {
      if (element.text() === value) continue;
      if (element.close) text = splice(text, element.open.end, element.close.start, escapeXml(value));
      else {
        const open = text.slice(element.open.start, element.open.end - 2).trimEnd();
        text = splice(text, element.open.start, element.open.end, `${open}>${escapeXml(value)}</${element.name}>`);
      }
    } else if (value) {
      const dcSibling = parsed.metadata.children.find((child) => child.namespace === NS.dc);
      const prefix = dcSibling ? prefixOf(dcSibling) : "dc:";
      const xml = `<${prefix}${localName}>${escapeXml(value)}</${prefix}${localName}>`;
      const title = findAll(parsed.metadata, NS.dc, "title")[0];
      text = title ? insertAfter(text, title, xml) : appendChild(text, parsed.metadata, xml);
    }
  }
  return text;
}

/** manifest의 item과 spine의 itemref를 만드는 글. */
export const itemXml = (id: string, href: string, mediaType: string) =>
  `<item id="${escapeXml(id)}" href="${escapeXml(href)}" media-type="${escapeXml(mediaType)}"/>`;
export const itemrefXml = (idref: string) => `<itemref idref="${escapeXml(idref)}"/>`;

/** 이미 쓰는 id(OPF 전체의 id 속성)와 겹치지 않는 id. */
export function uniqueId(text: string, base: string, reserved: Set<string> = new Set()): string {
  const used = new Set(reserved);
  const scanned = scanXml(text);
  if ("tokens" in scanned)
    for (const token of scanned.tokens)
      if (token.type === "start") for (const attr of token.attrs) if (attr.name === "id") used.add(attr.raw);
  const clean = base.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^A-Za-z_]+/, "") || "item";
  let candidate = clean;
  for (let number = 2; used.has(candidate); number++) candidate = `${clean}-${number}`;
  return candidate;
}

/** manifest 끝에 item을 넣는다. */
export function addManifestItem(text: string, xml: string): string | null {
  const parsed = parse(text);
  if (!parsed) return null;
  const items = parsed.manifest.children.filter((child) => child.localName === "item");
  return items.length ? insertAfter(text, items.at(-1)!, xml) : appendChild(text, parsed.manifest, xml);
}

/**
 * spine에 itemref를 넣는다. beforeIdref의 itemref 앞, afterIdref의 itemref 뒤, 없으면 index 자리, 그것도 안 되면 끝.
 * 넣은 자리(0부터)를 돌려준다.
 */
export function addSpineRef(text: string, xml: string, place: { afterIdref?: string | null; beforeIdref?: string; index?: number | null }):
  { text: string; index: number } | null {
  const parsed = parse(text);
  if (!parsed) return null;
  const refs = parsed.spine.children.filter((child) => child.localName === "itemref");
  if (place.beforeIdref !== undefined) {
    const before = refs.findIndex((ref) => ref.attrs.get("idref") === place.beforeIdref);
    if (before >= 0) return { text: insertBefore(text, refs[before], xml), index: before };
  }
  if (place.afterIdref !== undefined) {
    if (place.afterIdref === null && refs.length) return { text: insertBefore(text, refs[0], xml), index: 0 };
    const after = refs.findIndex((ref) => ref.attrs.get("idref") === place.afterIdref);
    if (after >= 0) return { text: insertAfter(text, refs[after], xml), index: after + 1 };
  }
  if (place.index !== undefined && place.index !== null && place.index < refs.length)
    return { text: insertBefore(text, refs[place.index], xml), index: place.index };
  return { text: appendChild(text, parsed.spine, xml), index: refs.length };
}

/**
 * 지정한 본문의 itemref 원문만 서로 바꾼다. 주석·공백과 화면에 없는 참조는 원래 자리에 둔다.
 * 같은 본문을 여러 번 참조하면 경로만으로는 이동할 요소를 특정할 수 없다.
 */
export function reorderSpine(text: string, opfPath: string, paths: string[]): { text: string; spine: string[] } | null {
  const opf = readOpf(text, opfPath);
  if (!opf) return null;
  const byId = new Map(opf.manifest.map((item) => [item.id, item]));
  const wanted = new Set(paths);
  const refs = new Map<string, OpfModel["spine"][number]>();
  const slots: number[] = [];
  for (const [index, ref] of opf.spine.entries()) {
    const item = byId.get(ref.idref);
    if (!item?.path || !wanted.has(item.path)) continue;
    if (item.mediaType !== "application/xhtml+xml") return null;
    slots.push(index);
    refs.set(item.path, ref);
  }
  if (refs.size !== paths.length) return null;
  const spine = opf.spine.map((ref) => ref.idref);
  // 새 파일을 끼워 넣은 결과가 이미 원하는 순서면 중복 참조까지 그대로 둔다.
  if ([...refs.keys()].every((path, index) => path === paths[index])) return { text, spine };
  if (slots.length !== refs.size) return null;
  const parts: string[] = [];
  let cursor = 0;
  for (const [index, slot] of slots.entries()) {
    const { start, end } = opf.spine[slot].element;
    const source = refs.get(paths[index])!;
    parts.push(text.slice(cursor, start), text.slice(source.element.start, source.element.end));
    spine[slot] = source.idref;
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return { text: parts.join(""), spine };
}

export type RemovedItem = {
  text: string;
  itemXml: string;
  spine: { itemrefXml: string; index: number; afterIdref: string | null } | null;
};

/** id의 manifest item과 그것을 가리키는 spine itemref(모두)를 뺀다. 없으면 null. */
export function removeManifestItem(text: string, id: string): RemovedItem | null {
  const parsed = parse(text);
  if (!parsed) return null;
  const item = parsed.manifest.children.find((child) => child.localName === "item" && child.attrs.get("id") === id);
  if (!item) return null;
  const refs = parsed.spine.children.filter((child) => child.localName === "itemref");
  const index = refs.findIndex((ref) => ref.attrs.get("idref") === id);
  const spine = index < 0 ? null : {
    itemrefXml: text.slice(refs[index].start, refs[index].end),
    index,
    afterIdref: index > 0 ? refs[index - 1].attrs.get("idref") ?? null : null,
  };
  const removed = text.slice(item.start, item.end);
  // 뒤쪽부터 지워야 앞쪽 위치가 바뀌지 않는다.
  const ranges = [item, ...refs.filter((ref) => ref.attrs.get("idref") === id)]
    .map((element) => removalRange(text, element))
    .sort((a, b) => b.start - a.start);
  for (const range of ranges) text = splice(text, range.start, range.end, "");
  return { text, itemXml: removed, spine };
}

/** 지운 item 원문에서 속성을 읽는다(접두사 선언이 없어도 되도록 scanXml로). */
export function readItemXml(xml: string): Map<string, string> | null {
  const scanned = scanXml(xml);
  if ("error" in scanned) return null;
  const start = scanned.tokens.find((token) => token.type === "start");
  return start && start.type === "start" ? new Map(start.attrs.map((attr) => [attr.name, attr.raw])) : null;
}

/** 고친 OPF를 다시 읽어 기대한 모습인지 확인한다. 다르면 null. */
export function verifyOpf(text: string, opfPath: string, expected: {
  book?: BookInfo;
  manifest: { id: string; path: string | null }[];
  spine: string[];
}): OpfModel | null {
  const model = readOpf(text, opfPath);
  if (!model) return null;
  if (expected.book && (model.title !== expected.book.title || model.author !== expected.book.author || model.language !== expected.book.language))
    return null;
  const actual = model.manifest.map((item) => `${item.id}\u0000${item.path}`).sort();
  const wanted = expected.manifest.map((item) => `${item.id}\u0000${item.path}`).sort();
  if (actual.length !== wanted.length || actual.some((value, index) => value !== wanted[index])) return null;
  const spine = model.spine.map((ref) => ref.idref);
  if (spine.length !== expected.spine.length || spine.some((value, index) => value !== expected.spine[index])) return null;
  return model;
}
