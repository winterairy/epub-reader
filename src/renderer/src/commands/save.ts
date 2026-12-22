import type { SaveRequest } from "../../../shared/ipc";
import { basename } from "../../../shared/paths";
import { nameChanged, pagePaths } from "../lib/documents";
import { parseXhtml } from "../lib/xhtml/check";
import { isDirty, orderChanged, projectState, sameBook } from "../state/project-state";
import { workbenchState } from "../state/workbench-state";
import { projectStore } from "../store";
import { errorText } from "./errors";

// 저장(design.md 5.2, AC-01-15~20). 바뀐 것만 보내고, 결과가 written·unchanged인 파일만 저장된 것으로 바꾼다.

const project = () => projectState.getState();
const workbench = () => workbenchState.getState();

/** 열린 책의 미저장 변경으로 저장 요청을 만든다. 바뀐 것이 없으면 null. */
export function buildSaveRequest(): SaveRequest | null {
  const { open, docs, book, savedBook, savedOrder } = project();
  if (!open) return null;
  const writes = docs.filter((doc) => !doc.isNew && doc.kind !== "image" && doc.text !== doc.saved)
    .map((doc) => ({ path: doc.id, text: doc.text, baseHash: "" }));
  const pageOrder = orderChanged(docs, savedOrder) ? pagePaths(docs) : undefined;
  const creates: SaveRequest["creates"] = docs.filter((doc) => doc.isNew).map((doc) =>
    doc.kind === "image"
      ? { path: doc.id, role: "image" as const, stageId: doc.stageId!, displayName: doc.name }
      : { path: doc.id, role: doc.kind === "css" ? ("style" as const) : ("body" as const), text: doc.text, displayName: doc.name,
          insertAfter: pageOrder?.[pageOrder.indexOf(doc.id) - 1] ?? null });
  const displayNameChanges = docs.filter((doc) => !doc.isNew && nameChanged(doc))
    .map((doc) => ({ path: doc.id, name: doc.name === basename(doc.id) ? null : doc.name }));
  const bookChanged = !sameBook(book, savedBook);
  if (!writes.length && !creates.length && !bookChanged && !pageOrder && !displayNameChanges.length) return null;
  return { sessionId: open.sessionId, ...(bookChanged ? { book } : {}), pageOrder, writes, creates, displayNameChanges: displayNameChanges.length ? displayNameChanges : undefined };
}

/** 저장한다. 전부 성공하면 true. 열린 책이 없거나 바뀐 것이 없으면 아무것도 하지 않고 true(AC-01-17, 32). */
export async function saveBook(): Promise<boolean> {
  const { open, busy } = project();
  if (!open) return true;
  if (busy) return false;
  const request = buildSaveRequest();
  if (!request) {
    workbench().setNotice("저장할 변경이 없습니다.");
    return true;
  }
  project().setBusy(true);
  try {
    const result = await projectStore().save(request);
    if (project().open?.sessionId !== request.sessionId) return false;
    if (!result.ok) {
      workbench().setNotice(`저장하지 못했습니다: ${errorText(result.error)}`);
      return false;
    }
    const { files, opf, displayNameError } = result.value;
    const names = new Map(request.displayNameChanges?.map(({ path, name }) => [path, name ?? basename(path)]));
    const opfSaved = opf.status !== "failed";
    const saved = new Set(files.filter((file) => file.status !== "failed").map((file) => file.path));
    const sent = new Map([...request.writes, ...request.creates].map((item) => [item.path, "text" in item ? item.text : ""]));
    const createPaths = new Set(request.creates.map((create) => create.path));
    // 새 파일은 OPF까지 써야 저장된 것이다. 실패하면 다음 저장에서 다시 보낸다(5.2의 6).
    project().setDocs((docs) => docs.map((doc) => {
      const name = names.get(doc.id);
      if (name !== undefined && opfSaved && !displayNameError) doc = { ...doc, savedName: name };
      if (!saved.has(doc.id)) return doc;
      if (createPaths.has(doc.id)) return opfSaved ? { ...doc, isNew: false, saved: sent.get(doc.id) ?? doc.text,
        savedName: displayNameError && doc.role === "body" ? basename(doc.id) : undefined } : doc;
      return { ...doc, saved: sent.get(doc.id) ?? doc.saved };
    }), opfSaved ? request.pageOrder : undefined);
    if (request.book && opfSaved) project().setSavedBook(request.book);
    const failed = files.filter((file) => file.status === "failed");
    if (failed.length || !opfSaved) {
      const first = failed[0]?.error ?? opf.error;
      const names = failed.map((file) => project().docs.find((doc) => doc.id === file.path)?.name ?? file.path);
      workbench().setNotice(`일부를 저장하지 못했습니다${names.length ? `(${names.join(", ")})` : "(책 정보 파일)"}: ${first ? errorText(first) : ""} 저장하지 못한 항목은 미저장으로 남았습니다.`);
      return false;
    }
    if (displayNameError) {
      workbench().setNotice(isDirty(project()) ? "페이지 이름을 저장하지 못했습니다. Ctrl+S로 다시 시도하세요." : "표시 이름을 저장하지 못했습니다. 파일은 저장됐습니다.");
      return false;
    }
    const remaining = isDirty(project());
    // 문법 오류가 있어도 입력한 그대로 저장한다(AC-04-21, A-14). 저장했다는 것과 함께 오류가 남았음을 알린다.
    const broken = [...sent].filter(([path, text]) => /\.x?html?$/i.test(path) && "error" in parseXhtml(text))
      .map(([path]) => project().docs.find((doc) => doc.id === path)?.name ?? path);
    const warning = broken.length ? ` · XHTML 문법 오류가 있는 채로 저장한 파일: ${broken.join(", ")}` : "";
    workbench().setNotice(remaining ? `저장했습니다. 저장하는 동안 바뀐 내용은 미저장으로 남았습니다.${warning}` : `저장했습니다 · ${open.displayPath}${warning}`);
    return true;
  } finally {
    project().setBusy(false);
  }
}
