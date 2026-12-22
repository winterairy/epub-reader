// 열린 책 하나에 대한 작업(design.md 5.2 저장, 5.5 휴지통, 4.3의 file:* 채널).
// 모든 조작은 디스크의 현재 OPF·project.json을 다시 읽고 시작한다(휴지통 조작이 저장과 따로 디스크를 바꾸므로).

import { FsError, type FsPort } from "./fs-port";
import { readOpf, type OpfModel } from "./opf";
import {
  addManifestItem, addSpineRef, itemrefXml, itemXml, readItemXml, removeManifestItem, reorderSpine, setBookInfo, uniqueId, verifyOpf,
} from "./opf-edit";
import { openProject, type OpenedProject } from "./project";
import { liveToken, mergeOrder, replaceToken, restorePlace, storedOrder, trashToken } from "./trash-order";
import { fail, ok, pageDisplayName, type AppError, type FileEntry, type Result, type SaveRequest, type SaveResult, type StagedImage } from "../shared/ipc";
import { MAX_IMAGE_BATCH_BYTES, MAX_IMAGE_BYTES, MAX_READ_BYTES, MAX_SAVE_BYTES } from "../shared/limits";
import { APP_DIR, basename, checkComponent, checkRelPath, dirname, findCollision, isAppPath, joinPath, relativeHref } from "../shared/paths";
import { emptyProjectFile, PROJECT_FILE_PATH, readProjectFile, writeProjectFile, type ProjectFile, type TrashEntry } from "../shared/project-file";
import { decodeText, encodeText, sha256 } from "../shared/text-codec";

const XHTML = "application/xhtml+xml";
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp",
};
export const IMAGE_FOLDER = "images";

type Staged = { bytes: Uint8Array; mediaType: string; displayName: string; suggestedPath: string };

/** spine 순서대로 늘어놓은 프로젝트 기준 경로. */
const spinePaths = (opf: OpfModel): string[] => {
  const byId = new Map(opf.manifest.map((item) => [item.id, item.path]));
  return opf.spine.map((ref) => byId.get(ref.idref)).filter((path): path is string => Boolean(path));
};
const trashIds = (file: ProjectFile) => new Set(file.trash.map((entry) => entry.id));
const visiblePages = (files: FileEntry[]) => files.filter((file) => file.role === "body" && file.editable).map((file) => file.path);

const bytesEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, index) => value === b[index]);
const asError = (error: unknown): AppError => {
  if (error instanceof FsError) return error.toAppError();
  throw error;
};

/** 같은 폴더의 다른 파일과 겹치지 않는 이름. 겹치면 `이름-2.확장자`처럼 번호를 붙인다. */
export function freePath(path: string, taken: Set<string>): string {
  const folder = dirname(path);
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let candidate = path;
  for (let number = 2; taken.has(candidate.toLowerCase()); number++) candidate = joinPath(folder, `${stem}-${number}${extension}`);
  return candidate;
}

/** 사용자가 고른 이미지 이름에서 영문·숫자로 된 안전한 파일 이름을 만든다(3.4). */
export function safeImageName(name: string, mediaType: string): string {
  const extension = Object.entries(IMAGE_TYPES).find(([, type]) => type === mediaType)?.[0] ?? "img";
  const dot = name.lastIndexOf(".");
  const stem = (dot > 0 ? name.slice(0, dot) : name).normalize("NFKD").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  const candidate = `${(stem || "image").slice(0, 60)}.${extension}`;
  return checkComponent(candidate) ? `image.${extension}` : candidate;
}

/** 이미지 바이트의 앞부분으로 형식을 확인한다. 확장자는 믿지 않는다. */
export function sniffImage(bytes: Uint8Array): string | null {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  const ascii = (offset: number, text: string) => [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF8")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(4, "ftypavif") || ascii(4, "ftypavis")) return "image/avif";
  if (ascii(0, "BM")) return "image/bmp";
  return null;
}

export class ProjectSession {
  private staged = new Map<string, Staged>();
  /** 휴지통·저장이 겹치지 않게 한 줄로 세운다. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly fs: FsPort, private opened: OpenedProject, private createdBy: string) {}

  get model() {
    return this.opened.model;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private check(path: string): AppError | null {
    const problem = checkRelPath(path, this.fs.rootLength);
    if (problem) return { code: problem.code, path, detail: problem.detail };
    if (isAppPath(path)) return { code: "PATH_REJECTED", path };
    return null;
  }

  /** 디스크의 지금 OPF와 project.json. */
  private async current(): Promise<{ opfText: string; opf: OpfModel; projectFile: ProjectFile | null; projectText: string | null }> {
    const opfPath = this.opened.model.opfPath;
    const opfText = decodeText(await this.fs.readBytes(opfPath))?.text;
    const opf = opfText === undefined ? null : readOpf(opfText, opfPath);
    if (opfText === undefined || !opf) throw new FsError("OPF_UNREADABLE", opfPath);
    const stat = await this.fs.stat(PROJECT_FILE_PATH);
    if (stat?.kind !== "file") return { opfText, opf, projectFile: null, projectText: null };
    const projectText = new TextDecoder().decode(await this.fs.readBytes(PROJECT_FILE_PATH));
    const parsed = readProjectFile(projectText);
    if (!parsed.ok) throw new FsError(parsed.code, PROJECT_FILE_PATH);
    return { opfText, opf, projectFile: parsed.value, projectText };
  }

  private async writeProject(file: ProjectFile, existed: boolean): Promise<void> {
    const bytes = encodeText(writeProjectFile(file));
    if (existed) await this.fs.replace(PROJECT_FILE_PATH, bytes);
    else await this.fs.writeNew(PROJECT_FILE_PATH, bytes);
  }

  private newProjectFile(): ProjectFile {
    return emptyProjectFile({ kind: "folder" }, this.createdBy);
  }

  /** 열기 결과를 다시 만든다(휴지통 조작·저장 뒤의 파일 목록). */
  async reload(): Promise<Result<OpenedProject>> {
    const opened = await openProject(this.fs);
    if (opened.ok) this.opened = opened.value;
    return opened;
  }

  async readText(path: string): Promise<Result<{ text: string; hash: string; encoding: string; bom: boolean; eol: "\n" | "\r\n" }>> {
    const problem = this.check(path);
    if (problem) return { ok: false, error: problem };
    try {
      const stat = await this.fs.stat(path);
      if (stat?.kind !== "file") return fail("IO_ERROR", { path, detail: "ENOENT" });
      if (stat.size > MAX_READ_BYTES) return fail("TOO_LARGE", { path });
      const bytes = await this.fs.readBytes(path);
      const decoded = decodeText(bytes);
      if (!decoded) return fail("NAME_UNDECODABLE", { path });
      return ok({ ...decoded, hash: await sha256(bytes) });
    } catch (error) {
      return { ok: false, error: asError(error) };
    }
  }

  async readBytes(ref: { kind: "file"; path: string } | { kind: "staged"; stageId: string }): Promise<Result<{ bytes: Uint8Array; mediaType: string }>> {
    if (ref.kind === "staged") {
      const staged = this.staged.get(ref.stageId);
      return staged ? ok({ bytes: staged.bytes, mediaType: staged.mediaType }) : fail("INVALID_REQUEST");
    }
    const problem = this.check(ref.path);
    if (problem) return { ok: false, error: problem };
    const entry = this.opened.model.files.find((file) => file.path === ref.path);
    if (entry?.role !== "image") return fail("INVALID_REQUEST", { path: ref.path });
    try {
      const stat = await this.fs.stat(ref.path);
      if (stat?.kind !== "file") return fail("IO_ERROR", { path: ref.path, detail: "ENOENT" });
      if (stat.size > MAX_READ_BYTES) return fail("TOO_LARGE", { path: ref.path });
      return ok({ bytes: await this.fs.readBytes(ref.path), mediaType: entry.mediaType ?? "application/octet-stream" });
    } catch (error) {
      return { ok: false, error: asError(error) };
    }
  }

  /** 고른 이미지를 저장 전까지 보관한다(AC-01-21). 이름은 폴더 안 다른 파일·보관 중인 이미지와 겹치지 않게 정한다. */
  async stageImages(files: { name: string; bytes: Uint8Array }[], restore?: { stageId: string; suggestedPath: string; displayName: string }[]):
    Promise<Result<StagedImage[]>> {
    if (files.some((file) => file.bytes.length > MAX_IMAGE_BYTES) || files.reduce((total, file) => total + file.bytes.length, 0) > MAX_IMAGE_BATCH_BYTES)
      return fail("TOO_LARGE");
    const types = files.map((file) => sniffImage(file.bytes));
    const bad = files.filter((_, index) => !types[index]).map((file) => file.name);
    if (bad.length) return fail("INVALID_REQUEST", { paths: bad, detail: "IMAGE_TYPE" });
    const taken = new Set([
      ...(await this.fs.listFiles()).map((file) => file.path.toLowerCase()),
      ...[...this.staged.values()].map((item) => item.suggestedPath.toLowerCase()),
    ]);
    const folder = joinPath(dirname(this.opened.model.opfPath), IMAGE_FOLDER);
    return ok(files.map((file, index) => {
      const mediaType = types[index]!;
      const previous = restore?.[index];
      const stageId = previous?.stageId ?? crypto.randomUUID();
      const suggestedPath = previous?.suggestedPath ?? freePath(joinPath(folder, safeImageName(file.name, mediaType)), taken);
      taken.add(suggestedPath.toLowerCase());
      const displayName = previous?.displayName ?? (file.name.slice(0, 200) || basename(suggestedPath));
      this.staged.set(stageId, { bytes: file.bytes, mediaType, displayName, suggestedPath });
      return { stageId, suggestedPath, displayName, mediaType, size: file.bytes.length };
    }));
  }

  stagedBytes(stageId: string): Uint8Array | null {
    return this.staged.get(stageId)?.bytes ?? null;
  }

  save(request: SaveRequest): Promise<SaveResult> {
    return this.serial(() => this.saveNow(request));
  }

  private async saveNow(request: SaveRequest): Promise<SaveResult> {
    const files: Extract<SaveResult, { ok: true }>["value"]["files"] = [];
    const names = request.displayNameChanges ?? [];
    if (!names.length && !request.book && !request.pageOrder && !request.writes.length && !request.creates.length) return ok({ files, opf: { status: "unchanged" } });
    const opfPath = this.opened.model.opfPath;

    // 2. 사전 검사: 디스크를 바꾸기 전에 전부.
    let current: Awaited<ReturnType<ProjectSession["current"]>>;
    let listed: Map<string, string>;
    try {
      current = await this.current();
      listed = new Map((await this.fs.listFiles()).map((file) => [file.path.toLowerCase(), file.path]));
    } catch (error) {
      return { ok: false, error: asError(error) };
    }
    if (names.length) {
      const pages = new Set(visiblePages(this.model.files));
      for (const { path, name } of names) {
        if (!pages.delete(path) || !listed.has(path.toLowerCase()) || (name !== null && !pageDisplayName.safeParse(name).success))
          return fail("INVALID_REQUEST", { path, detail: "DISPLAY_NAME" });
      }
    }
    const all = [...request.writes.map((write) => write.path), ...request.creates.map((create) => create.path)];
    for (const path of all) {
      const problem = this.check(path);
      if (problem) return { ok: false, error: problem };
      if (path === opfPath) return fail("INVALID_REQUEST", { path });
    }
    const collision = findCollision(all);
    if (collision) return fail("NAME_COLLISION", { paths: collision.paths, detail: collision.kind });
    let total = 0;
    const payloads = new Map<string, Uint8Array>();
    for (const write of request.writes) {
      const stat = await this.fs.stat(write.path).catch(() => null);
      if (stat?.kind !== "file") return fail("IO_ERROR", { path: write.path, detail: "ENOENT" });
      const existing = await this.fs.readBytes(write.path);
      const decoded = decodeText(existing);
      payloads.set(write.path, encodeText(write.text, decoded?.encoding, decoded?.bom));
    }
    for (const create of request.creates) {
      const bytes = create.role === "image" ? this.staged.get(create.stageId)?.bytes : encodeText(create.text);
      if (!bytes) return fail("INVALID_REQUEST", { path: create.path, detail: "STAGE" });
      const existing = listed.get(create.path.toLowerCase());
      if (existing) {
        // 6: 새 파일은 썼는데 OPF에서 실패한 경우의 재시도는 바이트가 같으면 성공으로 본다.
        const same = existing === create.path && bytesEqual(await this.fs.readBytes(existing), bytes);
        if (!same) return fail("NAME_COLLISION", { path: create.path, detail: "DUPLICATE" });
      }
      payloads.set(create.path, bytes);
    }
    for (const bytes of payloads.values()) total += bytes.length;
    if (total > MAX_SAVE_BYTES) return fail("TOO_LARGE");

    // 새 OPF 글 만들기와 검증(3.1).
    let opfText = current.opfText;
    const book = request.book && {
      title: request.book.title.trim(), author: request.book.author.trim(), language: request.book.language.trim(),
    };
    if (book) {
      const changed = setBookInfo(opfText, book);
      if (changed === null) return fail("OPF_UNREADABLE", { path: opfPath });
      opfText = changed;
    }
    const manifest = current.opf.manifest.map((item) => ({ id: item.id, path: item.path }));
    let spine = current.opf.spine.map((ref) => ref.idref);
    const byPath = new Map(current.opf.manifest.filter((item) => item.path).map((item) => [item.path!, item.id]));
    const reserved = new Set<string>();
    for (const create of request.creates) {
      if (byPath.has(create.path)) continue;
      const mediaType = create.role === "body" ? XHTML : create.role === "style" ? "text/css" : this.staged.get(create.stageId)!.mediaType;
      const stem = basename(create.path).replace(/\.[^.]+$/, "");
      const id = uniqueId(opfText, stem, reserved);
      reserved.add(id);
      const added = addManifestItem(opfText, itemXml(id, relativeHref(opfPath, create.path), mediaType));
      if (added === null) return fail("OPF_UNREADABLE", { path: opfPath });
      opfText = added;
      manifest.push({ id, path: create.path });
      byPath.set(create.path, id);
      if (create.role === "body") {
        const afterId = create.insertAfter === null ? null : byPath.get(create.insertAfter);
        const place = create.insertAfter === null ? { afterIdref: null } : afterId ? { afterIdref: afterId } : {};
        const inserted = addSpineRef(opfText, itemrefXml(id), place);
        if (!inserted) return fail("OPF_UNREADABLE", { path: opfPath });
        opfText = inserted.text;
        spine.splice(inserted.index, 0, id);
      }
    }
    if (request.pageOrder) {
      const pages = new Set(visiblePages(this.model.files));
      for (const create of request.creates) if (create.role === "body") pages.add(create.path);
      if (request.pageOrder.length !== pages.size || request.pageOrder.some((path) => !pages.delete(path)))
        return fail("INVALID_REQUEST", { path: opfPath, detail: "PAGE_ORDER" });
      const ordered = reorderSpine(opfText, opfPath, request.pageOrder);
      if (!ordered) return fail("OPF_UNREADABLE", { path: opfPath, detail: "PAGE_ORDER" });
      opfText = ordered.text;
      spine = ordered.spine;
    }
    if (!verifyOpf(opfText, opfPath, { book, manifest, spine })) return fail("OPF_UNREADABLE", { path: opfPath, detail: "VERIFY" });

    // 3~5. 새 파일 → 고친 파일 → OPF → project.json. 실패하면 거기서 멈춘다.
    const failed = (path: string, error: unknown) => {
      files.push({ path, status: "failed", error: asError(error) });
    };
    let stopped = false;
    for (const create of request.creates) {
      const bytes = payloads.get(create.path)!;
      try {
        if (listed.has(create.path.toLowerCase())) files.push({ path: create.path, status: "unchanged", hash: await sha256(bytes) });
        else {
          await this.fs.writeNew(create.path, bytes);
          files.push({ path: create.path, status: "written", hash: await sha256(bytes) });
        }
      } catch (error) {
        failed(create.path, error);
        stopped = true;
        break;
      }
    }
    if (!stopped)
      for (const write of request.writes) {
        const bytes = payloads.get(write.path)!;
        try {
          const disk = await this.fs.readBytes(write.path);
          if (bytesEqual(disk, bytes)) files.push({ path: write.path, status: "unchanged", hash: await sha256(bytes) });
          else {
            await this.fs.replace(write.path, bytes);
            files.push({ path: write.path, status: "written", hash: await sha256(bytes) });
          }
        } catch (error) {
          failed(write.path, error);
          stopped = true;
          break;
        }
      }
    let opf: Extract<SaveResult, { ok: true }>["value"]["opf"];
    if (stopped) opf = { status: "failed", error: { code: "CANCELLED", path: opfPath } };
    else if (opfText === current.opfText) opf = { status: "unchanged", hash: await sha256(encodeText(opfText)) };
    else {
      const decoded = decodeText(await this.fs.readBytes(opfPath));
      const bytes = encodeText(opfText, decoded?.encoding, decoded?.bom);
      try {
        await this.fs.replace(opfPath, bytes);
        opf = { status: "written", hash: await sha256(bytes) };
      } catch (error) {
        opf = { status: "failed", error: asError(error) };
        stopped = true;
      }
    }
    // 파일과 OPF가 이미 저장됐으면 표시 이름 실패만 별도로 돌려준다.
    let displayNameError: AppError | undefined;
    const named = request.creates.filter((create) => files.some((file) => file.path === create.path && file.status !== "failed"));
    if (!stopped && (named.length || names.length)) {
      const projectFile = current.projectFile ?? this.newProjectFile();
      const displayNames = { ...projectFile.displayNames };
      for (const create of named) {
        if (create.role === "body" && create.displayName === basename(create.path)) delete displayNames[create.path];
        else displayNames[create.path] = create.displayName;
      }
      for (const { path, name } of names) {
        if (name === null || name === basename(path)) delete displayNames[path];
        else displayNames[path] = name;
      }
      try {
        await this.writeProject({ ...projectFile, displayNames, trash: this.liveTrash(projectFile, opfText) }, current.projectFile !== null);
      } catch (error) {
        displayNameError = asError(error);
      }
    }
    for (const create of request.creates) if (create.role === "image" && files.some((file) => file.path === create.path && file.status !== "failed"))
      this.staged.delete(create.stageId);
    await this.reload();
    return ok({ files, opf, displayNameError });
  }

  /** 5.5: 끝나지 않은 삭제(원래 파일이 아직 OPF에 있는 휴지통 항목)는 project.json을 쓸 때 정리한다. */
  private liveTrash(projectFile: ProjectFile, opfText: string): TrashEntry[] {
    const opf = readOpf(opfText, this.opened.model.opfPath);
    const inManifest = new Set(opf?.manifest.map((item) => item.path) ?? []);
    const present = new Set(this.opened.model.files.filter((file) => !file.missing).map((file) => file.path));
    return projectFile.trash.filter((entry) => !(inManifest.has(entry.originalPath) && present.has(entry.originalPath)));
  }

  // ---- 휴지통(5.5). 저장을 기다리지 않고 바로 디스크에 반영한다. ----

  trashMove(path: string, text: string | undefined, displayName?: string): Promise<Result<{ entry: TrashEntry; opfHash: string }>> {
    return this.serial(() => this.trashMoveNow(path, text, displayName));
  }

  private async trashMoveNow(path: string, text: string | undefined, newName?: string): Promise<Result<{ entry: TrashEntry; opfHash: string }>> {
    const problem = this.check(path);
    if (problem) return { ok: false, error: problem };
    const opfPath = this.opened.model.opfPath;
    let current: Awaited<ReturnType<ProjectSession["current"]>>;
    try {
      current = await this.current();
    } catch (error) {
      return { ok: false, error: asError(error) };
    }
    const item = current.opf.manifest.find((candidate) => candidate.path === path);
    const stat = await this.fs.stat(path).catch(() => null);
    const staged = [...this.staged.entries()].find(([, value]) => value.suggestedPath === path);
    let role: TrashEntry["role"];
    let bytes: Uint8Array;
    let unsaved = false;
    if (item && stat?.kind === "file") {
      const entry = this.opened.model.files.find((file) => file.path === path);
      if (!entry || !["body", "style", "image"].includes(entry.role)) return fail("INVALID_REQUEST", { path });
      role = entry.role as TrashEntry["role"];
      const disk = await this.fs.readBytes(path);
      const decoded = decodeText(disk);
      bytes = text !== undefined && role !== "image" ? encodeText(text, decoded?.encoding, decoded?.bom) : disk;
    } else if (!item && !stat) {
      // 아직 저장하지 않은 새 파일: 휴지통에 쓰고 project.json에만 넣는다.
      unsaved = true;
      if (staged) {
        role = "image";
        bytes = staged[1].bytes;
      } else if (text !== undefined && /\.(xhtml|css)$/i.test(path)) {
        role = path.toLowerCase().endsWith(".css") ? "style" : "body";
        bytes = encodeText(text);
      } else return fail("INVALID_REQUEST", { path });
    } else return fail("INVALID_REQUEST", { path });

    const removed = unsaved ? null : removeManifestItem(current.opfText, item!.id);
    if (!unsaved && !removed) return fail("OPF_UNREADABLE", { path: opfPath });
    const projectFile = current.projectFile ?? this.newProjectFile();
    const id = crypto.randomUUID();
    const storedName = basename(path);
    const entry: TrashEntry = {
      id, originalPath: path, role,
      displayName: newName ?? (unsaved ? staged?.[1].displayName : projectFile.displayNames[path]) ?? null,
      deletedAt: new Date().toISOString(),
      storedName, size: bytes.length,
      manifest: removed ? { itemXml: removed.itemXml } : null,
      spine: removed?.spine ?? null,
    };
    if (removed) {
      const manifest = current.opf.manifest.filter((candidate) => candidate.id !== item!.id).map((candidate) => ({ id: candidate.id, path: candidate.path }));
      const spine = current.opf.spine.map((ref) => ref.idref).filter((idref) => idref !== item!.id);
      if (!verifyOpf(removed.text, opfPath, { manifest, spine })) return fail("OPF_UNREADABLE", { path: opfPath, detail: "VERIFY" });
    }
    const trashDir = `${APP_DIR}/trash/${id}`;
    const displayNames = { ...projectFile.displayNames };
    delete displayNames[path];
    // 읽기 순서에 있던 페이지는 그 자리에 자리표를 남긴다(복원 자리, core/trash-order).
    const order = removed?.spine
      ? storedOrder(replaceToken(mergeOrder(projectFile.order, spinePaths(current.opf), trashIds(projectFile)), liveToken(path), trashToken(id)))
      : projectFile.order;
    // ① 휴지통에 씀 ② project.json ③ OPF ④ 원래 파일 삭제. 실패하면 앞에서 만든 것을 되돌린다.
    try {
      await this.fs.writeNew(`${trashDir}/${storedName}`, bytes);
    } catch (error) {
      await this.fs.removeDir(trashDir).catch(() => undefined);
      return { ok: false, error: asError(error) };
    }
    try {
      await this.writeProject({ ...projectFile, displayNames, trash: [...projectFile.trash, entry], order }, current.projectFile !== null);
    } catch (error) {
      await this.fs.removeDir(trashDir).catch(() => undefined);
      return { ok: false, error: asError(error) };
    }
    const rollbackProject = async () => {
      if (current.projectText !== null) await this.fs.replace(PROJECT_FILE_PATH, encodeText(current.projectText)).catch(() => undefined);
      else await this.fs.remove(PROJECT_FILE_PATH).catch(() => undefined);
      await this.fs.removeDir(trashDir).catch(() => undefined);
    };
    let opfBytes = encodeText(current.opfText);
    if (removed) {
      const decoded = decodeText(await this.fs.readBytes(opfPath));
      opfBytes = encodeText(removed.text, decoded?.encoding, decoded?.bom);
      try {
        await this.fs.replace(opfPath, opfBytes);
      } catch (error) {
        await rollbackProject();
        return { ok: false, error: asError(error) };
      }
      try {
        await this.fs.remove(path);
      } catch (error) {
        await this.fs.replace(opfPath, encodeText(current.opfText)).catch(() => undefined);
        await rollbackProject();
        return { ok: false, error: asError(error) };
      }
    } else if (staged) this.staged.delete(staged[0]);
    await this.reload();
    return ok({ entry, opfHash: await sha256(opfBytes) });
  }

  trashRestore(id: string): Promise<Result<{ file: FileEntry; spineIndex: number | null; opfHash: string }>> {
    return this.serial(() => this.trashRestoreNow(id));
  }

  private async trashRestoreNow(id: string): Promise<Result<{ file: FileEntry; spineIndex: number | null; opfHash: string }>> {
    const opfPath = this.opened.model.opfPath;
    let current: Awaited<ReturnType<ProjectSession["current"]>>;
    let taken: Set<string>;
    try {
      current = await this.current();
      taken = new Set((await this.fs.listFiles()).map((file) => file.path.toLowerCase()));
    } catch (error) {
      return { ok: false, error: asError(error) };
    }
    const projectFile = current.projectFile;
    const entry = projectFile?.trash.find((item) => item.id === id);
    if (!projectFile || !entry) return fail("INVALID_REQUEST");
    const trashDir = `${APP_DIR}/trash/${id}`;
    let bytes: Uint8Array;
    try {
      bytes = await this.fs.readBytes(`${trashDir}/${entry.storedName}`);
    } catch (error) {
      return { ok: false, error: asError(error) };
    }
    // OPF가 가리키는 경로도 차지한 것으로 본다(없는 파일이어도 그 자리에 넣으면 같은 경로가 둘이 됨).
    for (const item of current.opf.manifest) if (item.path) taken.add(item.path.toLowerCase());
    const target = freePath(entry.originalPath, taken);
    const problem = this.check(target);
    if (problem) return { ok: false, error: problem };

    // OPF에 넣을 item·itemref. 경로나 id가 바뀌면 원래 속성으로 새로 만든다.
    const role = entry.role;
    const mediaType = role === "body" || role === "xhtml-other" ? XHTML : role === "style" ? "text/css" : sniffImage(bytes) ?? "application/octet-stream";
    const attrs = entry.manifest ? readItemXml(entry.manifest.itemXml) : null;
    const originalId = attrs?.get("id") ?? basename(target).replace(/\.[^.]+$/, "");
    const idFree = !current.opf.manifest.some((item) => item.id === originalId) && uniqueId(current.opfText, originalId) === originalId;
    const itemId = idFree ? originalId : uniqueId(current.opfText, originalId);
    const sameXml = entry.manifest && idFree && target === entry.originalPath;
    const xml = sameXml ? entry.manifest!.itemXml : itemXml(itemId, relativeHref(opfPath, target), attrs?.get("media-type") ?? mediaType);
    let opfText = addManifestItem(current.opfText, xml);
    if (opfText === null) return fail("OPF_UNREADABLE", { path: opfPath });
    const manifest = [...current.opf.manifest.map((item) => ({ id: item.id, path: item.path })), { id: itemId, path: target }];
    const spine = current.opf.spine.map((ref) => ref.idref);
    let spineIndex: number | null = null;
    const inSpine = entry.spine !== null || (entry.manifest === null && role === "body");
    // 자리는 휴지통 항목까지 포함한 순서 목록에서 찾는다. 목록에 자리표가 없는 예전 항목은 지울 때의 앞 항목·번호로.
    const merged = mergeOrder(projectFile.order, spinePaths(current.opf), trashIds(projectFile));
    if (inSpine) {
      const refXml = entry.spine && idFree ? entry.spine.itemrefXml : itemrefXml(itemId);
      const idOf = (path: string) => current.opf.manifest.find((item) => item.path === path)?.id;
      const found = restorePlace(merged, id);
      const place = found === null
        ? entry.spine ? { afterIdref: entry.spine.afterIdref, index: entry.spine.index } : {}
        : "afterPath" in found ? { afterIdref: idOf(found.afterPath) ?? undefined }
        : "beforePath" in found ? { beforeIdref: idOf(found.beforePath) ?? undefined }
        : {};
      const inserted = addSpineRef(opfText, refXml, place);
      if (!inserted) return fail("OPF_UNREADABLE", { path: opfPath });
      opfText = inserted.text;
      spine.splice(inserted.index, 0, itemId);
      spineIndex = inserted.index;
    }
    if (!verifyOpf(opfText, opfPath, { manifest, spine })) return fail("OPF_UNREADABLE", { path: opfPath, detail: "VERIFY" });

    // ① 원래 경로에 배타 생성 ② OPF ③ project.json ④ trash/<id>/ 삭제.
    try {
      await this.fs.writeNew(target, bytes);
    } catch (error) {
      return { ok: false, error: asError(error) };
    }
    const decoded = decodeText(await this.fs.readBytes(opfPath));
    const opfBytes = encodeText(opfText, decoded?.encoding, decoded?.bom);
    try {
      await this.fs.replace(opfPath, opfBytes);
    } catch (error) {
      await this.fs.remove(target).catch(() => undefined);
      return { ok: false, error: asError(error) };
    }
    const displayNames = { ...projectFile.displayNames };
    if (entry.displayName) displayNames[target] = entry.displayName;
    try {
      const order = storedOrder(replaceToken(merged, trashToken(id), liveToken(target)));
      await this.writeProject({ ...projectFile, displayNames, trash: projectFile.trash.filter((item) => item.id !== id), order }, true);
    } catch (error) {
      await this.fs.replace(opfPath, encodeText(current.opfText)).catch(() => undefined);
      await this.fs.remove(target).catch(() => undefined);
      return { ok: false, error: asError(error) };
    }
    await this.fs.removeDir(trashDir).catch(() => undefined);
    const reopened = await this.reload();
    const file = reopened.ok ? reopened.value.model.files.find((candidate) => candidate.path === target) : undefined;
    if (!file) return fail("IO_ERROR", { path: target });
    return ok({ file, spineIndex: spineIndex === null ? null : visiblePages(this.model.files).indexOf(target), opfHash: await sha256(opfBytes) });
  }

  /** 주석 페이지 선택을 project.json에 쓴다(바로 디스크에 반영). */
  setNotesPage(path: string | null): Promise<Result<null>> {
    return this.serial(async () => {
      if (path) {
        const problem = this.check(path);
        if (problem) return { ok: false as const, error: problem };
      }
      try {
        const current = await this.current();
        const { notesPage: _old, ...rest } = current.projectFile ?? this.newProjectFile();
        const next: ProjectFile = path ? { ...rest, notesPage: path } : rest;
        await this.writeProject(next, current.projectFile !== null);
        this.opened = { ...this.opened, projectFile: next, model: { ...this.opened.model, notesPage: path } };
        return { ok: true as const, value: null };
      } catch (error) {
        return { ok: false as const, error: asError(error) };
      }
    });
  }

  trashPurge(ids: string[] | "all"): Promise<Result<{ removed: string[] }>> {
    return this.serial(async () => {
      let current: Awaited<ReturnType<ProjectSession["current"]>>;
      try {
        current = await this.current();
      } catch (error) {
        return { ok: false, error: asError(error) };
      }
      const projectFile = current.projectFile;
      if (!projectFile) return ok({ removed: [] });
      const wanted = ids === "all" ? null : new Set(ids);
      const removed = projectFile.trash.filter((item) => !wanted || wanted.has(item.id)).map((item) => item.id);
      if (!removed.length) return ok({ removed });
      // ① project.json에서 항목 제거 ② trash/<id>/ 삭제(실패해도 항목은 이미 없으므로 무시).
      try {
        const trash = projectFile.trash.filter((item) => !removed.includes(item.id));
        const order = storedOrder(mergeOrder(projectFile.order, spinePaths(current.opf), trashIds({ ...projectFile, trash })));
        await this.writeProject({ ...projectFile, trash, order }, true);
      } catch (error) {
        return { ok: false, error: asError(error) };
      }
      for (const id of removed) await this.fs.removeDir(`${APP_DIR}/trash/${id}`).catch(() => undefined);
      await this.reload();
      return ok({ removed });
    });
  }
}
