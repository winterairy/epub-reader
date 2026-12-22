import { CodeBracketIcon, DocumentTextIcon, PhotoIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { isDirtyDoc, type Doc } from "../../lib/documents";
import { TabsList, TabsTrigger } from "../ui/tabs";
import { IconButton } from "../IconButton";

// 열린 파일의 탭. 바깥의 Tabs(편집 영역 전체)가 활성 탭을 정한다.
export function FileTabs({ tabs, codeOnly, previewId, activeId, onClose, onPin }: {
  tabs: Doc[];
  codeOnly: ReadonlySet<string>;
  /** 미리보기 탭. 이름을 기울여 보이고, 두 번 누르면 고정한다. */
  previewId: string | null;
  onPin: (id: string) => void;
  activeId: string;
  onClose: (id: string) => void;
}) {
  return (
    <TabsList className="file-tabs" aria-label="파일 탭" variant="line">
      {tabs.map((doc) => (
        <div
          key={doc.id}
          className={`file-tab ${activeId === doc.id ? "selected" : ""}`}
        >
          <TabsTrigger title={`${doc.name} · ${doc.id}`} value={doc.id} className={previewId === doc.id ? "italic" : undefined} onDoubleClick={() => onPin(doc.id)}>
            {doc.kind === "image" ? <PhotoIcon aria-hidden="true" /> : doc.kind === "css" ? <CodeBracketIcon aria-hidden="true" /> : <DocumentTextIcon aria-hidden="true" />} <span className="max-w-56 truncate">{doc.name}</span>
            {codeOnly?.has(doc.id) && <span className="code-only-badge" title="코드 편집 전용">코드<span className="sr-only"> 편집 전용</span></span>}
            {previewId === doc.id && <span className="sr-only"> (미리보기)</span>}
            {isDirtyDoc(doc) && " ●"}
          </TabsTrigger>
          <IconButton
            label={`${doc.name} 닫기`}
            onClick={() => onClose(doc.id)}
          >
            <XMarkIcon aria-hidden="true" />
          </IconButton>
        </div>
      ))}
    </TabsList>
  );
}
