import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createBackend } from "../src/core/backend";
import { createMemoryFs, createMemoryLocation, type MemoryDisk } from "../src/core/memory-fs";
import { memoryPlatform } from "./fixtures";
import { createProject, NEW_BOOK } from "../src/core/new-book";
import { readOpf } from "../src/core/opf";
import { addSpineRef, removeManifestItem, setBookInfo } from "../src/core/opf-edit";
import { openProject } from "../src/core/project";
import { ProjectSession } from "../src/core/session";
import { createNodeFs, createNodeLocation } from "../src/main/node-fs";
import type { Result } from "../src/shared/ipc";

// design.md 3.1(OPF 부분 수정), 5.2(저장), 5.4(복구본), 5.5(휴지통), 4.4(책 바꾸기). 개발 단위 6·9·10.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const value = <T>(result: Result<T> | null): T => {
  if (!result?.ok) throw new Error(`실패: ${JSON.stringify(result)}`);
  return result.value;
};

async function newSession(disk: MemoryDisk = new Map()) {
  const location = createMemoryLocation(disk);
  const opened = value(await createProject(location, { title: "시험 책", createdBy: "test" }));
  const files = disk.get("시험 책")!;
  return { session: new ProjectSession(createMemoryFs(files), opened, "test"), files };
}
const read = (files: Map<string, { bytes: Uint8Array }>, path: string) => text(files.get(path)!.bytes);

test("OPF 부분 수정은 고친 곳 밖의 글자를 바꾸지 않는다", () => {
  const source = `<?xml version="1.0"?>\r\n<!-- 주석 -->\r\n<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">\r\n  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\r\n    <dc:title>옛 제목</dc:title>\r\n    <meta property="x">모르는 값</meta>\r\n    <dc:language>ko</dc:language>\r\n  </metadata>\r\n  <manifest>\r\n    <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>\r\n    <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>\r\n  </manifest>\r\n  <spine>\r\n    <itemref idref="a"/>\r\n    <itemref idref="b" linear="no"/>\r\n  </spine>\r\n</package>\r\n`;
  const info = setBookInfo(source, { title: "새 & 제목", author: "저자", language: "ko" })!;
  expect(info).toContain("<dc:title>새 &amp; 제목</dc:title>\r\n    <dc:creator>저자</dc:creator>\r\n");
  expect(info.replace("새 &amp; 제목", "옛 제목").replace("    <dc:creator>저자</dc:creator>\r\n", "")).toBe(source);
  const removed = removeManifestItem(source, "b")!;
  expect(removed.itemXml).toBe('<item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>');
  expect(removed.spine).toEqual({ itemrefXml: '<itemref idref="b" linear="no"/>', index: 1, afterIdref: "a" });
  expect(removed.text).toBe(source.replace('    <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>\r\n', "").replace('    <itemref idref="b" linear="no"/>\r\n', ""));
  const back = addSpineRef(removed.text, removed.spine!.itemrefXml, { afterIdref: "a" })!;
  expect(back.index).toBe(1);
  expect(readOpf(back.text, "content.opf")!.spine.map((ref) => ref.idref)).toEqual(["a", "b"]);
});

test("저장은 바뀐 파일과 OPF만 쓰고 새 파일은 목차를 바꾸지 않고 읽기 순서에 넣는다 (AC-01-15~17, 19, 49)", async () => {
  const { session, files } = await newSession();
  const before = new Map([...files].map(([path, entry]) => [path, entry.mtimeMs]));
  const nav = read(files, NEW_BOOK.navPath);
  const result = value(await session.save({
    sessionId: "s",
    book: { title: "바뀐 제목", author: "새 저자", language: "ko" },
    writes: [{ path: NEW_BOOK.bodyPath, text: "<p>고친 본문</p>", baseHash: "" }],
    creates: [
      { path: "OEBPS/text/chapter-002.xhtml", role: "body", text: "<p>둘째</p>", displayName: "2장", insertAfter: NEW_BOOK.bodyPath },
      { path: "OEBPS/styles/style-2.css", role: "style", text: "p{}", displayName: "스타일 2", insertAfter: null },
    ],
  }));
  expect(result.files.map((file) => [file.path, file.status])).toEqual([
    ["OEBPS/text/chapter-002.xhtml", "written"], ["OEBPS/styles/style-2.css", "written"], [NEW_BOOK.bodyPath, "written"],
  ]);
  expect(result.opf.status).toBe("written");
  expect(read(files, NEW_BOOK.navPath)).toBe(nav);
  expect(files.get(NEW_BOOK.navPath)!.mtimeMs).toBe(before.get(NEW_BOOK.navPath));
  expect(files.get(NEW_BOOK.stylePath)!.mtimeMs).toBe(before.get(NEW_BOOK.stylePath));
  const model = session.model;
  expect(model.book).toMatchObject({ title: "바뀐 제목", author: "새 저자" });
  expect(model.spine).toEqual([NEW_BOOK.bodyPath, "OEBPS/text/chapter-002.xhtml"]);
  expect(model.files.find((file) => file.path === "OEBPS/styles/style-2.css")).toMatchObject({ role: "style", displayName: "스타일 2" });
  // 같은 내용을 다시 저장하면 아무 파일도 쓰지 않는다.
  const mtimes = new Map([...files].map(([path, entry]) => [path, entry.mtimeMs]));
  const again = value(await session.save({ sessionId: "s", writes: [{ path: NEW_BOOK.bodyPath, text: "<p>고친 본문</p>", baseHash: "" }], creates: [] }));
  expect(again.files[0].status).toBe("unchanged");
  expect(again.opf.status).toBe("unchanged");
  expect(new Map([...files].map(([path, entry]) => [path, entry.mtimeMs]))).toEqual(mtimes);
});

test("표시 이름만 바꾸고 초기화하면 프로젝트 설정 외에는 건드리지 않는다", async () => {
  const { session, files } = await newSession();
  const before = new Map(files);
  const path = NEW_BOOK.bodyPath;
  const saveName = (name: string | null) => session.save({ sessionId: "s", writes: [], creates: [], displayNameChanges: [{ path, name }] });
  const name = () => session.model.files.find((file) => file.path === path)?.displayName;
  value(await saveName("첫 만남"));
  expect(name()).toBe("첫 만남");
  value(await saveName(null));
  expect(name()).toBe("chapter-001.xhtml");
  for (const [key, file] of before) if (key !== ".epub-studio/project.json") expect(files.get(key)).toEqual(file);
  for (const change of [{ path, name: "  " }, { path: NEW_BOOK.navPath, name: "목차" }, { path, name: "a\nb" }]) {
    expect((await session.save({ sessionId: "s", writes: [], creates: [], displayNameChanges: [change] })).ok).toBe(false);
  }
});

test("새 본문의 표시 이름 저장 실패 후 파일을 다시 만들지 않고 이름만 재시도한다", async () => {
  const { session, files } = await newSession();
  const path = "OEBPS/text/extra.xhtml";
  const fs = session.fs;
  const replace = fs.replace.bind(fs);
  fs.replace = async (target, bytes) => {
    if (target === ".epub-studio/project.json") throw new (await import("../src/core/fs-port")).FsError("FILE_LOCKED", target);
    return replace(target, bytes);
  };
  const result = value(await session.save({ sessionId: "s", writes: [], creates: [
    { path, role: "body", displayName: "새 장", insertAfter: NEW_BOOK.bodyPath, text: "<p>글</p>" },
  ] }));
  expect(result.opf.status).toBe("written");
  expect(result.displayNameError).toBeDefined();
  const written = files.get(path);
  fs.replace = replace;
  value(await session.save({ sessionId: "s", writes: [], creates: [], displayNameChanges: [{ path, name: "새 장" }] }));
  expect(files.get(path)).toEqual(written);
  expect(session.model.files.find((file) => file.path === path)?.displayName).toBe("새 장");
});

test("저장 사전 검사에서 실패하면 아무 파일도 쓰지 않는다 (AC-01-18, 23)", async () => {
  const { session, files } = await newSession();
  const before = new Map([...files].map(([path, entry]) => [path, entry.mtimeMs]));
  for (const request of [
    { writes: [{ path: "../밖.xhtml", text: "x", baseHash: "" }], creates: [] },
    { writes: [{ path: NEW_BOOK.bodyPath, text: "x", baseHash: "" }], creates: [{ path: "OEBPS/styles/STYLE.css", role: "style" as const, text: "x", displayName: "s", insertAfter: null }] },
    { writes: [], creates: [{ path: ".epub-studio/x.css", role: "style" as const, text: "x", displayName: "s", insertAfter: null }] },
    { writes: [{ path: NEW_BOOK.opfPath, text: "x", baseHash: "" }], creates: [] },
  ]) {
    const result = await session.save({ sessionId: "s", ...request });
    expect(result.ok).toBe(false);
  }
  expect(new Map([...files].map(([path, entry]) => [path, entry.mtimeMs]))).toEqual(before);
});

test("중간에 실패하면 거기서 멈추고 쓴 파일만 written으로 답한다 (AC-01-18)", async () => {
  const { session, files } = await newSession();
  const fs = session.fs;
  const original = fs.replace.bind(fs);
  (fs as { replace: typeof fs.replace }).replace = async (path, bytes) => {
    if (path === NEW_BOOK.stylePath) throw new (await import("../src/core/fs-port")).FsError("FILE_LOCKED", path);
    return original(path, bytes);
  };
  const opf = read(files, NEW_BOOK.opfPath);
  const result = value(await session.save({
    sessionId: "s",
    writes: [{ path: NEW_BOOK.bodyPath, text: "<p>먼저</p>", baseHash: "" }, { path: NEW_BOOK.stylePath, text: "잠김", baseHash: "" }],
    creates: [{ path: "OEBPS/text/chapter-002.xhtml", role: "body", text: "<p>새</p>", displayName: "2장", insertAfter: null }],
  }));
  expect(result.files.map((file) => file.status)).toEqual(["written", "written", "failed"]);
  expect(result.files[2].error?.code).toBe("FILE_LOCKED");
  expect(result.opf.status).toBe("failed");
  expect(read(files, NEW_BOOK.opfPath)).toBe(opf);
  // 다시 저장: 새 파일은 바이트가 같아 unchanged, OPF는 이제 쓴다.
  (fs as { replace: typeof fs.replace }).replace = original;
  const retry = value(await session.save({
    sessionId: "s",
    writes: [{ path: NEW_BOOK.stylePath, text: "잠김", baseHash: "" }],
    creates: [{ path: "OEBPS/text/chapter-002.xhtml", role: "body", text: "<p>새</p>", displayName: "2장", insertAfter: null }],
  }));
  expect(retry.files.map((file) => file.status)).toEqual(["unchanged", "written"]);
  expect(retry.opf.status).toBe("written");
  expect(session.model.spine).toEqual(["OEBPS/text/chapter-002.xhtml", NEW_BOOK.bodyPath]);
});

test("휴지통 이동·복원은 바로 디스크에 반영되고 원래 자리와 편집 내용으로 돌아온다 (AC-01-38, 40, 47, 55)", async () => {
  const { session, files } = await newSession();
  value(await session.save({ sessionId: "s", writes: [], creates: [
    { path: "OEBPS/text/chapter-002.xhtml", role: "body", text: "<p>둘째</p>", displayName: "2장", insertAfter: NEW_BOOK.bodyPath },
  ] }));
  const opfBefore = read(files, NEW_BOOK.opfPath);
  expect((await session.trashMove(NEW_BOOK.navPath, undefined)).ok).toBe(false);
  expect((await session.trashMove(NEW_BOOK.opfPath, undefined)).ok).toBe(false);
  const moved = value(await session.trashMove(NEW_BOOK.bodyPath, "<p>지우기 전 편집</p>"));
  expect(files.has(NEW_BOOK.bodyPath)).toBe(false);
  expect(read(files, `.epub-studio/trash/${moved.entry.id}/chapter-001.xhtml`)).toBe("<p>지우기 전 편집</p>");
  expect(moved.entry).toMatchObject({ originalPath: NEW_BOOK.bodyPath, role: "body", displayName: "1장", spine: { index: 0, afterIdref: null } });
  expect(session.model.trash).toHaveLength(1);
  expect(session.model.spine).toEqual(["OEBPS/text/chapter-002.xhtml"]);

  // 폴더를 옮긴 것처럼 새 세션에서 연다.
  const moved2 = new Map(files);
  const reopened = new ProjectSession(createMemoryFs(moved2), value(await openProject(createMemoryFs(moved2))), "test");
  expect(reopened.model.trash.map((entry) => entry.id)).toEqual([moved.entry.id]);
  const restored = value(await reopened.trashRestore(moved.entry.id));
  expect(restored.file).toMatchObject({ path: NEW_BOOK.bodyPath, role: "body", displayName: "1장" });
  expect(restored.spineIndex).toBe(0);
  expect(read(moved2, NEW_BOOK.bodyPath)).toBe("<p>지우기 전 편집</p>");
  // manifest 안의 순서는 뜻이 없어 끝에 넣는다. 읽기 순서와 항목은 지우기 전과 같다.
  const restoredOpf = readOpf(read(moved2, NEW_BOOK.opfPath), NEW_BOOK.opfPath)!;
  const beforeOpf = readOpf(opfBefore, NEW_BOOK.opfPath)!;
  expect(restoredOpf.spine.map((ref) => ref.idref)).toEqual(beforeOpf.spine.map((ref) => ref.idref));
  expect(restoredOpf.manifest.map((item) => item.element.open.end - item.element.open.start).sort()).toEqual(beforeOpf.manifest.map((item) => item.element.open.end - item.element.open.start).sort());
  expect(reopened.model.trash).toEqual([]);
  expect([...moved2.keys()].some((path) => path.startsWith(".epub-studio/trash/"))).toBe(false);
});

const CHAPTERS = [1, 2, 3, 4].map((n) => `OEBPS/text/chapter-00${n}.xhtml`);
async function fourChapters() {
  const made = await newSession();
  value(await made.session.save({ sessionId: "s", writes: [], creates: [2, 3, 4].map((n) => (
    { path: CHAPTERS[n - 1], role: "body" as const, text: `<p>${n}</p>`, displayName: `${n}장`, insertAfter: CHAPTERS[n - 2] }
  )) }));
  expect(made.session.model.spine).toEqual(CHAPTERS);
  return made;
}
const permutations = <T>(items: T[]): T[][] => items.length <= 1 ? [items] : items.flatMap((item, index) =>
  permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));

test("본문 순서는 itemref 원문만 바꾸고 주석·목차·누락된 파일의 자리를 지킨다", async () => {
  const { session, files } = await fourChapters();
  const [a, b, c, d] = CHAPTERS;
  const first = '<itemref idref="chapter-001" linear="no" properties="page-spread-left"></itemref>';
  const last = '<itemref idref="chapter-004"/>';
  const source = read(files, NEW_BOOK.opfPath)
    .replace('<itemref idref="chapter-001"/>', first + '<!-- 그대로 -->')
    .replace(/\r?\n/g, "\r\n");
  files.set(NEW_BOOK.opfPath, { bytes: new TextEncoder().encode(source), mtimeMs: Date.now() });
  files.delete(b);
  value(await session.reload());
  const before = new Map(files);
  const request = { sessionId: "s", writes: [], creates: [], pageOrder: [d, c, a] };
  expect(value(await session.save(request)).opf.status).toBe("written");
  expect(read(files, NEW_BOOK.opfPath)).toBe(source.replace(first, "FIRST_REF").replace(last, first).replace("FIRST_REF", last));
  for (const [path, entry] of before) if (path !== NEW_BOOK.opfPath) expect(files.get(path)).toEqual(entry);
  const reopened = value(await openProject(session.fs));
  expect(reopened.model.spine).toEqual([d, b, c, a]);
  expect(value(await session.save(request)).opf.status).toBe("unchanged");
});

test("같은 본문이 두 번 나와도 기존 순서를 건드리지 않는 페이지 추가는 저장한다", async () => {
  const { session, files } = await newSession();
  const ref = '<itemref idref="chapter-001"/>';
  const source = read(files, NEW_BOOK.opfPath).replace(ref, ref + ref);
  files.set(NEW_BOOK.opfPath, { bytes: new TextEncoder().encode(source), mtimeMs: Date.now() });
  value(await session.reload());
  const [a, b] = CHAPTERS;
  const create = { path: b, role: "body" as const, text: "<p>둘</p>", displayName: "2장", insertAfter: a };
  value(await session.save({ sessionId: "s", writes: [], creates: [create], pageOrder: [a, b] }));
  expect(read(files, NEW_BOOK.opfPath).split(ref)).toHaveLength(3);
  expect(value(await openProject(session.fs)).model.spine).toEqual([a, b]);
  expect((await session.save({ sessionId: "s", writes: [], creates: [], pageOrder: [b, a] })).ok).toBe(false);
});

test("본문 순서에 중복·누락·본문 밖 파일이 있으면 저장 전에 거부한다", async () => {
  const { session, files } = await fourChapters();
  const [a, b, c] = CHAPTERS;
  const before = new Map(files);
  for (const pageOrder of [[a, b, c], [a, b, c, c], [a, b, c, NEW_BOOK.navPath], [a, b, c, NEW_BOOK.stylePath]]) {
    expect((await session.save({ sessionId: "s", writes: [{ path: a, text: "변경", baseHash: "" }], creates: [], pageOrder })).ok).toBe(false);
    expect(files).toEqual(before);
  }
});

test("새 페이지와 순서를 함께 저장하고 재시작 뒤 휴지통에서 이전 페이지 뒤에 복원한다", async () => {
  const { session } = await fourChapters();
  const [a, b, c, d] = CHAPTERS;
  const id = value(await session.trashMove(b, undefined)).entry.id;
  const e = "OEBPS/text/extra.xhtml";
  const pageOrder = [d, e, a, c];
  value(await session.save({
    sessionId: "s", writes: [], pageOrder,
    creates: [{ path: e, role: "body", displayName: "추가", text: "<p>추가</p>", insertAfter: c }],
  }));
  const reopened = new ProjectSession(session.fs, value(await openProject(session.fs)), "test");
  expect(reopened.model.spine).toEqual(pageOrder);
  expect(value(await reopened.trashRestore(id)).spineIndex).toBe(3);
  expect(reopened.model.spine).toEqual([d, e, a, b, c]);
});

test("본문 순서만 바뀌어도 복구본을 제안하고 저장 성공 후 지운다", async () => {
  const env = memoryPlatform(new Map());
  const backend = createBackend(env.platform);
  env.pick("");
  const locationToken = (await backend.pickCreateLocation())!.locationToken;
  const { sessionId } = value(await backend.createProject({ discardUnsaved: false, title: "순서", locationToken }));
  const [a, b] = CHAPTERS;
  value(await backend.save({ sessionId, writes: [], creates: [{ path: b, role: "body", displayName: "둘", text: "", insertAfter: a }] }));
  const state = { book: null, creates: [], pageOrder: [b, a] };
  value(await backend.recoveryPutState({ sessionId, state }));
  const again = createBackend(env.platform);
  const id = (await again.getState()).recent[0].id;
  const reopened = value(await again.openRecent({ discardUnsaved: false, id }));
  expect(reopened.recovery).not.toBeNull();
  expect(reopened.spine).toEqual([a, b]);
  expect(value(await again.recoveryLoad({ sessionId: reopened.sessionId })).state).toEqual(state);
  value(await again.save({ sessionId: reopened.sessionId, writes: [], creates: [], pageOrder: state.pageOrder }));
  expect(value(await again.openRecent({ discardUnsaved: false, id }))).toMatchObject({ recovery: null, spine: [b, a] });
});

test("이웃한 페이지를 여러 개 지워도 어떤 순서로 복원하든 원래 순서로 돌아온다 (5.5 순서 목록)", async () => {
  // 1~3장을 지우는 순서 6가지 × 복원하는 순서 6가지. 4장은 남아 있다.
  for (const deleteOrder of permutations([0, 1, 2])) for (const restoreOrder of permutations([0, 1, 2])) {
    const { session, files } = await fourChapters();
    const ids: string[] = [];
    for (const index of deleteOrder) ids[index] = value(await session.trashMove(CHAPTERS[index], undefined)).entry.id;
    expect(session.model.spine).toEqual([CHAPTERS[3]]);
    for (const index of restoreOrder) value(await session.trashRestore(ids[index]));
    expect(session.model.spine, `지운 순서 ${deleteOrder} · 복원 순서 ${restoreOrder}`).toEqual(CHAPTERS);
    // 자리표가 모두 사라지면 project.json에 순서 목록을 두지 않는다.
    expect(JSON.parse(read(files, ".epub-studio/project.json")).order).toBeUndefined();
  }
});

test("모든 페이지를 지워도, 영구 삭제가 끼어도, 다른 프로그램이 순서를 바꿔도 남은 자리를 지킨다 (5.5 순서 목록)", async () => {
  // 네 장을 모두 지운 뒤 거꾸로가 아닌 순서로 복원.
  let { session, files } = await fourChapters();
  const ids = [];
  for (const path of CHAPTERS) ids.push(value(await session.trashMove(path, undefined)).entry.id);
  expect(session.model.spine).toEqual([]);
  for (const index of [2, 0, 3, 1]) value(await session.trashRestore(ids[index]));
  expect(session.model.spine).toEqual(CHAPTERS);

  // 2장을 영구 삭제해도 1장·3장의 자리는 그대로.
  ({ session, files } = await fourChapters());
  const one = value(await session.trashMove(CHAPTERS[0], undefined)).entry.id;
  const two = value(await session.trashMove(CHAPTERS[1], undefined)).entry.id;
  const three = value(await session.trashMove(CHAPTERS[2], undefined)).entry.id;
  value(await session.trashPurge([two]));
  value(await session.trashRestore(three));
  value(await session.trashRestore(one));
  expect(session.model.spine).toEqual([CHAPTERS[0], CHAPTERS[2], CHAPTERS[3]]);

  // 다른 프로그램이 남은 페이지의 순서를 바꾸면 그 순서를 따르고, 지운 페이지는 지울 때 앞에 있던 페이지 뒤로 돌아온다.
  ({ session, files } = await fourChapters());
  const second = value(await session.trashMove(CHAPTERS[1], undefined)).entry.id;
  const opf = read(files, NEW_BOOK.opfPath);
  const swapped = opf.replace(/(<itemref idref="chapter-001"\/>)(\s*)(<itemref idref="chapter-003"\/>)(\s*)(<itemref idref="chapter-004"\/>)/, "$5$2$3$4$1");
  expect(swapped).not.toBe(opf);
  files.set(NEW_BOOK.opfPath, { bytes: new TextEncoder().encode(swapped), mtimeMs: Date.now() });
  value(await session.reload());
  value(await session.trashRestore(second));
  expect(session.model.spine).toEqual([CHAPTERS[3], CHAPTERS[2], CHAPTERS[0], CHAPTERS[1]]);
});

test("순서 목록에 자리표가 없는 예전 휴지통 항목은 지울 때의 앞 항목으로 복원한다", async () => {
  const { session, files } = await fourChapters();
  const id = value(await session.trashMove(CHAPTERS[1], undefined)).entry.id;
  const project = JSON.parse(read(files, ".epub-studio/project.json"));
  expect(project.order).toEqual([`p:${CHAPTERS[0]}`, `t:${id}`, `p:${CHAPTERS[2]}`, `p:${CHAPTERS[3]}`]);
  delete project.order;
  files.set(".epub-studio/project.json", { bytes: new TextEncoder().encode(JSON.stringify(project)), mtimeMs: Date.now() });
  value(await session.trashRestore(id));
  expect(session.model.spine).toEqual(CHAPTERS);
});

test("복원할 경로가 차 있으면 번호를 붙이고, 영구 삭제는 고른 항목만 지운다 (AC-01-38, 41)", async () => {
  const { session, files } = await newSession();
  const style = value(await session.trashMove(NEW_BOOK.stylePath, undefined));
  value(await session.save({ sessionId: "s", writes: [], creates: [
    { path: NEW_BOOK.stylePath, role: "style", text: "새 스타일", displayName: "새 스타일", insertAfter: null },
  ] }));
  const body = value(await session.trashMove(NEW_BOOK.bodyPath, undefined));
  const restored = value(await session.trashRestore(style.entry.id));
  expect(restored.file.path).toBe("OEBPS/styles/style-2.css");
  expect(read(files, NEW_BOOK.stylePath)).toBe("새 스타일");
  expect(session.model.files.filter((file) => file.role === "style").map((file) => file.path).sort()).toEqual(["OEBPS/styles/style-2.css", NEW_BOOK.stylePath]);
  expect(value(await session.trashPurge([body.entry.id])).removed).toEqual([body.entry.id]);
  expect(session.model.trash).toEqual([]);
  expect([...files.keys()].some((path) => path.includes(body.entry.id))).toBe(false);
});

test("휴지통 이동 중 OPF 쓰기가 실패하면 원래 상태로 되돌린다 (AC-01-41)", async () => {
  const { session, files } = await newSession();
  const before = new Map([...files].map(([path, entry]) => [path, text(entry.bytes)]));
  const fs = session.fs;
  const original = fs.replace.bind(fs);
  (fs as { replace: typeof fs.replace }).replace = async (path, bytes) => {
    if (path === NEW_BOOK.opfPath) throw new (await import("../src/core/fs-port")).FsError("NO_PERMISSION", path);
    return original(path, bytes);
  };
  const result = await session.trashMove(NEW_BOOK.stylePath, undefined);
  expect(result.ok).toBe(false);
  expect(new Map([...files].map(([path, entry]) => [path, text(entry.bytes)]))).toEqual(before);
});


test("책을 만들면 최근 목록 맨 위에 오고, 다시 켜면 마지막 책을 안다 (AC-01-27, 33)", async () => {
  const disk: MemoryDisk = new Map();
  const env = memoryPlatform(disk);
  const backend = createBackend(env.platform);
  env.pick("");
  const token = (await backend.pickCreateLocation())!.locationToken;
  const first = value(await backend.createProject({ discardUnsaved: false, title: "첫 책", locationToken: token }));
  const second = value(await backend.createProject({ discardUnsaved: false, title: "둘째 책", locationToken: token }));
  expect(first.recovery).toBeNull();
  expect(second.displayPath).toBe("가상/둘째 책");
  const again = createBackend({ ...env.platform });
  const state = await again.getState();
  expect(state.recent.map((item) => item.title)).toEqual(["둘째 책", "첫 책"]);
  expect(state.lastOpenId).toBe(state.recent[0].id);
  expect(state.recent.every((item) => item.exists)).toBe(true);
  const reopened = value(await again.openRecent({ discardUnsaved: false, id: state.recent[1].id }));
  expect(reopened.book.title).toBe("첫 책");
  expect((await again.getState()).recent.map((item) => item.title)).toEqual(["첫 책", "둘째 책"]);
  disk.delete("둘째 책");
  const missing = await again.openRecent({ discardUnsaved: false, id: state.recent[0].id });
  expect(missing.ok || missing.error.code).toBe("FOLDER_MISSING");
  expect((await again.getState()).recent.find((item) => item.title === "둘째 책")?.exists).toBe(false);
  expect(again.current?.sessionId).toBe(reopened.sessionId);
});

test("복구본은 책마다 따로이고 저장에 성공하면 지운다 (AC-01-34~36, 48)", async () => {
  const disk: MemoryDisk = new Map();
  const env = memoryPlatform(disk);
  const backend = createBackend(env.platform);
  const token = (await backend.pickCreateLocation())!.locationToken;
  const a = value(await backend.createProject({ discardUnsaved: false, title: "A", locationToken: token }));
  value(await backend.recoveryPut({ sessionId: a.sessionId, path: NEW_BOOK.bodyPath, text: "<p>미저장 A</p>" }));
  value(await backend.recoveryPutState({ sessionId: a.sessionId, state: { book: { title: "A2", author: "", language: "ko" }, creates: [] } }));
  const b = value(await backend.createProject({ discardUnsaved: false, title: "B", locationToken: token }));
  expect(b.recovery).toBeNull();
  // 다른 세션의 늦은 보관은 거부한다.
  expect((await backend.recoveryPut({ sessionId: a.sessionId, path: NEW_BOOK.bodyPath, text: "늦음" })).ok).toBe(false);
  const recent = (await backend.getState()).recent;
  const reopened = value(await backend.openRecent({ discardUnsaved: false, id: recent.find((item) => item.title === "A")!.id }));
  expect(reopened.recovery).toMatchObject({ fileCount: 1, changedOutside: [] });
  const loaded = value(await backend.recoveryLoad({ sessionId: reopened.sessionId }));
  expect(loaded.texts[NEW_BOOK.bodyPath]).toBe("<p>미저장 A</p>");
  expect(loaded.state.book?.title).toBe("A2");
  // 폴더를 다른 이름으로 옮기면(키가 달라져) 복구를 묻지 않는다.
  disk.set("A 옮김", disk.get("A")!);
  env.pick("A 옮김");
  expect(value(await backend.pickAndOpen({ discardUnsaved: false })).recovery).toBeNull();
  const again = value(await backend.openRecent({ discardUnsaved: false, id: recent.find((item) => item.title === "A")!.id }));
  expect(again.recovery).toMatchObject({ fileCount: 1 });
  const saved = value(await backend.save({ sessionId: again.sessionId, writes: [{ path: NEW_BOOK.bodyPath, text: "<p>미저장 A</p>", baseHash: "" }], creates: [] }));
  expect(saved.files[0].status).toBe("written");
  const back = value(await backend.openRecent({ discardUnsaved: false, id: recent.find((item) => item.title === "A")!.id }));
  expect(back.recovery).toBeNull();
});

test("저장 안 함으로 다른 책을 열면 이전 복구본을 지우고, 열기가 실패하면 그대로 둔다 (AC-01-25, 4.4)", async () => {
  const disk: MemoryDisk = new Map();
  const env = memoryPlatform(disk);
  const backend = createBackend(env.platform);
  const token = (await backend.pickCreateLocation())!.locationToken;
  const a = value(await backend.createProject({ discardUnsaved: false, title: "A", locationToken: token }));
  value(await backend.recoveryPut({ sessionId: a.sessionId, path: NEW_BOOK.bodyPath, text: "x" }));
  env.pick("없는 폴더");
  const failed = await backend.pickAndOpen({ discardUnsaved: true });
  expect(failed?.ok).toBe(false);
  expect(backend.current?.sessionId).toBe(a.sessionId);
  env.pick(null);
  expect(await backend.pickAndOpen({ discardUnsaved: true })).toBeNull();
  env.pick("A");
  const same = value(await backend.pickAndOpen({ discardUnsaved: true }));
  expect(same.recovery).toBeNull();
});

test("고른 이미지는 저장 때 images 폴더에 쓰이고 그 전에는 프로젝트 폴더가 바뀌지 않는다 (AC-01-21)", async () => {
  const disk: MemoryDisk = new Map();
  const env = memoryPlatform(disk);
  const backend = createBackend(env.platform);
  const token = (await backend.pickCreateLocation())!.locationToken;
  const book = value(await backend.createProject({ discardUnsaved: false, title: "그림책", locationToken: token }));
  const files = disk.get("그림책")!;
  const before = [...files.keys()].sort();
  env.images([{ name: "표지 그림.PNG", bytes: PNG }, { name: "가짜.png", bytes: new Uint8Array([1, 2, 3]) }]);
  const rejected = await backend.pickAndStageImages({ sessionId: book.sessionId });
  expect(rejected?.ok).toBe(false);
  env.images([{ name: "표지 그림.PNG", bytes: PNG }]);
  const staged = value(await backend.pickAndStageImages({ sessionId: book.sessionId }));
  expect(staged[0]).toMatchObject({ suggestedPath: "OEBPS/images/image.png", displayName: "표지 그림.PNG", mediaType: "image/png" });
  expect([...files.keys()].sort()).toEqual(before);
  const shown = value(await backend.readBytes({ sessionId: book.sessionId, ref: { kind: "staged", stageId: staged[0].stageId } }));
  expect([...shown.bytes]).toEqual([...PNG]);
  const saved = value(await backend.save({ sessionId: book.sessionId, writes: [], creates: [
    { path: staged[0].suggestedPath, role: "image", stageId: staged[0].stageId, displayName: staged[0].displayName },
  ] }));
  expect(saved.files[0].status).toBe("written");
  expect([...files.get("OEBPS/images/image.png")!.bytes]).toEqual([...PNG]);
  expect(read(files, NEW_BOOK.opfPath)).toContain('<item id="image" href="images/image.png" media-type="image/png"/>');
  const opened = backend.current!.session.model.files.find((file) => file.path === "OEBPS/images/image.png");
  expect(opened).toMatchObject({ role: "image", displayName: "표지 그림.PNG" });
});

test("실제 폴더에서도 저장은 고친 파일만 바꾸고 .txt 같은 편집하지 않는 파일은 그대로 둔다 (AC-01-16, 46)", async ({}, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const root = await mkdtemp(join(info.outputDir, "save-"));
  const location = createNodeLocation(root);
  const opened = value(await createProject(location, { title: "실제 책", createdBy: "test" }));
  const folder = join(root, "실제 책");
  await writeFile(join(folder, "OEBPS", "메모.txt"), "그대로");
  const session = new ProjectSession(createNodeFs(folder), opened, "test");
  const styleBefore = (await stat(join(folder, NEW_BOOK.stylePath))).mtimeMs;
  const memoBefore = (await stat(join(folder, "OEBPS", "메모.txt"))).mtimeMs;
  const saved = value(await session.save({ sessionId: "s", book: { title: "실제 책 2", author: "", language: "ko" },
    writes: [{ path: NEW_BOOK.bodyPath, text: "<p>바뀜</p>", baseHash: "" }], creates: [] }));
  expect(saved.files[0].status).toBe("written");
  expect(await readFile(join(folder, NEW_BOOK.bodyPath), "utf8")).toBe("<p>바뀜</p>");
  expect((await stat(join(folder, NEW_BOOK.stylePath))).mtimeMs).toBe(styleBefore);
  expect((await stat(join(folder, "OEBPS", "메모.txt"))).mtimeMs).toBe(memoBefore);
  expect(await readFile(join(folder, "OEBPS", "메모.txt"), "utf8")).toBe("그대로");
  expect(await readdir(join(folder, ".epub-studio", "tmp")).catch(() => [])).toEqual([]);
  const moved = value(await session.trashMove(NEW_BOOK.stylePath, undefined));
  expect(await readFile(join(folder, ".epub-studio", "trash", moved.entry.id, "style.css"), "utf8")).toContain("font-family");
});

test("열린 프로젝트를 삭제하면 폴더를 휴지통으로 보내고 최근 목록에서 지우며 세션을 닫는다", async () => {
  const disk: MemoryDisk = new Map();
  const env = memoryPlatform(disk);
  const backend = createBackend(env.platform);
  env.pick("");
  const token = (await backend.pickCreateLocation())!.locationToken;
  value(await backend.createProject({ discardUnsaved: false, title: "남길 책", locationToken: token }));
  const doomed = value(await backend.createProject({ discardUnsaved: false, title: "지울 책", locationToken: token }));
  await backend.setDirty({ dirty: true });
  expect(value(await backend.deleteProject({ sessionId: doomed.sessionId }))).toEqual({ displayPath: "가상/지울 책" });
  expect(disk.has("지울 책")).toBe(false);
  expect(disk.has("남길 책")).toBe(true);
  expect(backend.current).toBeNull();
  expect(backend.dirty).toBe(false);
  const state = await backend.getState();
  expect(state.recent.map((item) => item.title)).toEqual(["남길 책"]);
  expect(state.lastOpenId).toBeNull();
  // 닫힌 세션으로는 다시 지울 수 없다.
  expect((await backend.deleteProject({ sessionId: doomed.sessionId })).ok).toBe(false);
});

test("주석 페이지 선택을 project.json에 쓰고 다시 열면 돌려준다. 다른 저장이 지우지 않는다", async () => {
  const disk: MemoryDisk = new Map();
  const env = memoryPlatform(disk);
  const backend = createBackend(env.platform);
  env.pick("");
  const token = (await backend.pickCreateLocation())!.locationToken;
  const created = value(await backend.createProject({ discardUnsaved: false, title: "주석 책", locationToken: token }));
  expect(created.notesPage).toBeNull();
  const body = created.files.find((file) => file.role === "body")!.path;
  value(await backend.setNotesPage({ sessionId: created.sessionId, path: body }));
  expect((await backend.setNotesPage({ sessionId: created.sessionId, path: "../밖.xhtml" })).ok).toBe(false);
  const read = value(await backend.readText({ sessionId: created.sessionId, path: body }));
  value(await backend.save({ sessionId: created.sessionId, writes: [{ path: body, text: `${read.text}\n`, baseHash: read.hash }], creates: [] }));
  const again = createBackend({ ...env.platform });
  const state = await again.getState();
  const reopened = value(await again.openRecent({ discardUnsaved: false, id: state.recent[0].id }));
  expect(reopened.notesPage).toBe(body);
  value(await again.setNotesPage({ sessionId: reopened.sessionId, path: null }));
  const third = createBackend({ ...env.platform });
  expect(value(await third.openRecent({ discardUnsaved: false, id: state.recent[0].id })).notesPage).toBeNull();
});
