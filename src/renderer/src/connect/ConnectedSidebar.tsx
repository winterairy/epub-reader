import { basename } from "../../../shared/paths";
import { Sidebar } from "../components/sidebar/Sidebar";
import { ExplorerPanel } from "../components/sidebar/ExplorerPanel";
import { MediaPanel } from "../components/sidebar/MediaPanel";
import { SearchPanel } from "../components/sidebar/SearchPanel";
import { TemplatesPanel } from "../components/sidebar/TemplatesPanel";
import { addDocument, deleteDocument, importImages, movePage, renamePage, purgeTrash, restoreDocument } from "../commands/items";
import { startNewBook } from "../commands/open-book";
import { runCommand } from "../commands/dispatch";
import type { DocKind } from "../lib/documents";
import { useProject } from "../state/project-state";
import { SIDEBAR_WIDTH, useWorkbench } from "../state/workbench-state";
import { useCodeOnly } from "./use-code-only";

const kindOfRole = (role: string): DocKind => (role === "image" ? "image" : role === "style" ? "css" : "html");

// 사이드바에 배치 상태와 열린 책의 내용, 항목 동작을 잇는다.
export function ConnectedSidebar() {
  const open = useWorkbench((s) => s.sidebarOpen);
  const activity = useWorkbench((s) => s.activity);
  const width = useWorkbench((s) => s.sidebarWidth);
  const activeId = useWorkbench((s) => s.activeId);
  const searchQuery = useWorkbench((s) => s.searchQuery);
  const closeSidebar = useWorkbench((s) => s.closeSidebar);
  const setSidebarWidth = useWorkbench((s) => s.setSidebarWidth);
  const setSearchQuery = useWorkbench((s) => s.setSearchQuery);
  const openDoc = useWorkbench((s) => s.openDoc);
  const previewDoc = useWorkbench((s) => s.previewDoc);
  const title = useProject((s) => s.book.title);
  const docs = useProject((s) => s.docs);
  const trashEntries = useProject((s) => s.trash);
  const codeOnly = useCodeOnly(docs);
  if (!open) return null;
  const trashItems = trashEntries.map((entry) => ({
    id: entry.id, name: entry.displayName ?? basename(entry.originalPath), path: entry.originalPath, kind: kindOfRole(entry.role),
  }));
  return (
    <Sidebar
      activity={activity}
      width={width}
      minWidth={SIDEBAR_WIDTH.min}
      maxWidth={SIDEBAR_WIDTH.max}
      onClose={closeSidebar}
      onResize={setSidebarWidth}
    >
      {activity === "explorer" && (
        <ExplorerPanel title={title} docs={docs} codeOnly={codeOnly} trash={trashItems} activeId={activeId}
          onOpen={previewDoc} onPin={openDoc} onMove={movePage} onRename={renamePage} onAdd={(kind, afterId) => addDocument(kind, afterId)}
          onDuplicate={(id) => {
            const doc = docs.find((item) => item.id === id);
            if (doc) addDocument(doc.kind, id, true);
          }}
          onDelete={(id) => void deleteDocument(id)} onRestore={(id) => void restoreDocument(id)} onPurge={(id) => void purgeTrash(id)}
          onSettings={() => runCommand("settings")} />
      )}
      {activity === "search" && (
        <SearchPanel query={searchQuery} docs={docs} onQueryChange={setSearchQuery} onOpen={previewDoc} />
      )}
      {activity === "media" && (
        <MediaPanel images={docs.filter((doc) => doc.kind === "image")} onAdd={() => void importImages()} onOpen={previewDoc} />
      )}
      {activity === "templates" && <TemplatesPanel onChoose={(template) => void startNewBook(template)} />}
    </Sidebar>
  );
}
