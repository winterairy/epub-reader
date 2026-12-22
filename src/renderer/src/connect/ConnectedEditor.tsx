import { useEffect, useRef } from "react";
import { useEditor } from "@tiptap/react";
import { EditorArea } from "../components/editor/EditorArea";
import { FileTabs } from "../components/editor/FileTabs";
import { Tabs } from "../components/ui/tabs";
import { WelcomeScreen } from "../components/workbench/WelcomeScreen";
import { runCommand } from "../commands/dispatch";
import { richReasonText } from "../commands/errors";
import { addDocument, ensureImage } from "../commands/items";
import { pageOptions, isDirtyDoc, type Doc } from "../lib/documents";
import { joinBody, splitBody, type BodyParts } from "../lib/xhtml-body";
import { formatBlockReason } from "../lib/xhtml/check";
import { setNoteChecker, setXhtmlFormatter } from "../monaco";
import { missingNotes } from "../lib/notes";
import { docToXhtml } from "../lib/xhtml/rich-doc";
import { cssReader, rememberRichOutput, richCheckFor } from "../lib/xhtml/rich-cache";
import { richExtensions, setImageResolver } from "../lib/xhtml/schema";
import { relativeHref, resolveHref } from "../../../shared/paths";
import { decodeEntities } from "../../../shared/xml-scan";
import { projectState, useProject } from "../state/project-state";
import { useWorkbench, workbenchState } from "../state/workbench-state";
import { useCodeOnly } from "./use-code-only";
import type { LinkTargets } from "../components/editor/LinkDialog";
import type { NoteTools } from "../components/editor/NoteDialog";
import { addNote, createEntry, notesPagePath, noteTarget } from "../commands/notes";
import { anchorsIn } from "../lib/xhtml/anchors";

/** 본문 파일이 쓰는 이미지(img의 src)를 Blob URL로 읽어 둔다. */
function loadImages(doc: Doc): Promise<unknown> {
  const paths = new Set<string>();
  for (const match of doc.text.matchAll(/<img\b[^>]*?\ssrc\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    const target = resolveHref(doc.id, decodeEntities(match[2] ?? match[3] ?? ""));
    if (target.kind === "path") paths.add(target.path);
  }
  return Promise.all([...paths].map((path) => ensureImage(path)));
}

// 가운데 열(파일 탭, 편집 영역, 하단 패널)에 탭·모드·미리보기 상태와 열린 책의 파일을 잇는다.
// Tiptap 편집기는 앱이 켜져 있는 동안 하나만 살도록 항상 떠 있는 이 컴포넌트가 만든다(design.md 13.7).
// 일반 편집은 본문 파일의 <body> 안쪽만 다루고, 나머지는 글자 그대로 둔다(lib/xhtml-body).
export function ConnectedEditor({ children }: {
  // 하단 패널. 파일 탭의 Tabs 안에 있어야 지금의 배치가 유지된다.
  children: React.ReactNode;
}) {
  const tabIds = useWorkbench((s) => s.tabs);
  const activeId = useWorkbench((s) => s.activeId);
  const mode = useWorkbench((s) => s.mode);
  const previewOpen = useWorkbench((s) => s.previewOpen);
  const setActiveId = useWorkbench((s) => s.setActiveId);
  const closeTab = useWorkbench((s) => s.closeTab);
  const previewId = useWorkbench((s) => s.previewId);
  const pinTab = useWorkbench((s) => s.pinTab);
  const docs = useProject((s) => s.docs);
  // 책이 바뀌거나 복구로 내용이 통째로 바뀌면 같은 경로의 파일이어도 내용을 다시 넣는다.
  const revision = useProject((s) => s.revision);
  const setText = useProject((s) => s.setText);
  const codeOnly = useCodeOnly(docs);
  /** 일반 편집에 들어올 때의 원문과 그때의 직렬화 결과(R0). 편집 결과가 R0과 같으면 원문으로 되돌린다(design.md 7.6). */
  const entry = useRef<{ id: string; text: string; parts: BodyParts; baseline: string } | null>(null);
  const editor = useEditor({
    extensions: richExtensions(),
    content: "",
    editorProps: { attributes: { "aria-label": "본문 편집", role: "textbox" } },
    onUpdate: ({ editor }) => {
      const current = entry.current;
      if (!current || current.id !== workbenchState.getState().activeId) return;
      const body = docToXhtml(editor.state.doc);
      const text = body === current.baseline ? current.text : joinBody(current.parts, body);
      rememberRichOutput(current.id, text, editor.state.doc, body);
      projectState.getState().setText(current.id, text);
    },
  });
  const active = docs.find((doc) => doc.id === activeId);
  const check = active?.kind === "html" ? richCheckFor(active, docs) : null;
  const blocked = check && !check.ok ? richReasonText(check.reasons[0]) : null;
  const richReady = check?.ok === true;
  // 이미지 src는 이 본문 파일의 위치를 기준으로 프로젝트의 이미지 파일에 잇는다.
  const resolveImage = (src: string) => {
    const target = active ? resolveHref(active.id, src) : null;
    return target?.kind === "path" ? docs.find((doc) => doc.id === target.path)?.imageUrl : undefined;
  };
  setImageResolver(resolveImage);
  // 링크 대화상자의 책 안 페이지(읽기 순서)와 그 안의 id 위치. 위치는 페이지를 고를 때만 읽는다.
  const linkTargets: LinkTargets = {
    pages: active?.kind === "html" ? pageOptions(docs).map(({ label, value }) => ({ label, href: relativeHref(active.id, value) })) : [],
    anchorsFor: (href) => {
      const target = active ? resolveHref(active.id, href) : null;
      const doc = target?.kind === "path" ? projectState.getState().docs.find((item) => item.id === target.path) : undefined;
      return doc ? anchorsIn(doc.text) : [];
    },
  };
  // 주석 달기(commands/notes). 주석 페이지 이름은 탐색기에 보이는 이름으로 알린다.
  const notes: NoteTools = {
    describe: () => {
      if (!active) return { reason: "열린 파일이 없습니다.", notesName: null };
      const { notes: path, reason } = noteTarget(active.id);
      return { reason, notesName: path ? projectState.getState().docs.find((doc) => doc.id === path)?.name ?? path : null };
    },
    add: (description) => {
      if (editor && active) addNote(editor, active.id, description);
    },
  };
  // 코드 편집의 주석 검사: 주석 페이지에 항목이 없는 링크(lib/notes의 missingNotes).
  setNoteChecker(active?.kind === "html" ? (text) => {
    const notesPath = notesPagePath();
    const notes = notesPath ? projectState.getState().docs.find((doc) => doc.id === notesPath) : undefined;
    if (!notes || notes.id === active.id) return [];
    const name = notes.name;
    return missingNotes({ id: active.id, text }, { id: notes.id, text: notes.text }).map((missing) => ({
      start: missing.anchor.start, end: missing.anchor.openEnd,
      message: missing.anchor.id
        ? `주석 페이지(${name})에 이 링크가 가리키는 항목(#${missing.fragment})이 없습니다.`
        : `주석 페이지(${name})에 항목(#${missing.fragment})이 없습니다. 이 링크에 id를 달면 되돌아오는 링크와 함께 항목을 만들 수 있습니다.`,
      fix: missing.anchor.id ? () => {
        if (createEntry(missing)) workbenchState.getState().setNotice(`${name}에 #${missing.fragment} 항목을 만들었습니다. 설명을 채워 주세요.`);
      } : null,
    }));
  } : null);
  // 코드 편집의 "문서 정렬": <body> 안쪽만 정렬한다. XML 오류나 공백의 뜻을 바꾸는 CSS가 있으면 정렬하지 않고 알린다(7.5).
  setXhtmlFormatter(active?.kind === "html" ? (text) => {
    const reason = formatBlockReason(text, active.id, cssReader(projectState.getState().docs));
    if (reason) {
      workbenchState.getState().setNotice(`문서 정렬을 하지 않았습니다. ${richReasonText(reason)}`);
      return null;
    }
    const parts = splitBody(text)!;
    return joinBody(parts, parts.inner);
  } : null);
  // 파일이나 모드가 바뀔 때만 편집기에 내용을 넣는다. 입력 중에는 다시 넣지 않는다.
  useEffect(() => {
    const { docs } = projectState.getState();
    const doc = docs.find((item) => item.id === activeId);
    entry.current = null;
    if (doc?.kind !== "html" || mode !== "rich" || !editor) return;
    const result = richCheckFor(doc, docs);
    if (!result.ok) return;
    let cancelled = false;
    // 본문이 쓰는 이미지를 먼저 읽어 두어 편집기에 바로 보이게 한다.
    void loadImages(doc).then(() => {
      if (cancelled) return;
      editor.commands.setContent(result.doc.toJSON(), { emitUpdate: false });
      entry.current = { id: doc.id, text: doc.text, parts: result.parts, baseline: result.baseline };
    });
    return () => {
      cancelled = true;
    };
    // 코드 편집에서 차단 이유를 없애 일반 편집이 가능해진 때에도 다시 넣는다(전역 모드는 그대로 "rich"일 수 있음).
  }, [activeId, mode, editor, revision, richReady]);
  // 미리보기 탭의 내용을 고치면 고정한다(VS Code와 같음).
  const activeDirty = active ? isDirtyDoc(active) : false;
  useEffect(() => {
    if (activeDirty && previewId === activeId) pinTab(activeId);
  }, [activeDirty, previewId, activeId, pinTab]);
  useEffect(() => {
    if (active?.kind === "image" && !active.imageUrl) void ensureImage(active.id);
    // 코드 편집 중에도 미리보기에 이미지가 보이게 한다.
    if (active?.kind === "html" && previewOpen) void loadImages(active);
  }, [active, previewOpen]);
  const tabs = tabIds.map((id) => docs.find((doc) => doc.id === id)).filter((doc): doc is Doc => Boolean(doc));
  return (
    <Tabs value={activeId} onValueChange={setActiveId} className="main-column">
      <FileTabs tabs={tabs} codeOnly={codeOnly} previewId={previewId} activeId={activeId} onClose={closeTab} onPin={pinTab} />
      {active ? (
        <EditorArea
          key={revision}
          doc={active}
          mode={blocked ? "code" : mode}
          blockedReason={blocked}
          previewOpen={previewOpen}
          editor={editor}
          linkTargets={linkTargets}
          notes={notes}
          onNotice={(text) => workbenchState.getState().setNotice(text)}
          resolveImage={resolveImage}
          onMode={runCommand}
          onPreview={() => runCommand("preview")}
          onExport={() => runCommand("export")}
          onCodeChange={setText}
        />
      ) : (
        <WelcomeScreen onAddPage={() => addDocument("html")} />
      )}
      {children}
    </Tabs>
  );
}
