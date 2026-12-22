import type { ProjectSnapshot, Result } from "../../../shared/ipc";
import { NEW_BOOK } from "../../../core/new-book";
import { basename } from "../../../shared/paths";
import { withPageName, orderPages, type Doc, type DocKind } from "../lib/documents";
import { isDirty, projectState } from "../state/project-state";
import { ask } from "../state/prompt-state";
import { reviewDemoState } from "../state/review-demo-state";
import { workbenchState } from "../state/workbench-state";
import { projectStore } from "../store";
import { errorText } from "./errors";
import { saveBook } from "./save";
import { clearRichChecks } from "../lib/xhtml/rich-cache";

// 책을 열고 바꾸는 흐름(design.md 4.4, 5.4, AC-01-24~34). 질문 → 다음 단계 → 성공했을 때만 작업 상태를 바꾼다.

const project = () => projectState.getState();
const workbench = () => workbenchState.getState();

/** 편집 목록에 올리는 역할과 그 종류. 앱이 편집하지 않는 파일(unmanaged)은 올리지 않는다(AC-01-46). */
export const kindOf = (role: string): DocKind | null =>
  role === "image" ? "image" : role === "style" ? "css" : role === "body" || role === "xhtml-other" ? "html" : null;

/** 질문(4.4의 1). 진행해도 되면 discardUnsaved 값을, 멈춰야 하면 null을 돌려준다. */
export async function confirmLeave(action: string): Promise<{ discardUnsaved: boolean } | null> {
  if (!isDirty(project())) return { discardUnsaved: false };
  const answer = await ask({ kind: "unsaved", action });
  if (answer === "cancel") return null;
  if (answer === "discard") return { discardUnsaved: true };
  return (await saveBook()) ? { discardUnsaved: false } : null;
}

/** 열기 결과로 작업 상태를 바꾼다. 실패면 알리고 아무것도 바꾸지 않는다(4.4의 2). */
export async function applyOpened(result: Result<ProjectSnapshot> | null, failure = "책을 열지 못했습니다"): Promise<boolean> {
  if (!result) return false;
  if (!result.ok) {
    workbench().setNotice(`${failure}: ${errorText(result.error)}`);
    return false;
  }
  const snapshot = result.value;
  const store = projectStore();
  const docs: Doc[] = [];
  const unreadable: string[] = [];
  for (const file of snapshot.files) {
    const kind = kindOf(file.role);
    if (!kind || file.missing) continue;
    let text = "";
    if (kind !== "image") {
      if (!file.editable) {
        unreadable.push(file.path);
        continue;
      }
      const read = await store.readText({ sessionId: snapshot.sessionId, path: file.path });
      if (!read.ok) {
        unreadable.push(file.path);
        continue;
      }
      text = read.value.text;
    }
    docs.push({ id: file.path, name: file.displayName, kind, role: file.role, text, saved: text, isNew: false });
  }
  for (const doc of project().docs) if (doc.imageUrl) URL.revokeObjectURL(doc.imageUrl);
  project().load(
    { sessionId: snapshot.sessionId, displayPath: snapshot.displayPath, opfPath: snapshot.opfPath, book: snapshot.book, warnings: snapshot.warnings, unreadablePaths: unreadable },
    docs, snapshot.trash,
  );
  project().setNotesPage(snapshot.notesPage);
  const first = docs.find((doc) => doc.role === "body") ?? docs[0];
  // 처음 여는 파일은 미리보기 탭이다. 다른 파일을 누르면 이 탭이 바뀐다.
  workbench().setTabs(first ? [first.id] : [], first?.id ?? "", first?.id ?? null);
  workbench().setMode("rich");
  reviewDemoState.getState().reset();
  const warnings = snapshot.warnings.length ? ` · 확인할 점 ${snapshot.warnings.length}개` : "";
  workbench().setNotice(`${snapshot.book.title || "제목 없는 책"}을 열었습니다.${warnings}${unreadable.length ? ` · 글로 읽지 못한 파일 ${unreadable.length}개는 편집 목록에서 뺐습니다.` : ""}`);
  void refreshRecent();
  if (snapshot.recovery) await offerRecovery(snapshot.recovery);
  return true;
}

/** 복구 질문(5.4, AC-01-34, 56). 고르기 전에는 프로젝트 폴더를 바꾸지 않는다. */
async function offerRecovery(recovery: NonNullable<ProjectSnapshot["recovery"]>): Promise<void> {
  const store = projectStore();
  for (;;) {
    const answer = await ask({ kind: "recovery", updatedAt: recovery.updatedAt, fileCount: recovery.fileCount, changedOutside: recovery.changedOutside.length });
    const open = project().open;
    if (!open) return;
    if (answer === "discard") {
      if ((await ask({ kind: "discardRecovery" })) === "cancel") continue;
      const discarded = await store.recoveryDiscard({ sessionId: open.sessionId });
      workbench().setNotice(discarded.ok ? "복구본을 버리고 저장된 내용을 열었습니다." : `복구본을 버리지 못했습니다: ${errorText(discarded.error)}`);
      return;
    }
    const loaded = await store.recoveryLoad({ sessionId: open.sessionId });
    if (!loaded.ok) {
      workbench().setNotice(`복구본을 읽지 못했습니다: ${errorText(loaded.error)}`);
      return;
    }
    const { state, texts } = loaded.value;
    const names = new Map(state.displayNameChanges?.map(({ path, name }) => [path, name ?? basename(path)]));
    project().setDocs((docs) => {
      let next = docs.map((doc) => (texts[doc.id] !== undefined && doc.kind !== "image" ? { ...doc, text: texts[doc.id] } : doc));
      for (const create of state.creates) {
        if (next.some((doc) => doc.id === create.path)) continue;
        const kind: DocKind = create.role === "body" ? "html" : create.role === "style" ? "css" : "image";
        const doc: Doc = {
          id: create.path, name: create.displayName, kind, role: create.role, isNew: true, saved: "",
          text: create.role === "image" ? "" : create.text,
          ...(create.role === "image" ? { stageId: create.stageId } : {}),
        };
        next = insertDoc(next, doc, create.role === "image" ? undefined : create.insertAfter ?? undefined);
      }
      next = next.map((doc) => {
        const name = names.get(doc.id);
        if (doc.role !== "body" || name === undefined) return doc;
        names.delete(doc.id);
        return withPageName(doc, name);
      });
      return state.pageOrder ? orderPages(next, state.pageOrder) : next;
    });
    if (state.book) project().setBook(state.book);
    project().bumpRevision();
    workbench().setNotice(names.size ? `복구할 페이지가 없어 표시 이름 ${names.size}개를 건너뛰었습니다.` : "마지막 편집 내용을 복구했습니다. 저장하면 프로젝트 폴더에 반영됩니다.");
    return;
  }
}

/** afterId 뒤에 넣는다. 없으면 같은 역할의 끝(본문은 목차 문서 같은 읽기 순서 밖 XHTML보다 앞), 그것도 없으면 같은 종류의 앞. */
export function insertDoc(docs: Doc[], doc: Doc, afterId?: string): Doc[] {
  const next = [...docs];
  const after = afterId ? next.findIndex((item) => item.id === afterId) : -1;
  const lastOfRole = next.map((item) => item.role).lastIndexOf(doc.role);
  const firstOfKind = next.findIndex((item) => item.kind === doc.kind);
  next.splice(after >= 0 ? after + 1 : lastOfRole >= 0 ? lastOfRole + 1 : firstOfKind >= 0 ? firstOfKind : next.length, 0, doc);
  return next;
}

/** 열린 프로젝트 폴더를 휴지통으로 보내고 처음 화면으로 돌아간다(2026-12-11 사용자 요청). */
export async function deleteCurrentProject(): Promise<void> {
  const { open, book } = project();
  if (!open || project().busy) return;
  const store = projectStore();
  const answer = await ask({ kind: "deleteProject", title: book.title, displayPath: open.displayPath, unsaved: isDirty(project()), browser: store.kind === "browser" });
  if (answer !== "confirm") return;
  const deleted = await busy(() => store.deleteProject({ sessionId: open.sessionId }));
  if (!deleted) return;
  if (!deleted.ok) {
    workbench().setNotice(`프로젝트를 삭제하지 못했습니다: ${errorText(deleted.error)}`);
    return;
  }
  for (const doc of project().docs) if (doc.imageUrl) URL.revokeObjectURL(doc.imageUrl);
  project().close();
  workbench().setTabs([], "", null);
  clearRichChecks();
  await refreshRecent();
  workbench().setNotice(`프로젝트를 ${store.kind === "browser" ? "지웠습니다" : "휴지통으로 보냈습니다"} · ${deleted.value.displayPath}`);
}

export async function refreshRecent(): Promise<void> {
  const state = await projectStore().getState();
  project().setRecent(state.recent);
}

async function busy<T>(task: () => Promise<T>): Promise<T | null> {
  if (project().busy) return null;
  project().setBusy(true);
  try {
    return await task();
  } finally {
    project().setBusy(false);
  }
}

/** 새 책 만들기: 질문을 통과한 뒤 대화상자를 연다(4.4). 결과는 createFromDialog가 처리한다. */
export async function startNewBook(template?: string): Promise<void> {
  const leave = await confirmLeave("새 책을 만들기");
  if (!leave) return;
  pendingDiscard = leave.discardUnsaved;
  const book = project().book;
  workbench().openDialog("new", { title: "", author: book.author, language: book.language });
  if (template) workbench().setDraft({ template });
}
let pendingDiscard = false;

export async function createFromDialog(): Promise<void> {
  await busy(async () => {
    const store = projectStore();
    const location = await store.pickCreateLocation();
    if (!location) return;
    const title = workbench().draft.title.trim() || NEW_BOOK.defaultTitle;
    const result = await store.createProject({ discardUnsaved: pendingDiscard, title, locationToken: location.locationToken });
    if (!result.ok) {
      workbench().setNotice(`새 책을 만들지 못했습니다: ${errorText(result.error)}`);
      return;
    }
    workbench().closeDialog();
    if (await applyOpened(result)) workbench().setNotice(`${title}을 만들었습니다. 위치: ${result.value.displayPath}`);
  });
}

export async function openProjectFolder(): Promise<void> {
  const leave = await confirmLeave("다른 책을 열기");
  if (!leave) return;
  await busy(async () => applyOpened(await projectStore().pickAndOpen(leave)));
}

/** 최근 프로젝트 대화상자를 연다. 목록과 폴더 유무를 새로 받는다(4.3). */
export async function showRecent(): Promise<void> {
  await refreshRecent();
  const book = project().book;
  workbench().openDialog("open", { title: book.title, author: book.author, language: book.language });
}

export async function openRecentItem(id: string): Promise<void> {
  const item = project().recent.find((candidate) => candidate.id === id);
  if (!item) return;
  workbench().closeDialog();
  if (!item.exists) {
    // AC-01-29: 이유를 알리고 목록에서 지울지 묻는다. 열려 있던 책은 그대로.
    const answer = await ask({ kind: "missing", title: item.title, displayPath: item.displayPath });
    if (answer === "remove") project().setRecent(await projectStore().removeRecent({ id }));
    return;
  }
  const leave = await confirmLeave("다른 책을 열기");
  if (!leave) return;
  await busy(async () => applyOpened(await projectStore().openRecent({ ...leave, id })));
}

/** 시작: 최근 목록을 받고 마지막으로 연 책을 연다(AC-01-33). */
export async function startup(): Promise<void> {
  const store = projectStore();
  const state = await store.getState();
  project().setRecent(state.recent);
  if (!state.lastOpenId) return;
  const last = state.recent.find((item) => item.id === state.lastOpenId);
  const result = await store.openRecent({ discardUnsaved: false, id: state.lastOpenId });
  if (!result.ok && result.error.code === "FOLDER_MISSING") {
    workbench().setNotice(`마지막으로 연 책(${last?.title ?? "알 수 없음"})의 폴더를 찾을 수 없어 시작 화면을 보여 줍니다.`);
    return;
  }
  await applyOpened(result, "마지막으로 연 책을 열지 못했습니다");
}

/** Electron의 창 닫기 요청(4.4). */
export async function answerCloseRequest(): Promise<void> {
  const store = projectStore();
  const answer = isDirty(project()) ? await ask({ kind: "unsaved", action: "창을 닫기" }) : "discard";
  if (answer === "cancel") return store.closeDecision({ proceed: false });
  if (answer === "save") return store.closeDecision({ proceed: await saveBook() });
  const open = project().open;
  if (open) await store.recoveryDiscard({ sessionId: open.sessionId }).catch(() => undefined);
  return store.closeDecision({ proceed: true });
}
