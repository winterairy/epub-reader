import { expect, test, type Page } from "@playwright/test";
import { addPage, createBook, deleteItem, save } from "./helpers";

const row = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "페이지 표시 이름 변경" });
const field = (page: Page) => dialog(page).getByRole("textbox", { name: "표시 이름" });

async function rename(page: Page, from: string, to: string) {
  await row(page, from).press("F2");
  await field(page).fill(to);
  await field(page).press("Enter");
  await expect(dialog(page)).toHaveCount(0);
}

test("F2로 표시 이름을 고치고 저장하거나 파일 이름으로 되돌린다", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await createBook(page);
  await row(page, "1장").press("F2");
  await expect(dialog(page)).toContainText("chapter-001.xhtml");
  await expect(field(page)).toBeFocused();
  await field(page).fill("   ");
  await expect(row(page, "변경")).toBeDisabled();
  await field(page).fill("가".repeat(201));
  await expect(row(page, "변경")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(row(page, "1장")).toBeFocused();
  await rename(page, "1장", "  첫 만남  ");
  await expect(page.getByRole("tab", { name: /첫 만남/ })).toBeVisible();
  await expect(page.locator(".statusbar")).toContainText("저장하지 않은 변경");
  await rename(page, "첫 만남", "1장");
  await expect(page.locator(".statusbar")).toContainText("✓ 저장됨");
  await row(page, "1장").click({ button: "right" });
  await page.getByRole("menuitem", { name: /표시 이름 변경/ }).click();
  await field(page).fill("첫 만남");
  await row(page, "변경").click();
  await save(page);
  await page.reload();
  await row(page, "첫 만남").press("F2");
  await row(page, "파일 이름으로 표시").click();
  await row(page, "변경").click();
  await save(page);
  await page.reload();
  await expect(row(page, "chapter-001.xhtml")).toBeVisible();
});

test("표시 이름만 바꿔도 복구하며 휴지통은 이동 직전의 이름을 유지한다", async ({ page }) => {
  await createBook(page);
  await rename(page, "1장", "복구할 이름");
  await page.waitForTimeout(1200);
  await page.reload();
  await row(page, "복구").click();
  await expect(row(page, "복구할 이름")).toBeVisible();
  await rename(page, "복구할 이름", "최신 이름");
  await deleteItem(page, "최신 이름");
  await row(page, "최신 이름 복원").click();
  await expect(row(page, "최신 이름")).toBeVisible();
  await save(page);
  await page.reload();
  await expect(row(page, "최신 이름")).toBeVisible();
});

test("표시 이름 저장에 한 번 실패하면 미저장 상태를 유지하고 다시 저장할 수 있다", async ({ page }) => {
  await createBook(page);
  await addPage(page);
  await rename(page, "2장", "재시도할 이름");
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore["put"]>) {
      if (args[0]?.path === ".epub-studio/project.json") {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("저장 실패", "QuotaExceededError");
      }
      return put.apply(this, args);
    };
  });
  await page.keyboard.press("Control+s");
  await expect(page.locator(".statusbar")).toContainText("페이지 이름을 저장하지 못했습니다");
  await expect(page.locator(".statusbar")).toContainText("저장하지 않은 변경");
  await save(page);
  await page.reload();
  await expect(row(page, "재시도할 이름")).toHaveCount(1);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("같은 표시 이름의 새 페이지와 기존 페이지는 순서를 바꿔도 서로 구분된다", async ({ page }) => {
  await createBook(page);
  await addPage(page);
  await rename(page, "2장", "1장");
  const rows = row(page, "1장");
  await expect(rows).toHaveCount(2);
  await rows.last().press("Alt+ArrowUp");
  await save(page);
  await page.reload();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("chapter-002.xhtml");
  await expect(rows.last()).toContainText("chapter-001.xhtml");
  await rows.first().press("F2");
  await field(page).fill("새 장");
  await field(page).press("Enter");
  await expect(row(page, "1장")).toHaveCount(1);
  await expect(row(page, "새 장")).toHaveAttribute("aria-current", "page");
});
