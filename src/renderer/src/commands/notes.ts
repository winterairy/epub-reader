import type { Editor } from "@tiptap/core";
import { relativeHref } from "../../../shared/paths";
import {
  addEntryFor, entryHtml, findNotesPage, insertEntry, missingNotes, nextNoteNumber, noteId, noteStyleOf, NOTES_FILE_NAME,
  orphanEntries, removeEntries, type Entry, type MissingNote, type Page,
} from "../lib/notes";
import { projectState } from "../state/project-state";
import { workbenchState } from "../state/workbench-state";
import { addNotesPage } from "./items";

// 주석 달기와 주석 정리(TASK-03, 2026-12-11 사용자 결정). 바탕 로직은 lib/notes.

const project = () => projectState.getState();
const workbench = () => workbenchState.getState();

/** 읽기 순서의 본문 페이지. */
export const bodyPages = (): Page[] => project().docs.filter((doc) => doc.role === "body").map((doc) => ({ id: doc.id, text: doc.text }));
// 편집기에 불러오지 못한 파일은 본문 위치가 사라졌는지 판별할 수 없다.
function protectedPaths() {
  const { docs, open } = project();
  return new Set([...(open?.unreadablePaths ?? []), ...docs.filter((doc) => doc.role !== "body").map((doc) => doc.id)]);
}

/** 주석 페이지: 책 설정에서 고른 것, 없으면 링크로 찾은 것. */
export function notesPagePath(): string | null {
  const pages = bodyPages();
  const chosen = project().notesPage;
  if (chosen && pages.some((page) => page.id === chosen)) return chosen;
  return findNotesPage(pages);
}

/** 편집기 밖에서 바꾼 파일이 지금 열려 있으면 편집기에 다시 넣게 한다. */
function refreshIfOpen(path: string): void {
  if (workbench().activeId === path) project().bumpRevision();
}

/** 주석 달기 창에 보일 설명. 주석을 달 수 없으면 reason. */
export function noteTarget(activeId: string): { notes: string | null; reason: string | null } {
  const notes = notesPagePath();
  if (notes === activeId) return { notes, reason: "주석 페이지 안에서는 주석을 달 수 없습니다." };
  return { notes, reason: null };
}

/** 고른 글에 주석을 단다: 본문에 링크, 주석 페이지에 항목. 주석 페이지가 없으면 caption.xhtml을 만든다. */
export function addNote(editor: Editor, activeId: string, description: string): void {
  const { from, to, empty } = editor.state.selection;
  if (empty) return;
  const word = editor.state.doc.textBetween(from, to, " ");
  let notesPath = notesPagePath();
  const created = notesPath === null;
  if (!notesPath) notesPath = addNotesPage(NOTES_FILE_NAME);
  const pages = bodyPages();
  const notes = pages.find((page) => page.id === notesPath)!;
  const style = noteStyleOf(notes, pages);
  const number = nextNoteNumber(pages, style);
  const refId = noteId(style.refPrefix, number, style.width);
  const id = noteId(style.notePrefix, number, style.width);
  const href = `${relativeHref(activeId, notesPath)}#${id}`;
  const xattrs: [string, string][] = [["href", href], ["id", refId], ...(style.refType ? [["epub:type", "noteref"] as [string, string]] : [])];
  editor.chain().focus().setMark("link", { href, xattrs }).run();
  // 편집기가 본문 글을 바꾼 뒤의 글로 자리를 정한다.
  const after = bodyPages();
  const html = entryHtml(style, `${relativeHref(notesPath, activeId)}#${refId}`, id, word, description);
  project().setText(notesPath, insertEntry(after.find((page) => page.id === notesPath)!, after, html, { path: activeId, id: refId }));
  const name = project().docs.find((doc) => doc.id === notesPath)?.name ?? notesPath;
  workbench().setNotice(created ? `주석 페이지(${NOTES_FILE_NAME})를 새로 만들고 항목을 넣었습니다. 저장하면 파일이 만들어집니다.` : `주석을 달았습니다 · ${name}에 항목을 넣었습니다.`);
}

/** 항목이 없는 본문 링크 하나에 항목을 만든다(코드 편집의 빠른 수정, 주석 정리). */
export function createEntry(missing: MissingNote): boolean {
  const notesPath = notesPagePath();
  if (!notesPath) return false;
  const pages = bodyPages();
  const notes = pages.find((page) => page.id === notesPath)!;
  const text = addEntryFor(missing, notes, pages);
  if (text === null) return false;
  project().setText(notesPath, text);
  refreshIfOpen(notesPath);
  return true;
}

/** 주석 정리에 보일 목록. */
export function notesReport(): { notes: string | null; missing: MissingNote[]; orphans: Entry[] } {
  const notesPath = notesPagePath();
  if (!notesPath) return { notes: null, missing: [], orphans: [] };
  const pages = bodyPages();
  const notes = pages.find((page) => page.id === notesPath)!;
  return { notes: notesPath, missing: pages.flatMap((page) => missingNotes(page, notes)), orphans: orphanEntries(notes, pages, protectedPaths()) };
}

/** 주석 정리: 항목이 없는 링크에 항목을 만들고, 고른 고아 항목을 지운다. */
export function tidyNotes(create: MissingNote[], remove: Entry[]): void {
  const notesPath = notesPagePath();
  if (!notesPath) return;
  let made = 0;
  let removed = 0;
  for (const missing of create) if (createEntry(missing)) made++;
  if (remove.length) {
    const pages = bodyPages();
    const notes = pages.find((page) => page.id === notesPath)!;
    // 만든 뒤의 글에서 같은 항목을 다시 찾는다(위치가 바뀌었으므로).
    const selected = new Map(remove.map((entry) => [entry.back.id, entry.target]));
    const current = orphanEntries(notes, pages, protectedPaths()).filter((entry) => {
      const target = selected.get(entry.back.id);
      return target?.path === entry.target.path && target.fragment === entry.target.fragment;
    });
    if (current.length) {
      project().setText(notesPath, removeEntries(notes, current));
      refreshIfOpen(notesPath);
      removed = current.length;
    }
  }
  workbench().setNotice(`주석 정리 · 항목 ${made}개를 만들고 ${removed}개를 지웠습니다.`);
}
