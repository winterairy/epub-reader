import { createStore, useStore } from "zustand";
import type { BookInfo, ProjectSnapshot, RecentItem } from "../../../shared/ipc";
import type { TrashEntry } from "../../../shared/project-file";
import { isDirtyDoc, pagePaths, type Doc } from "../lib/documents";

// 열린 책의 내용(design.md 5.1, 13.4의 project 상태): 세션, 파일별 편집 중 내용과 디스크 내용, 책 정보, 휴지통.
// 디스크를 바꾸는 일은 commands/가 ProjectStore로 하고, 성공한 결과만 여기에 반영한다.

export type OpenBook = Pick<ProjectSnapshot, "sessionId" | "displayPath" | "opfPath" | "book" | "warnings"> & {
  unreadablePaths?: string[];
};

type ProjectValues = {
  /** 열린 책. 없으면 시작 화면(AC-01-31). */
  open: OpenBook | null;
  docs: Doc[];
  book: BookInfo;
  savedBook: BookInfo;
  savedOrder: string[];
  trash: TrashEntry[];
  recent: RecentItem[];
  /** 열기·저장·휴지통 조작이 진행 중. 그동안 같은 조작을 다시 받지 않는다. */
  busy: boolean;
  /** 마지막 복구본 보관이 실패했는지(AC-01-37). */
  recoveryFailed: boolean;
  /** 편집기 밖에서 내용을 통째로 바꾼 횟수(열기, 복구). 편집기가 내용을 다시 넣는 신호다. */
  revision: number;
  /** 책 설정에서 고른 주석 페이지. null이면 링크로 찾는다(commands/notes). */
  notesPage: string | null;
};

type ProjectActions = {
  load: (open: OpenBook, docs: Doc[], trash: TrashEntry[]) => void;
  close: () => void;
  setDocs: (update: (docs: Doc[]) => Doc[], savedOrder?: string[]) => void;
  setText: (id: string, text: string) => void;
  setBook: (book: BookInfo) => void;
  setSavedBook: (book: BookInfo) => void;
  setTrash: (update: (trash: TrashEntry[]) => TrashEntry[]) => void;
  setRecent: (recent: RecentItem[]) => void;
  setBusy: (busy: boolean) => void;
  setRecoveryFailed: (failed: boolean) => void;
  setNotesPage: (path: string | null) => void;
  /** 편집기 밖에서 docs의 글을 바꿨음을 알린다. */
  bumpRevision: () => void;
};

export type ProjectState = ProjectValues & ProjectActions;

const emptyBook: BookInfo = { title: "", author: "", language: "ko" };

export const sameBook = (a: BookInfo, b: BookInfo) => a.title === b.title && a.author === b.author && a.language === b.language;

export function orderChanged(docs: Doc[], savedOrder: string[]) {
  let index = 0;
  for (const doc of docs) if (doc.role === "body" && doc.id !== savedOrder[index++]) return true;
  return index !== savedOrder.length;
}

export const isDirty = (state: Pick<ProjectValues, "docs" | "book" | "savedBook" | "savedOrder" | "open">) =>
  state.open !== null && (state.docs.some(isDirtyDoc) || !sameBook(state.book, state.savedBook) || orderChanged(state.docs, state.savedOrder));

export function createProjectState() {
  return createStore<ProjectState>()((set) => ({
    open: null,
    docs: [],
    book: emptyBook,
    savedBook: emptyBook,
    savedOrder: [],
    trash: [],
    recent: [],
    busy: false,
    recoveryFailed: false,
    revision: 0,
    notesPage: null,
    load: (open, docs, trash) => {
      const book = { title: open.book.title, author: open.book.author, language: open.book.language };
      set((state) => ({ open, docs, trash, book, savedBook: book, savedOrder: pagePaths(docs), recoveryFailed: false, revision: state.revision + 1 }));
    },
    close: () => set({ open: null, docs: [], trash: [], book: emptyBook, savedBook: emptyBook, savedOrder: [], recoveryFailed: false, notesPage: null }),
    setDocs: (update, savedOrder) => set((state) => ({ docs: update(state.docs), savedOrder: savedOrder ?? state.savedOrder })),
    setText: (id, text) => set((state) => ({ docs: state.docs.map((doc) => (doc.id === id && doc.text !== text ? { ...doc, text } : doc)) })),
    setBook: (book) => set({ book }),
    setSavedBook: (savedBook) => set({ savedBook }),
    setTrash: (update) => set((state) => ({ trash: update(state.trash) })),
    setRecent: (recent) => set({ recent }),
    setBusy: (busy) => set({ busy }),
    setRecoveryFailed: (recoveryFailed) => set({ recoveryFailed }),
    setNotesPage: (notesPage) => set({ notesPage }),
    bumpRevision: () => set((state) => ({ revision: state.revision + 1 })),
  }));
}

export const projectState = createProjectState();

export function useProject<T>(selector: (state: ProjectState) => T): T {
  return useStore(projectState, selector);
}
