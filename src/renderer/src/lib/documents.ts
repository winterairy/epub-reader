import type { FileRole } from "../../../shared/ipc";

// 작업 중인 파일 하나(design.md 5.1의 "편집 중 내용"). id는 프로젝트 기준 경로다.
export type DocKind = "html" | "css" | "image";
export type Doc = {
  id: string;
  /** 표시 이름(3.4). */
  name: string;
  /** 이름을 편집한 경우의 저장 기준. */
  savedName?: string;
  kind: DocKind;
  role: FileRole;
  /** 편집 중 내용. 이미지는 빈 글. */
  text: string;
  /** 디스크에서 읽은 그대로의 글. 새 파일이면 빈 글. */
  saved: string;
  /** 아직 저장하지 않은 새 파일. */
  isNew: boolean;
  /** 저장 대기 중인 이미지. */
  stageId?: string;
  /** 이미지를 보여 줄 Blob URL. 필요할 때 읽는다. */
  imageUrl?: string;
};

export const nameChanged = (doc: Doc) => doc.savedName !== undefined && doc.savedName !== doc.name;
export const isDirtyDoc = (doc: Doc) => doc.isNew || doc.text !== doc.saved || nameChanged(doc);

export function withPageName(doc: Doc, name: string): Doc {
  if (doc.role !== "body" || doc.name === name) return doc;
  return { ...doc, name, savedName: doc.isNew ? undefined : doc.savedName ?? doc.name };
}

export const pagePaths = (docs: Doc[]) => docs.filter((doc) => doc.role === "body").map((doc) => doc.id);

/** 복구본과 현재 책 양쪽에 있는 본문만 재배치한다. 나머지 파일은 자리를 지킨다. */
export function orderPages(docs: Doc[], paths: string[]): Doc[] {
  const pages = new Map(docs.filter((doc) => doc.role === "body").map((doc) => [doc.id, doc]));
  const ordered = paths.filter((path) => pages.has(path));
  const selected = new Set(ordered);
  let index = 0;
  return docs.map((doc) => selected.has(doc.id) ? pages.get(ordered[index++])! : doc);
}

/** 1단계에서 휴지통으로 옮길 수 있는 역할(5.5, AC-01-55). */
export const canDelete = (doc: Doc) => doc.role === "body" || doc.role === "style" || doc.role === "image";

/** 같은 표시 이름을 가진 페이지도 링크와 주석 설정에서 경로로 구분한다. */
export function pageOptions(docs: Doc[]) {
  const pages = docs.filter((doc) => doc.role === "body");
  const counts = new Map<string, number>();
  for (const page of pages) counts.set(page.name, (counts.get(page.name) ?? 0) + 1);
  return pages.map(({ id, name }) => ({ value: id, label: counts.get(name)! > 1 ? `${name} · ${id}` : name }));
}

export function uniqueName(name: string, docs: Doc[], duplicate = false): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const used = new Set(docs.map((doc) => doc.name));
  for (let i = 1; ; i++) {
    const suffix = (duplicate ? " 복사본" : "") + (i === 1 ? "" : duplicate ? ` ${i}` : String(i));
    const ext = extension.length + suffix.length < 200 ? extension : "";
    const prefix = (ext ? stem : name).slice(0, 200 - suffix.length - ext.length).replace(/[\uD800-\uDBFF]$/, "");
    const candidate = `${prefix}${suffix}${ext}`;
    if (!used.has(candidate)) return candidate;
  }
}
