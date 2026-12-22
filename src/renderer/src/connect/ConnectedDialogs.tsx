import { AUTO_NOTES, StudioDialogs } from "../components/StudioDialogs";
import { errorText } from "../commands/errors";
import { pageOptions, type Doc } from "../lib/documents";
import { findNotesPage } from "../lib/notes";
import { createFromDialog, openRecentItem } from "../commands/open-book";
import { changedDocs } from "../lib/diff-docs";
import { projectState, useProject } from "../state/project-state";
import { reviewDemoState, useReviewDemo, type ExportFormat } from "../state/review-demo-state";
import { dialogReturnFocus, useWorkbench, workbenchState } from "../state/workbench-state";
import { projectStore } from "../store";

const workbench = () => workbenchState.getState();

/** 주석 페이지 선택지: 앱이 찾기(찾은 페이지 이름을 함께 보임)와 본문 페이지들. */
function notesOptions(docs: Doc[]): { value: string; label: string }[] {
  const pages = docs.filter((doc) => doc.role === "body");
  const found = findNotesPage(pages.map((doc) => ({ id: doc.id, text: doc.text })));
  const options = pageOptions(pages);
  const foundName = options.find((option) => option.value === found)?.label;
  return [
    { value: AUTO_NOTES, label: foundName ? `앱이 찾기 (지금: ${foundName})` : "앱이 찾기 (없으면 caption.xhtml을 만듦)" },
    ...options,
  ];
}

/** 주석 페이지 선택이 바뀌었으면 project.json에 바로 쓴다. */
async function applyNotesPage(value: string | undefined): Promise<void> {
  const { open, notesPage } = projectState.getState();
  const path = !value || value === AUTO_NOTES ? null : value;
  if (!open || path === notesPage) return;
  const result = await projectStore().setNotesPage({ sessionId: open.sessionId, path });
  if (projectState.getState().open?.sessionId !== open.sessionId) return;
  if (!result.ok) {
    workbench().setNotice(`주석 페이지 선택을 저장하지 못했습니다: ${errorText(result.error)}`);
    return;
  }
  projectState.getState().setNotesPage(path);
}

// 대화상자에 열린 종류·입력값·최근 목록·내보내기 데모 상태를 잇는다.
export function ConnectedDialogs() {
  const kind = useWorkbench((s) => s.dialog);
  const draft = useWorkbench((s) => s.draft);
  const setDraft = useWorkbench((s) => s.setDraft);
  const closeDialog = useWorkbench((s) => s.closeDialog);
  const format = useReviewDemo((s) => s.format);
  const baseline = useReviewDemo((s) => s.baseline);
  const setFormat = useReviewDemo((s) => s.setFormat);
  const docs = useProject((s) => s.docs);
  const recent = useProject((s) => s.recent);
  const busy = useProject((s) => s.busy);
  const browser = projectStore().kind === "browser";
  return (
    <StudioDialogs
      kind={kind}
      draft={draft}
      notesOptions={kind === "settings" ? notesOptions(docs) : []}
      locationHint={browser ? "브라우저 개발 모드: 브라우저 저장소의 가상 폴더에 만듭니다." : "책 만들기를 누르면 책 폴더를 만들 위치를 고릅니다."}
      recent={recent}
      busy={busy}
      returnFocus={dialogReturnFocus}
      onChange={setDraft}
      exportInfo={{ format, changedCount: changedDocs(docs, baseline ?? {}).length, first: !baseline }}
      onFormatChange={(value) => setFormat(value as ExportFormat)}
      onExport={() => {
        reviewDemoState.getState().recordExport(projectState.getState().docs);
        workbench().setNotice(`${reviewDemoState.getState().format} 내보내기 흐름을 확인했습니다. 실제 파일은 생성하지 않았습니다.`);
        workbench().openPanel("history");
        workbench().closeDialog();
      }}
      onReviewChanges={() => {
        closeDialog();
        workbench().openPanel("changes");
      }}
      onClose={closeDialog}
      onCreate={() => void createFromDialog()}
      onApply={() => {
        const { draft } = workbench();
        const current = projectState.getState().book;
        projectState.getState().setBook({ title: draft.title.trim() || current.title, author: draft.author.trim(), language: draft.language });
        closeDialog();
        workbench().setNotice("책 정보를 바꿨습니다. 저장하면 책 정보 파일(OPF)에 반영됩니다.");
        void applyNotesPage(draft.notesPage);
      }}
      onOpenRecent={(id) => void openRecentItem(id)}
      onImport={() => workbench().setNotice("DOCX 가져오기 화면 데모입니다. 파일은 읽지 않았습니다.")}
    />
  );
}
