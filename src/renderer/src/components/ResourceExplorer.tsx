import { useRef, useState, type DragEvent } from "react";
import { ContextMenu, DropdownMenu } from "radix-ui";
import { ArrowDownIcon, ArrowUpIcon, CodeBracketIcon, DocumentDuplicateIcon, DocumentTextIcon, PhotoIcon, PlusIcon, TrashIcon } from "@heroicons/react/24/outline";
import { canDelete, isDirtyDoc, type Doc, type DocKind } from "../lib/documents";
import { PageNameDialog } from "./dialogs/PageNameDialog";
import { Button } from "./ui/button";
import { IconButton } from "./IconButton";
import { TrashBin, type TrashItem } from "./TrashBin";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "./ui/alert-dialog";

const groups = [
  { kind: "html", title: "본문", label: "페이지", choice: "책 페이지", add: "페이지 추가", icon: DocumentTextIcon },
  { kind: "css", title: "스타일", label: "CSS", choice: "CSS", add: "CSS 추가", icon: CodeBracketIcon },
  { kind: "image", title: "이미지", label: "이미지", choice: "이미지…", add: "이미지 가져오기…", icon: PhotoIcon },
] as const;

type Side = "before" | "after";

function dropSide(event: DragEvent<HTMLButtonElement>): Side {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
}

export function ResourceExplorer({ title, docs, codeOnly, trash, activeId, onOpen, onPin, onMove, onRename, onAdd, onDuplicate, onDelete, onRestore, onPurge }: {
  title: string;
  docs: Doc[];
  /** 코드 편집 전용인 본문 파일(AC-04-17). */
  codeOnly?: ReadonlySet<string>;
  trash: (TrashItem & { kind: DocKind })[];
  activeId: string;
  /** 한 번 누름: 미리보기 탭으로 연다. */
  onOpen: (id: string) => void;
  /** 두 번 누름: 고정 탭으로 연다. */
  onPin: (id: string) => void;
  onMove: (id: string, target: string, side: Side) => void;
  onRename: (doc: Doc, name: string) => boolean;
  onAdd: (kind: DocKind, afterId?: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onRestore: (id: string) => void;
  onPurge: (id?: string) => void;
}) {
  const [renaming, setRenaming] = useState<Doc | null>(null);
  const counts = new Map<string, number>();
  for (const doc of docs) if (doc.kind === "html") counts.set(doc.name, (counts.get(doc.name) ?? 0) + 1);
  const [deleting, setDeleting] = useState<Doc | null>(null);
  const [expanded, setExpanded] = useState<Record<DocKind, boolean>>({ html: true, css: true, image: true });
  const section = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const dragging = useRef<HTMLButtonElement | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: Side } | null>(null);
  function endDrag() {
    dragging.current = null;
    setDrop(null);
  }
  function move(button: HTMLButtonElement, target: Doc | undefined, side: Side) {
    if (!target || target.role !== "body") return;
    onMove(button.dataset.page!, target.id, side);
    requestAnimationFrame(() => {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "nearest" });
    });
  }
  function add(kind: DocKind, afterId?: string) {
    setExpanded((current) => ({ ...current, [kind]: true }));
    onAdd(kind, afterId);
  }
  const deletingLabel = groups.find((group) => group.kind === deleting?.kind)?.label;
  return (
    <div ref={section}>
      <div className="project-name">
        <span className="project-title">▾ {title || "제목 없는 책"}</span>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <IconButton ref={addButton} label="항목 추가"><PlusIcon aria-hidden="true" /></IconButton>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="page-context-menu" align="end" sideOffset={4}>
              {groups.map(({ kind, choice, icon: Icon }) => (
                <DropdownMenu.Item key={kind} onSelect={() => add(kind)}>
                  <Icon aria-hidden="true" /> {choice}
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {groups.map(({ kind, title: groupTitle, label, add: addLabel, icon: Icon }) => {
        const items = docs.filter((doc) => doc.kind === kind);
        return (
          <details key={kind} className={kind === "html" ? "page-explorer" : undefined}
            open={expanded[kind]} onToggle={(event) => {
              const open = event.currentTarget.open;
              setExpanded((current) => current[kind] === open ? current : { ...current, [kind]: open });
            }}>
            <ContextMenu.Root>
              <ContextMenu.Trigger asChild><summary>{groupTitle}</summary></ContextMenu.Trigger>
              <ContextMenu.Portal>
                <ContextMenu.Content className="page-context-menu">
                  <ContextMenu.Item onSelect={() => add(kind)}><PlusIcon aria-hidden="true" /> {addLabel}</ContextMenu.Item>
                </ContextMenu.Content>
              </ContextMenu.Portal>
            </ContextMenu.Root>
            {items.map((doc, index) => (
              <ContextMenu.Root key={doc.id}>
                <ContextMenu.Trigger asChild>
                  <Button variant="ghost" className={`tree-file ${activeId === doc.id ? "selected" : ""}`}
                    aria-label={doc.name} aria-current={activeId === doc.id ? "page" : undefined}
                    {...(doc.role === "body" && {
                      "data-page": doc.id,
                      "data-drop": drop?.id === doc.id ? drop.side : undefined,
                      "aria-keyshortcuts": "F2 Alt+ArrowUp Alt+ArrowDown",
                      title: `${doc.name} · ${doc.id}\nF2로 표시 이름 변경 · 드래그하거나 Alt + ↑ / ↓ 키로 페이지 이동`,
                      draggable: true,
                      onKeyDown: (event) => {
                        if (event.key === "F2" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                          event.preventDefault();
                          returnFocus.current = event.currentTarget;
                          setRenaming(doc);
                          return;
                        }
                        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                        event.preventDefault();
                        const up = event.key === "ArrowUp";
                        move(event.currentTarget, items[index + (up ? -1 : 1)], up ? "before" : "after");
                      },
                      onDragStart: (event) => {
                        dragging.current = event.currentTarget;
                        event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData("application/x-epub-page", doc.id);
                      },
                      onDragOver: (event) => {
                        if (!dragging.current || dragging.current === event.currentTarget) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setDrop({ id: doc.id, side: dropSide(event) });
                      },
                      onDragLeave: (event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(null);
                      },
                      onDragEnd: endDrag,
                      onDrop: (event) => {
                        if (!dragging.current) return;
                        event.preventDefault();
                        move(dragging.current, doc, dropSide(event));
                        endDrag();
                      },
                    })}
                    onClick={() => onOpen(doc.id)} onDoubleClick={() => onPin(doc.id)} onContextMenu={(event) => { returnFocus.current = event.currentTarget; }}>
                    <Icon className={`file-icon size-4 ${kind === "css" ? "css" : ""}`} aria-hidden="true" />
                    <span className="page-name">{doc.name}</span>
                    {doc.kind === "html" && (counts.get(doc.name) ?? 0) > 1 &&
                      <span className="max-w-1/2 truncate text-muted-foreground" dir="rtl" title={doc.id}><bdi dir="ltr">{doc.id}</bdi></span>}
                    {codeOnly?.has(doc.id) && <span className="code-only-badge" title="코드 편집 전용">코드<span className="sr-only"> 편집 전용</span></span>}
                    {isDirtyDoc(doc) && <span className="dirty-dot" aria-label="저장하지 않음">●</span>}
                  </Button>
                </ContextMenu.Trigger>
                <ContextMenu.Portal>
                  <ContextMenu.Content className="page-context-menu" onCloseAutoFocus={(event) => {
                    if (deleting || renaming) event.preventDefault();
                  }}>
                    <ContextMenu.Item onSelect={() => onOpen(doc.id)}><Icon aria-hidden="true" /> {label} 열기</ContextMenu.Item>
                    {doc.role === "body" && (
                      <>
                        <ContextMenu.Item onSelect={() => setRenaming(doc)}>표시 이름 변경… <kbd>F2</kbd></ContextMenu.Item>
                        <ContextMenu.Item disabled={items[index - 1]?.role !== "body"}
                          onSelect={() => move(returnFocus.current!, items[index - 1], "before")}>
                          <ArrowUpIcon aria-hidden="true" /> 위로 이동 <kbd>Alt + ↑</kbd>
                        </ContextMenu.Item>
                        <ContextMenu.Item disabled={items[index + 1]?.role !== "body"}
                          onSelect={() => move(returnFocus.current!, items[index + 1], "after")}>
                          <ArrowDownIcon aria-hidden="true" /> 아래로 이동 <kbd>Alt + ↓</kbd>
                        </ContextMenu.Item>
                      </>
                    )}
                    <ContextMenu.Item onSelect={() => add(kind, doc.id)}>
                      <PlusIcon aria-hidden="true" /> {kind === "html" ? "다음에 페이지 추가" : addLabel}
                    </ContextMenu.Item>
                    {kind !== "image" && (
                      <ContextMenu.Item onSelect={() => onDuplicate(doc.id)}>
                        <DocumentDuplicateIcon aria-hidden="true" /> {label} 복제
                      </ContextMenu.Item>
                    )}
                    {/* 읽기 순서 밖의 XHTML(목차 문서 등)은 1단계에서 지울 수 없다(AC-01-55). */}
                    {canDelete(doc) && (
                      <>
                        <ContextMenu.Separator />
                        <ContextMenu.Item className="delete-page" onSelect={() => setDeleting(doc)}>
                          <TrashIcon aria-hidden="true" /> {label} 삭제
                        </ContextMenu.Item>
                      </>
                    )}
                  </ContextMenu.Content>
                </ContextMenu.Portal>
              </ContextMenu.Root>
            ))}
            {/* 본문 묶음에는 목차 문서도 있으므로, 읽기 순서의 페이지가 없으면 안내한다(AC-01-22). */}
            {!items.some((doc) => kind !== "html" || doc.role === "body") && (
              <p className="muted sidebar-note">{label}{kind === "html" ? "가" : " 항목이"} 없습니다. 책 제목 옆 + 버튼으로 추가하세요.</p>
            )}
          </details>
        );
      })}
      <TrashBin items={trash} onRestore={(id) => {
        const doc = trash.find((item) => item.id === id);
        if (doc) setExpanded((current) => ({ ...current, [doc.kind]: true }));
        onRestore(id);
      }} onPurge={onPurge} />
      {renaming && <PageNameDialog doc={renaming} onApply={onRename} onClose={() => {
        setRenaming(null);
        requestAnimationFrame(() => returnFocus.current?.focus());
      }} />}
      <AlertDialog open={deleting !== null} onOpenChange={(open) => { if (!open) setDeleting(null); }}>
        <AlertDialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = returnFocus.current;
          if (target?.isConnected) target.focus();
          else (section.current?.querySelector<HTMLButtonElement>('[aria-current="page"]') ?? addButton.current)?.focus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{deletingLabel}를 휴지통으로 이동할까요?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting?.name}을 휴지통으로 옮깁니다. 편집 내용은 보관되며 휴지통에서 복원할 수 있습니다.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>취소</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              if (deleting) onDelete(deleting.id);
              setDeleting(null);
            }}>삭제</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
