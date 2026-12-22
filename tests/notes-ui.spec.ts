import { test, expect, type Page } from "@playwright/test";
import { makeEpub } from "./fixtures";
import { createBook, openEpub, save } from "./helpers";

// 주석 달기·코드 편집의 빠른 수정·주석 정리·주석 페이지 선택(TASK-03). 브라우저 UI 모드.

const xhtml = (title: string, inner: string) =>
  `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml">\n<head>\n<title>${title}</title>\n</head>\n<body>\n${inner}\n</body>\n</html>\n`;
const opf = (items: string[]) => `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:notes</dc:identifier><dc:title>주석 시험</dc:title><dc:language>ko</dc:language></metadata><manifest>${items.map((name) => `<item id="${name}" href="Text/${name}" media-type="application/xhtml+xml"/>`).join("")}</manifest><spine>${items.map((name) => `<itemref idref="${name}"/>`).join("")}</spine></package>`;
const book = (c2: string, notes: string) => makeEpub({
  "OEBPS/content.opf": opf(["c1.xhtml", "c2.xhtml", "caption.xhtml"]),
  "OEBPS/Text/c1.xhtml": xhtml("1", `<p>첫 <a href="../Text/caption.xhtml#b01" id="a01">낱말</a> 이야기</p>`),
  "OEBPS/Text/c2.xhtml": xhtml("2", c2),
  "OEBPS/Text/caption.xhtml": xhtml("주석", `<h1>주석</h1>\n${notes}`),
});
const FIRST_NOTE = `<p><a href="../Text/c1.xhtml#a01" id="b01">낱말</a>: 첫 설명.</p>`;

const body = (page: Page) => page.getByRole("textbox", { name: "본문 편집" });
const codeText = async (page: Page) => (await page.locator(".monaco-editor .view-lines").innerText()).replace(/\u00a0/g, " ");
async function openFile(page: Page, name: string) {
  await page.getByRole("button", { name, exact: true }).click();
}
async function codeOf(page: Page, name: string) {
  await openFile(page, name);
  await page.getByRole("radio", { name: "코드 편집", exact: true }).click();
  const text = await codeText(page);
  await page.getByRole("radio", { name: "일반 편집", exact: true }).click().catch(() => undefined);
  return text;
}
async function selectWord(page: Page, word: string) {
  await body(page).getByText(word, { exact: false }).first().click();
  await page.evaluate((word) => {
    const walker = document.createTreeWalker(document.querySelector(".tiptap")!, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.nodeValue!.indexOf(word);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + word.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      return;
    }
  }, word);
}

test("일반 편집에서 주석을 달면 본문에 링크를, 주석 페이지에는 읽기 순서 자리에 항목을 넣는다", async ({ page }) => {
  await openEpub(page, "주석 시험.epub", book(`<p>둘째 장의 말뜻을 본다</p>`, FIRST_NOTE), "낱말");
  await openFile(page, "c2.xhtml");
  await selectWord(page, "말뜻");
  await page.getByRole("button", { name: "주석 달기" }).click();
  const dialog = page.getByRole("dialog", { name: "주석 달기" });
  await expect(dialog).toContainText(`"말뜻"에 주석 링크를 걸고 caption.xhtml에 항목을 넣습니다`);
  await dialog.getByLabel("설명").fill("말이 뜻하는 바.");
  await dialog.getByRole("button", { name: "주석 달기" }).click();
  await expect(page.locator(".statusbar")).toContainText("주석을 달았습니다");
  expect(await codeOf(page, "c2.xhtml")).toContain(`<p>둘째 장의 <a href="caption.xhtml#b02" id="a02">말뜻</a>을 본다</p>`);
  const notes = await codeOf(page, "caption.xhtml");
  expect(notes).toContain(`${FIRST_NOTE}\n<p><a href="c2.xhtml#a02" id="b02">말뜻</a>: 말이 뜻하는 바.</p>`);
  await save(page);
});

test("주석 페이지가 없으면 caption.xhtml을 새로 만들어 항목을 넣는다", async ({ page }) => {
  await createBook(page);
  await body(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" 어려운말");
  await selectWord(page, "어려운말");
  await page.getByRole("button", { name: "주석 달기" }).click();
  const dialog = page.getByRole("dialog", { name: "주석 달기" });
  await expect(dialog).toContainText("주석 페이지(caption.xhtml)를 새로 만들어");
  await dialog.getByLabel("설명").fill("쉽지 않은 말.");
  await dialog.getByRole("button", { name: "주석 달기" }).click();
  await expect(page.locator(".statusbar")).toContainText("caption.xhtml");
  await expect(page.getByRole("button", { name: "주석", exact: true })).toBeVisible();
  const notes = await codeOf(page, "주석");
  expect(notes).toContain(`<h1>주석</h1>\n<p><a href="chapter-001.xhtml#a01" id="b01">어려운말</a>: 쉽지 않은 말.</p>`);
  await save(page);
});

test("코드 편집은 항목이 없는 주석 링크에 밑줄을 긋고, 빠른 수정으로 항목을 만든다", async ({ page }) => {
  await openEpub(page, "주석 시험.epub", book(`<p>둘째 <a href="caption.xhtml#b05" id="a05">빈칸</a> 끝</p>`, FIRST_NOTE), "낱말");
  await openFile(page, "c2.xhtml");
  await page.getByRole("radio", { name: "코드 편집", exact: true }).click();
  const warning = page.locator(".monaco-editor .squiggly-warning");
  await expect(warning).toHaveCount(1);
  await page.locator(".monaco-editor .view-line", { hasText: "빈칸" }).click();
  await page.keyboard.press("Control+.");
  await page.getByText("주석 페이지에 항목 만들기").click();
  await expect(page.locator(".statusbar")).toContainText("#b05 항목을 만들었습니다");
  await expect(warning).toHaveCount(0);
  expect(await codeOf(page, "caption.xhtml")).toContain(`<p><a href="c2.xhtml#a05" id="b05">빈칸</a>: </p>`);
});

test("주석 정리는 항목이 없는 링크에 항목을 만들고, 고른 고아 항목을 지운다", async ({ page }) => {
  await openEpub(page, "주석 시험.epub", book(`<p>둘째 <a href="caption.xhtml#b05" id="a05">빈칸</a></p>`,
    `${FIRST_NOTE}\n<p><a href="../Text/c2.xhtml#a09" id="b09">사라진말</a>: 고아.</p>`), "낱말");
  await page.getByRole("menuitem", { name: "도구", exact: true }).click();
  await page.getByRole("menuitem", { name: "주석 정리…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "주석 정리" });
  await expect(dialog.getByRole("checkbox", { name: /빈칸 → #b05/ })).toBeChecked();
  const orphan = dialog.getByRole("checkbox", { name: /사라진말 \(#b09\)/ });
  await expect(orphan).not.toBeChecked();
  await orphan.check();
  await dialog.getByRole("button", { name: "적용", exact: true }).click();
  await expect(page.locator(".statusbar")).toContainText("항목 1개를 만들고 1개를 지웠습니다");
  const notes = await codeOf(page, "caption.xhtml");
  expect(notes).toContain(`<p><a href="c2.xhtml#a05" id="b05">빈칸</a>: </p>`);
  expect(notes).not.toContain("사라진말");
});

test("같은 구역에서 고아 주석만 정리하고 페이지 순서를 바꿔 저장해도 정상 주석은 남는다", async ({ page }) => {
  const orphan = `<p><a href="c2.xhtml#a09" id="b09">사라진말</a>: 고아.</p>`;
  await openEpub(page, "주석 구역.epub", book("<p>둘째</p>", `<section class="notes">\n${orphan}\n${FIRST_NOTE}\n</section>`), "낱말");
  await page.getByRole("menuitem", { name: "도구", exact: true }).click();
  await page.getByRole("menuitem", { name: "주석 정리…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "주석 정리" });
  await dialog.getByRole("checkbox", { name: /사라진말/ }).check();
  await dialog.getByRole("button", { name: "적용", exact: true }).click();
  await page.getByRole("button", { name: "c2.xhtml", exact: true }).press("Alt+ArrowUp");
  await save(page);
  await page.reload();
  await expect(body(page)).toContainText("둘째");
  const notes = await codeOf(page, "caption.xhtml");
  expect(notes).toContain(`<section class="notes">\n${FIRST_NOTE}\n</section>`);
  expect(notes).not.toContain("사라진말");
});

test("책 설정에서 주석 페이지를 고르면 바로 저장되고 그 페이지에 항목을 넣는다", async ({ page }) => {
  await openEpub(page, "주석 시험.epub", book(`<p>둘째 장의 말뜻</p>`, ""), "낱말");
  await page.getByRole("menuitem", { name: "책", exact: true }).click();
  await page.getByRole("menuitem", { name: "메타데이터·표지·목차", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "책 설정" });
  await settings.getByRole("combobox", { name: "주석 페이지" }).click();
  await page.getByRole("option", { name: "c2.xhtml", exact: true }).click();
  await settings.getByRole("button", { name: "적용", exact: true }).click();
  await openFile(page, "c1.xhtml");
  await selectWord(page, "이야기");
  await page.getByRole("button", { name: "주석 달기" }).click();
  await expect(page.getByRole("dialog", { name: "주석 달기" })).toContainText("c2.xhtml에 항목을 넣습니다");
});
