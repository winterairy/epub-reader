import type { Doc, DocKind } from "../../lib/documents";
import type { TrashItem } from "../TrashBin";
import { ResourceExplorer } from "../ResourceExplorer";
import { Button } from "../ui/button";

// 책 탐색기 사이드바: 항목 목록과 휴지통, 책 정보 설정 버튼.
export function ExplorerPanel({ title, docs, codeOnly, trash, activeId, onOpen, onPin, onMove, onRename, onAdd, onDuplicate, onDelete, onRestore, onPurge, onSettings }: {
  title: string;
  docs: Doc[];
  codeOnly: ReadonlySet<string>;
  trash: (TrashItem & { kind: DocKind })[];
  activeId: string;
  onOpen: (id: string) => void;
  onPin: (id: string) => void;
  onMove: (id: string, target: string, side: "before" | "after") => void;
  onRename: (doc: Doc, name: string) => boolean;
  onAdd: (kind: DocKind, afterId?: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onRestore: (id: string) => void;
  onPurge: (id?: string) => void;
  onSettings: () => void;
}) {
  return (
    <>
      <ResourceExplorer title={title} docs={docs} codeOnly={codeOnly} trash={trash} activeId={activeId}
        onOpen={onOpen} onPin={onPin} onMove={onMove} onRename={onRename} onAdd={onAdd} onDuplicate={onDuplicate} onDelete={onDelete} onRestore={onRestore} onPurge={onPurge} />
      <Button variant="ghost" className="sidebar-action" onClick={onSettings}>
        책 정보 설정
      </Button>
    </>
  );
}
