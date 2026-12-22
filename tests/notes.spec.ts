import { test, expect } from "@playwright/test";
import {
  addEntryFor, entriesOf, entryHtml, findNotesPage, insertEntry, missingNotes, nextNoteNumber, noteStyleOf, orphanEntries, removeEntries, type Page,
} from "../src/renderer/src/lib/notes";

// 주석 달기의 바탕 로직(lib/notes). 본문 ↔ 주석 페이지의 양방향 링크.

const page = (id: string, body: string): Page => ({
  id, text: `<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml">\n<head><title>t</title></head>\n<body>\n${body}\n</body>\n</html>`,
});
const book = () => [
  page("OEBPS/Text/c1.xhtml", `<p>첫 <a href="../Text/notes.xhtml#b01" id="a01">낱말</a> 이야기</p>`),
  page("OEBPS/Text/c2.xhtml", `<p>둘째 <a href="../Text/notes.xhtml#b02" id="a02">말뜻</a>과 <a href="c3.xhtml">다음</a></p>`),
  page("OEBPS/Text/c3.xhtml", `<p>셋째</p>`),
  page("OEBPS/Text/notes.xhtml", `<h1>주석</h1>\n<p><a href="../Text/c1.xhtml#a01" id="b01">낱말</a>: 첫 설명.</p>\n<p><a href="../Text/c2.xhtml#a02" id="b02">말뜻</a>: 둘째 설명.</p>`),
];

test("주석 페이지를 링크로 찾고, 이미 있는 항목의 모양과 다음 번호를 읽는다", () => {
  const pages = book();
  expect(findNotesPage(pages)).toBe("OEBPS/Text/notes.xhtml");
  expect(findNotesPage(pages.slice(0, 3))).toBeNull();
  const notes = pages[3];
  expect(noteStyleOf(notes, pages)).toEqual({ refPrefix: "a", notePrefix: "b", width: 2, separator: ": ", refType: false, noteType: false });
  expect(nextNoteNumber(pages, noteStyleOf(notes, pages))).toBe(3);
  expect(entriesOf(notes, pages).map((entry) => entry.back.id)).toEqual(["b01", "b02"]);
});

test("새 항목은 읽기 순서에 맞는 자리에 들어간다(앞 장에 나중에 단 주석도)", () => {
  const pages = book();
  // c1의 뒤쪽에 새 참조 a03을 단 상태.
  pages[0] = page("OEBPS/Text/c1.xhtml", `<p>첫 <a href="../Text/notes.xhtml#b01" id="a01">낱말</a> 이야기 <a href="../Text/notes.xhtml#b03" id="a03">새말</a></p>`);
  const html = entryHtml(noteStyleOf(pages[3], pages), "../Text/c1.xhtml#a03", "b03", "새말", "셋째 <설명>");
  const text = insertEntry(pages[3], pages, html, { path: "OEBPS/Text/c1.xhtml", id: "a03" });
  const order = [...text.matchAll(/id="(b\d+)"/g)].map((match) => match[1]);
  expect(order).toEqual(["b01", "b03", "b02"]);
  expect(text).toContain(`<p><a href="../Text/c1.xhtml#a03" id="b03">새말</a>: 셋째 &lt;설명&gt;</p>`);
});

test("주석 페이지가 비어 있으면 </body> 앞에 넣고, 줄 끝(CRLF)을 따른다", () => {
  const notes = { id: "OEBPS/Text/caption.xhtml", text: page("OEBPS/Text/caption.xhtml", "<h1>주석</h1>").text.replace(/\n/g, "\r\n") };
  const text = insertEntry(notes, [notes], "<p>항목</p>", { path: "OEBPS/Text/c1.xhtml", id: "a01" });
  expect(text).toContain("<h1>주석</h1>\r\n<p>항목</p>\r\n</body>");
});

test("항목이 없는 본문 링크를 찾아 항목을 만들고, 본문 위치가 사라진 항목을 찾아 지운다", () => {
  const pages = book();
  pages[2] = page("OEBPS/Text/c3.xhtml", `<p>셋째 <a href="notes.xhtml#b07" id="a07">빈말</a> <a href="notes.xhtml#b08">번호만</a></p>`);
  const notes = pages[3];
  const missing = missingNotes(pages[2], notes);
  expect(missing.map((item) => item.fragment)).toEqual(["b07", "b08"]);
  // id가 없는 링크는 되돌아올 곳이 없어 만들지 않는다.
  expect(addEntryFor(missing[1], notes, pages)).toBeNull();
  const added = addEntryFor(missing[0], notes, pages)!;
  expect(added).toContain(`<p><a href="c3.xhtml#a07" id="b07">빈말</a>: </p>`);
  expect(added.indexOf("b07")).toBeGreaterThan(added.indexOf("b02"));

  // c2의 참조를 지우면 b02가 고아가 된다.
  pages[1] = page("OEBPS/Text/c2.xhtml", `<p>둘째 말뜻</p>`);
  const orphans = orphanEntries(notes, pages);
  expect(orphans.map((entry) => entry.back.id)).toEqual(["b02"]);
  const removed = removeEntries(notes, orphans);
  expect(removed).not.toContain("b02");
  expect(removed).toContain(`<p><a href="../Text/c1.xhtml#a01" id="b01">낱말</a>: 첫 설명.</p>\n</body>`);
});

test("epub:type을 쓰는 책이면 새 항목에도 붙이고 번호 폭을 따른다", () => {
  const pages = [
    page("t/c1.xhtml", `<p><a epub:type="noteref" href="n.xhtml#fn1" id="r1">1</a></p>`),
    page("t/n.xhtml", `<aside epub:type="footnote" id="fn1"><p><a href="c1.xhtml#r1" id="fn1-back">1</a>. 설명</p></aside>`),
  ];
  // 항목의 링크 id(fn1-back)가 번호로 끝나지 않으면 기본값을 쓰되, epub:type은 따른다.
  const style = noteStyleOf(pages[1], pages);
  expect(style.refType).toBe(true);
  expect(style.noteType).toBe(true);
});

test("중첩된 문단과 목록에서는 고아 항목만 제거한다", () => {
  const chapter = page("t/chapter.xhtml", '<p><a href="notes.xhtml#b02" id="a02">둘</a></p>');
  const orphan = '<p><a href="chapter.xhtml#a01" id="b01">하나</a>: 설명</p>';
  const valid = '<p><a href="chapter.xhtml#a02" id="b02">둘</a>: 설명</p>';
  for (const [body, expected] of [
    [`<section><div>\n  ${orphan}\n  ${valid}\n</div></section>`, `<section><div>\n  ${valid}\n</div></section>`],
    [`<section><ol><li>${orphan}</li><li>${valid}</li></ol></section>`, `<section><ol><li>${valid}</li></ol></section>`],
  ]) {
    const notes = page("t/notes.xhtml", body);
    const orphans = orphanEntries(notes, [chapter, notes]);
    expect(orphans.map(({ back }) => back.id)).toEqual(["b01"]);
    expect(removeEntries(notes, orphans)).toBe(page(notes.id, expected).text);
  }
});

test("여러 링크나 중복 id로 경계를 확정할 수 없는 항목은 삭제에서 제외한다", () => {
  const chapter = page("t/chapter.xhtml", '<p id="a02">둘</p>');
  const notes = page("t/notes.xhtml", `
    <p><a href="chapter.xhtml#a01" id="b01">하나</a> <a href="chapter.xhtml#a02">둘</a></p>
    <p><a href="chapter.xhtml#a03" id="b03">셋</a></p>
    <p id="b03">같은 id</p>
    <ol><li><p><a href="chapter.xhtml#a04" id="b04">넷</a></p><p>다른 문단</p></li></ol>
  `);
  expect(orphanEntries(notes, [chapter, notes])).toEqual([]);
});

test("사라진 파일을 가리키는 각주를 찾아도 일반 링크는 보존한다", () => {
  const chapter = page("t/chapter.xhtml", '<p><a href="notes.xhtml#fn02" id="ref02">둘</a></p>');
  const legacy = '<p><a href="removed.xhtml#ref01" id="fn01">하나</a>: 설명</p>';
  const typed = '<p><a epub:type="backlink" href="removed.xhtml#start" id="back">셋</a>: 설명</p>';
  const valid = '<p><a href="chapter.xhtml#ref02" id="fn02">둘</a>: 설명</p>';
  const ordinary = '<p><a href="sources.xhtml#source" id="citation">출처</a></p>';
  const nonBody = '<p><a href="toc.xhtml#a03" id="b03">목차</a></p>';
  const notes = page("t/notes.xhtml", `${legacy}\n${typed}\n${valid}\n${ordinary}\n${nonBody}`);
  const orphans = orphanEntries(notes, [chapter, notes], new Set(["t/toc.xhtml"]));
  expect(orphans.map(({ back }) => back.id)).toEqual(["fn01", "back"]);
  expect(removeEntries(notes, orphans)).toBe(page(notes.id, `${valid}\n${ordinary}\n${nonBody}`).text);
});

test("목록 형식 주석에 추가한 항목도 목록 항목으로 감싼다", () => {
  const chapter = page("t/chapter.xhtml", '<p><a href="notes.xhtml#b01" id="a01">하나</a><a href="notes.xhtml#b02" id="a02">둘</a></p>');
  const notes = page("t/notes.xhtml", '<ol><li><p><a href="chapter.xhtml#a02" id="b02">둘</a>: 설명</p></li></ol>');
  const missing = missingNotes(chapter, notes)[0];
  const updated = addEntryFor(missing, notes, [chapter, notes]);
  expect(updated).toContain('<ol><li><p><a href="chapter.xhtml#a01" id="b01">하나</a>: </p></li>\n<li>');
});
