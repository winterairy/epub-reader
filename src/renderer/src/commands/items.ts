import { bodyDocument } from "../../../core/new-book";
import { basename, dirname, joinPath, relativeHref } from "../../../shared/paths";
import { pageDisplayName } from "../../../shared/ipc";
import { nameChanged, withPageName, orderPages, pagePaths, uniqueName, type Doc, type DocKind } from "../lib/documents";
import { projectState } from "../state/project-state";
import { workbenchState } from "../state/workbench-state";
import { projectStore } from "../store";
import { errorText } from "./errors";
import { insertDoc, kindOf } from "./open-book";

// 책 탐색기의 항목 동작(design.md 13.4의 item-actions). 추가·복제는 저장 전까지 메모리에만 있고(D-01),
// 휴지통 조작은 디스크에 반영된 뒤에만 화면에 반영한다(5.5, AC-01-41).

const project = () => projectState.getState();
const workbench = () => workbenchState.getState();

function taken(): Set<string> {
  const { docs, trash } = project();
  return new Set([...docs.map((doc) => doc.id), ...trash.map((entry) => entry.originalPath)].map((path) => path.toLowerCase()));
}

/** folder 안에서 `${stem}-001.xhtml`처럼 번호를 붙인 빈 이름. */
function nextPath(folder: string, stem: string, extension: string, width: number, start = 1): string {
  const used = taken();
  for (let number = start; ; number++) {
    const path = joinPath(folder, `${stem}-${String(number).padStart(width, "0")}${extension}`);
    if (!used.has(path.toLowerCase())) return path;
  }
}

function folderFor(kind: "html" | "css"): string {
  const { docs, open } = project();
  const sample = docs.find((doc) => (kind === "html" ? doc.role === "body" : doc.kind === "css"));
  if (sample) return dirname(sample.id);
  return joinPath(dirname(open!.opfPath), kind === "html" ? "text" : "styles");
}

function newBody(name: string, inner: string, path: string): string {
  const { docs, book, open } = project();
  return bodyDocument({
    epubVersion: open?.book.epubVersion === "2" ? "2" : "3",
    title: name,
    language: book.language || "ko",
    stylesheets: docs.filter((doc) => doc.kind === "css").map((doc) => relativeHref(path, doc.id)),
    bodyInner: inner,
  });
}

/** 주석 페이지(caption.xhtml)를 읽기 순서 맨 끝에 새로 만든다. 저장 전까지 메모리에만 있다. 만든 경로를 돌려준다. */
export function addNotesPage(fileName: string): string {
  const { docs } = project();
  const folder = folderFor("html");
  let path = joinPath(folder, fileName);
  if (taken().has(path.toLowerCase())) path = nextPath(folder, fileName.replace(/\.xhtml$/, ""), ".xhtml", 1, 2);
  const after = docs.filter((item) => item.role === "body").at(-1)?.id ?? null;
  const doc: Doc = { id: path, name: "주석", kind: "html", role: "body", isNew: true, saved: "", text: newBody("주석", "<h1>주석</h1>", path) };
  project().setDocs((current) => insertDoc(current, doc, after ?? undefined));
  return path;
}

export function addDocument(kind: DocKind, afterId?: string, duplicate = false): void {
  const { open, docs } = project();
  if (!open) return;
  if (kind === "image" && !duplicate) {
    void importImages();
    return;
  }
  const source = duplicate ? docs.find((doc) => doc.id === afterId && doc.kind === kind) : undefined;
  if (duplicate && !source) return;
  let doc: Doc;
  if (kind === "html") {
    const path = nextPath(folderFor("html"), "chapter", ".xhtml", 3);
    let name: string;
    if (source) name = uniqueName(source.name, docs, true);
    else {
      let number = docs.filter((item) => item.role === "body").length + 1;
      while (docs.some((item) => item.name === `${number}장`)) number++;
      name = `${number}장`;
    }
    doc = { id: path, name, kind, role: "body", isNew: true, saved: "",
      text: source ? source.text : newBody(name, "<h1>새 페이지</h1>\n<p></p>", path) };
  } else if (kind === "css") {
    const path = nextPath(folderFor("css"), "style", ".css", 1, 2);
    let name = source ? uniqueName(source.name, docs, true) : "스타일";
    for (let number = 2; !source && docs.some((item) => item.name === name); number++) name = `스타일 ${number}`;
    doc = { id: path, name, kind, role: "style",
      isNew: true, saved: "", text: source ? source.text : "/* 책 스타일 */\n" };
  } else return;
  const anchor = docs.find((item) => item.id === afterId && item.role === doc.role);
  project().setDocs((current) => insertDoc(current, doc, anchor?.id));
  workbench().openDoc(doc.id);
  if (!duplicate) workbench().setMode("rich");
  workbench().setNotice(`${doc.name} ${duplicate ? "복제" : "추가"} · 저장하면 프로젝트 폴더에 파일이 만들어집니다.`);
}

export function renamePage(target: Doc, name: string) {
  const { open, busy, docs, setDocs } = project();
  if (!open || busy || !docs.includes(target) || target.role !== "body") return false;
  if (!pageDisplayName.safeParse(name).success) return false;
  if (target.name !== name) setDocs((items) => items.map((item) => item === target ? withPageName(item, name) : item));
  return true;
}

export function movePage(id: string, target: string, side: "before" | "after"): void {
  const { open, docs, busy } = project();
  if (!open || busy || id === target) return;
  const paths = pagePaths(docs);
  const from = paths.indexOf(id);
  if (from < 0 || !paths.includes(target)) return;
  paths.splice(from, 1);
  const to = paths.indexOf(target) + (side === "after" ? 1 : 0);
  if (from === to) return;
  paths.splice(to, 0, id);
  project().setDocs(() => orderPages(docs, paths));
  const name = docs.find((doc) => doc.id === id)!.name;
  workbench().setNotice(`${name} · ${paths.length}개 페이지 중 ${to + 1}번째로 이동했습니다. 목차는 그대로 유지됩니다.`);
}

/** 이미지를 골라 저장 대기로 올린다(AC-01-21). 프로젝트 폴더에는 저장할 때 쓴다. */
export async function importImages(): Promise<void> {
  const open = project().open;
  if (!open) return;
  const staged = await projectStore().pickAndStageImages({ sessionId: open.sessionId });
  if (!staged || project().open?.sessionId !== open.sessionId) return;
  if (!staged.ok) {
    workbench().setNotice(`이미지를 추가하지 못했습니다: ${errorText(staged.error)}`);
    return;
  }
  for (const image of staged.value) {
    const doc: Doc = { id: image.suggestedPath, name: image.displayName, kind: "image", role: "image", text: "", saved: "", isNew: true, stageId: image.stageId };
    project().setDocs((docs) => insertDoc(docs, doc));
    void ensureImage(doc.id);
  }
  const last = staged.value.at(-1);
  if (last) workbench().openDoc(last.suggestedPath);
  workbench().setNotice(`이미지 ${staged.value.length}개 추가 · 저장하면 프로젝트 폴더에 복사됩니다.`);
}

/** 이미지를 Blob URL로 읽어 둔다. */
export async function ensureImage(id: string): Promise<void> {
  const open = project().open;
  const doc = project().docs.find((item) => item.id === id);
  if (!open || !doc || doc.kind !== "image" || doc.imageUrl) return;
  const ref = doc.stageId ? { kind: "staged" as const, stageId: doc.stageId } : { kind: "file" as const, path: doc.id };
  const read = await projectStore().readBytes({ sessionId: open.sessionId, ref });
  if (!read.ok || project().open?.sessionId !== open.sessionId) return;
  const url = URL.createObjectURL(new Blob([read.value.bytes.slice().buffer as ArrayBuffer], { type: read.value.mediaType }));
  project().setDocs((docs) => docs.map((item) => (item.id === id && !item.imageUrl ? { ...item, imageUrl: url } : item)));
}

export async function deleteDocument(id: string): Promise<void> {
  const { open, docs, busy } = project();
  const doc = docs.find((item) => item.id === id);
  if (!open || !doc || busy) return;
  project().setBusy(true);
  try {
    const moved = await projectStore().trashMove({
      sessionId: open.sessionId, path: id, ...(doc.kind !== "image" ? { text: doc.text } : {}), ...(doc.isNew || nameChanged(doc) ? { displayName: doc.name } : {}),
    });
    if (!moved.ok) {
      workbench().setNotice(`${doc.name}을 휴지통으로 옮기지 못했습니다: ${errorText(moved.error)}`);
      return;
    }
    const current = project().docs;
    const index = current.findIndex((item) => item.id === id);
    const next = current.filter((item) => item.id !== id);
    if (doc.imageUrl) URL.revokeObjectURL(doc.imageUrl);
    project().setDocs(() => next, project().savedOrder.filter((path) => path !== id));
    project().setTrash((trash) => [...trash, moved.value.entry]);
    const { tabs, activeId: currentId } = workbench();
    const nextTabs = tabs.filter((tab) => tab !== id);
    let activeId = currentId;
    if (id === activeId) {
      const siblings = next.filter((item) => item.role === doc.role);
      const siblingIndex = current.slice(0, index).filter((item) => item.role === doc.role).length;
      activeId = siblings[Math.min(siblingIndex, siblings.length - 1)]?.id ?? nextTabs.at(-1) ?? "";
      if (activeId && !nextTabs.includes(activeId)) nextTabs.push(activeId);
    }
    workbench().setTabs(nextTabs, activeId);
    workbench().setNotice(`${doc.name}을 휴지통으로 옮겼습니다. 휴지통에서 복원할 수 있습니다.`);
  } finally {
    project().setBusy(false);
  }
}

export async function restoreDocument(entryId: string): Promise<void> {
  const { open, trash, busy } = project();
  const entry = trash.find((item) => item.id === entryId);
  if (!open || !entry || busy) return;
  project().setBusy(true);
  try {
    const store = projectStore();
    const restored = await store.trashRestore({ sessionId: open.sessionId, id: entryId });
    const name = entry.displayName ?? basename(entry.originalPath);
    if (!restored.ok) {
      workbench().setNotice(`${name}을 복원하지 못했습니다: ${errorText(restored.error)}`);
      return;
    }
    const { file, spineIndex } = restored.value;
    const kind = kindOf(file.role);
    project().setTrash((items) => items.filter((item) => item.id !== entryId));
    if (!kind) return;
    let text = "";
    if (kind !== "image") {
      const read = await store.readText({ sessionId: open.sessionId, path: file.path });
      text = read.ok ? read.value.text : "";
    }
    const doc: Doc = { id: file.path, name: file.displayName, kind, role: file.role, text, saved: text, isNew: false };
    if (file.role === "body" && spineIndex !== null) {
      // 저장한 순서에서는 복원된 위치에, 편집 중인 순서에서는 같은 앞 페이지 뒤에 넣는다.
      const saved = [...project().savedOrder];
      const previous = saved[spineIndex - 1];
      saved.splice(spineIndex, 0, file.path);
      project().setDocs((docs) => {
        if (previous) return insertDoc(docs, doc, previous);
        // 맨 앞에 추가해 둔 미저장 페이지는 복원 뒤에도 앞에 둔다.
        const first = docs.findIndex((item) => item.role === "body" && !item.isNew);
        if (first < 0) return insertDoc(docs, doc);
        return [...docs.slice(0, first), doc, ...docs.slice(first)];
      }, saved);
    } else project().setDocs((docs) => insertDoc(docs, doc));
    workbench().openDoc(file.path);
    workbench().setNotice(file.path === entry.originalPath ? `${name} 복원` : `${name} 복원 · 같은 이름의 파일이 있어 ${basename(file.path)}(으)로 복원했습니다.`);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.sidebar [aria-current="page"]')?.focus());
  } finally {
    project().setBusy(false);
  }
}

export async function purgeTrash(entryId?: string): Promise<void> {
  const { open, busy } = project();
  if (!open || busy) return;
  project().setBusy(true);
  try {
    const purged = await projectStore().trashPurge({ sessionId: open.sessionId, ids: entryId ? [entryId] : "all" });
    if (!purged.ok) {
      workbench().setNotice(`영구 삭제하지 못했습니다: ${errorText(purged.error)}`);
      return;
    }
    const removed = new Set(purged.value.removed);
    project().setTrash((trash) => trash.filter((item) => !removed.has(item.id)));
    workbench().setNotice(entryId ? "휴지통 항목을 영구 삭제했습니다." : "휴지통을 비웠습니다.");
  } finally {
    project().setBusy(false);
  }
}
