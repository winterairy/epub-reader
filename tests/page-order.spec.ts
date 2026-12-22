import { expect, test, type Page } from "@playwright/test";
import { addPage, createBook, deleteItem, save } from "./helpers";

const chapter = (page: Page, index: number) => page.getByRole("button", { name: `${index}장`, exact: true });

async function expectOrder(page: Page, ...indices: number[]) {
  const rows = page.locator(".page-explorer").getByRole("button", { name: /^\d+장$/ });
  await expect(rows).toHaveCount(indices.length);
  for (const [i, index] of indices.entries()) await expect(rows.nth(i)).toHaveAccessibleName(`${index}장`);
}

test("키보드로 본문을 이동해도 활성 원고와 포커스를 유지하고 저장한 순서로 다시 연다", async ({ page }) => {
  await createBook(page);
  await addPage(page);
  await save(page);
  const first = chapter(page, 1);
  await first.press("Alt+ArrowUp");
  await expectOrder(page, 1, 2);
  await expect(page.locator(".statusbar")).toContainText("✓ 저장됨");
  await first.press("Alt+ArrowDown");
  await expectOrder(page, 2, 1);
  await expect(first).toBeFocused();
  await expect(chapter(page, 2)).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".statusbar")).toContainText("저장하지 않은 변경");
  await first.press("Alt+ArrowUp");
  await expect(page.locator(".statusbar")).toContainText("✓ 저장됨");
  await first.press("Alt+ArrowDown");
  await save(page);
  await page.reload();
  await expectOrder(page, 2, 1);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await deleteItem(page, "2장");
  await page.getByRole("button", { name: "2장 복원", exact: true }).click();
  await expectOrder(page, 2, 1);
});

test("새 페이지를 드래그해 맨 앞에 놓고 저장해도 목차 문서는 이동 대상에서 제외된다", async ({ page }) => {
  await createBook(page);
  await addPage(page);
  await addPage(page);
  await chapter(page, 3).dragTo(chapter(page, 1), { targetPosition: { x: 25, y: 3 } });
  await expectOrder(page, 3, 1, 2);
  await expect(page.locator(".page-explorer [draggable=true]")).toHaveCount(3);
  await save(page);
  await page.reload();
  await expectOrder(page, 3, 1, 2);
});

test("본문을 편집하지 않고 순서만 바꿔도 복구할 수 있고 버리면 저장한 순서로 돌아간다", async ({ page }) => {
  await createBook(page);
  await addPage(page);
  await save(page);
  await chapter(page, 2).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^위로 이동/ }).click();
  await expectOrder(page, 2, 1);
  // 복구본 보관 주기(1초)가 지난 뒤 강제 종료를 새로고침으로 모사한다.
  await page.waitForTimeout(1200);
  await page.reload();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "복구", exact: true }).click();
  await expectOrder(page, 2, 1);
  await expect(page.locator(".statusbar")).toContainText("저장하지 않은 변경");
  await page.reload();
  await dialog.getByRole("button", { name: "버리기", exact: true }).click();
  await dialog.getByRole("button", { name: "복구본 버리기", exact: true }).click();
  await expectOrder(page, 1, 2);
});
