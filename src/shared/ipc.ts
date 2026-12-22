// main과 renderer가 주고받는 형식(design.md 4.2, 4.3). 채널 이름, 입력 스키마, 결과와 오류, 주요 타입.
// main은 모든 처리기에서 발신 창 확인 → 아래 입력 스키마 검증 → 크기 한도 확인 → 처리 순서를 따른다(4.1의 5).

import { z } from "zod";
import { EPUB_LIMITS, MAX_SAVE_ITEMS, MAX_TEXT_BYTES, MAX_TITLE } from "./limits";
import type { TrashEntry } from "./project-file";

export const errorCodes = [
  "NOT_A_PROJECT", "OPF_UNREADABLE", "APP_META_UNREADABLE", "NEWER_FORMAT",
  "FOLDER_EXISTS", "FOLDER_MISSING", "NO_PERMISSION", "NO_SPACE", "FILE_LOCKED", "READ_ONLY",
  "PATH_REJECTED", "PATH_TOO_LONG", "NAME_INVALID", "NAME_COLLISION", "NAME_UNDECODABLE",
  "NOT_EPUB", "EPUB_DAMAGED", "EPUB_PROTECTED", "EPUB_LIMIT", "EPUB_UNSUPPORTED_ZIP",
  "CANCELLED", "STALE_SESSION", "TOO_LARGE", "INVALID_REQUEST", "IO_ERROR",
] as const;
export type ErrorCode = (typeof errorCodes)[number];

/** detail에 정해진 키가 반드시 있는 코드와 그 키(4.2). */
export const DETAIL_KEYS = {
  EPUB_LIMIT: ["FILE_SIZE", "ENTRY_COUNT", "TOTAL_SIZE", "ENTRY_SIZE"],
  NAME_COLLISION: ["DUPLICATE", "CASE", "FILE_AND_FOLDER", "APP_DIR"],
} as const;

const limitSchema = z.object({ max: z.number(), actual: z.number().nullable() }).strict();
export const appErrorSchema = z.object({
  code: z.enum(errorCodes),
  path: z.string().optional(),
  paths: z.array(z.string()).optional(),
  detail: z.string().optional(),
  limit: limitSchema.optional(),
}).strict().superRefine((error, context) => {
  const keys = (DETAIL_KEYS as Record<string, readonly string[]>)[error.code];
  if (keys && !keys.includes(error.detail ?? ""))
    context.addIssue({ code: "custom", message: `${error.code}에는 정해진 detail 키가 필요합니다` });
  if (error.limit && error.code !== "EPUB_LIMIT")
    context.addIssue({ code: "custom", message: "limit은 EPUB_LIMIT에서만 씁니다" });
});
export type AppError = z.infer<typeof appErrorSchema>;

export type Result<T> = { ok: true; value: T } | { ok: false; error: AppError };
export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = (code: ErrorCode, extra: Omit<AppError, "code"> = {}): { ok: false; error: AppError } =>
  ({ ok: false, error: { code, ...extra } });

export type FileRole = "body" | "xhtml-other" | "style" | "image" | "unmanaged";
export type FileMark = "nav" | "ncx" | "cover" | "opf" | "obfuscated";
export type FileEntry = {
  path: string;
  role: FileRole;
  displayName: string;
  manifestId: string | null;
  mediaType: string | null;
  inSpine: boolean;
  linear: boolean;
  size: number;
  missing: boolean;
  editable: boolean;
  marks: FileMark[];
};

export type BookInfo = { title: string; author: string; language: string };
export type ProjectWarning = {
  code: "MISSING_FILES" | "MIMETYPE" | "MULTIPLE_ROOTFILES" | "OBFUSCATED_FONTS" | "REMOTE_RESOURCE" | "HREF_OUTSIDE";
  paths?: string[];
};
export type ProjectSnapshot = {
  sessionId: string;
  displayPath: string;
  book: BookInfo & { identifier: string | null; epubVersion: "2" | "3" | "unknown" };
  opfPath: string;
  opfHash: string;
  files: FileEntry[];
  spine: string[];
  trash: TrashEntry[];
  warnings: ProjectWarning[];
  recovery: { updatedAt: string; fileCount: number; changedOutside: string[] } | null;
  /** 책 설정에서 고른 주석 페이지(project.json). 없으면 null. */
  notesPage: string | null;
};
export type RecentItem = { id: string; title: string; displayPath: string; exists: boolean };
export type StagedImage = { stageId: string; suggestedPath: string; displayName: string; mediaType: string; size: number };
export type EpubProgress = { phase: "inspect" | "extract" | "read"; done: number; total: number };

// ---- 채널 입력 스키마 (4.3) ----

const sessionId = z.string().min(1).max(100);
const relPath = z.string().min(1).max(1024);
const token = z.string().min(1).max(100);
const text = z.string().max(MAX_TEXT_BYTES);
const S = { sessionId };
const L = { discardUnsaved: z.boolean() };
const bookInfo = z.object({ title: z.string().max(MAX_TITLE), author: z.string().max(MAX_TITLE), language: z.string().max(100) }).strict();
const displayName = z.string().min(1).max(200);
export const pageDisplayName = z.string().min(1).max(200).refine((name) => name === name.trim() && !/\p{Cc}/u.test(name));
const displayNameChanges = z.array(z.object({ path: relPath, name: pageDisplayName.nullable() }).strict())
  .max(MAX_SAVE_ITEMS).refine((items) => new Set(items.map((item) => item.path)).size === items.length);
const pageOrder = z.array(relPath).min(1).max(EPUB_LIMITS.entryCount).refine((paths) => new Set(paths).size === paths.length);

export const saveRequestSchema = z.object({
  ...S,
  book: bookInfo.optional(),
  /** 탐색기에 표시된 본문 경로의 순서. 새 본문도 포함한다. */
  pageOrder: pageOrder.optional(),
  displayNameChanges: displayNameChanges.optional(),
  writes: z.array(z.object({ path: relPath, text, baseHash: z.string().max(64) }).strict()),
  creates: z.array(z.discriminatedUnion("role", [
    z.object({ path: relPath, role: z.literal("body"), text, displayName: pageDisplayName, insertAfter: relPath.nullable() }).strict(),
    z.object({ path: relPath, role: z.literal("style"), text, displayName, insertAfter: relPath.nullable() }).strict(),
    z.object({ path: relPath, role: z.literal("image"), stageId: token, displayName }).strict(),
  ])),
}).strict().refine((request) => request.writes.length + request.creates.length <= MAX_SAVE_ITEMS, "too many items");
export type SaveRequest = z.infer<typeof saveRequestSchema>;
export type SaveResult = Result<{
  displayNameError?: AppError;
  files: { path: string; status: "written" | "unchanged" | "failed"; hash?: string; error?: AppError }[];
  opf: { status: "written" | "unchanged" | "failed"; hash?: string; error?: AppError };
}>;
export const recoveryStateSchema = z.object({
  displayNameChanges: displayNameChanges.optional(),
  book: bookInfo.nullable(), creates: saveRequestSchema.shape.creates.max(MAX_SAVE_ITEMS), pageOrder: pageOrder.optional(),
}).strict();
export type RecoveryState = z.infer<typeof recoveryStateSchema>;

const empty = z.undefined();
/** 채널 이름 → 입력 스키마. 입력이 없는 채널은 undefined만 받는다. */
export const channelInputs = {
  "app:getState": empty,
  "app:setDirty": z.object({ dirty: z.boolean() }).strict(),
  "app:closeDecision": z.object({ proceed: z.boolean() }).strict(),
  "recent:remove": z.object({ id: z.uuid() }).strict(),
  "project:pickCreateLocation": empty,
  "project:create": z.object({ ...L, title: z.string().max(MAX_TITLE), locationToken: token, folderName: z.string().max(255).optional() }).strict(),
  "project:pickAndOpen": z.object(L).strict(),
  "project:openRecent": z.object({ ...L, id: z.uuid() }).strict(),
  "project:close": z.object(S).strict(),
  // 열린 프로젝트 폴더를 휴지통으로 보낸다(2026-12-11 사용자 요청).
  "project:delete": z.object(S).strict(),
  "project:setNotesPage": z.object({ ...S, path: relPath.nullable() }).strict(),
  "project:save": saveRequestSchema,
  "file:readText": z.object({ ...S, path: relPath }).strict(),
  "file:readBytes": z.object({ ...S, ref: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("file"), path: relPath }).strict(),
    z.object({ kind: z.literal("staged"), stageId: token }).strict(),
  ]) }).strict(),
  "image:pickAndStage": z.object(S).strict(),
  // 새 파일 또는 표시 이름을 바꾼 본문은 현재 화면의 이름도 보관한다.
  "trash:move": z.object({ ...S, path: relPath, text: text.optional(), displayName: displayName.optional() }).strict(),
  "trash:restore": z.object({ ...S, id: z.uuid() }).strict(),
  "trash:purge": z.object({ ...S, ids: z.union([z.array(z.uuid()).max(10000), z.literal("all")]) }).strict(),
  "recovery:put": z.object({ ...S, path: relPath, text: text.nullable() }).strict(),
  "recovery:putState": z.object({ ...S, state: recoveryStateSchema }).strict(),
  "recovery:load": z.object(S).strict(),
  "recovery:discard": z.object(S).strict(),
  "epub:pick": empty,
  "epub:pickLocation": z.object({ epubToken: token }).strict(),
  "epub:open": z.object({ ...L, epubToken: token, locationToken: token.optional(), folderName: z.string().max(255).optional() }).strict(),
  "epub:cancel": empty,
} as const;
export type Channel = keyof typeof channelInputs;

/** main→renderer 이벤트 채널. */
export const eventChannels = { closeRequested: "app:close-requested", epubProgress: "epub:progress" } as const;
