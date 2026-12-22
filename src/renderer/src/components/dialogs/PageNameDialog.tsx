import { useRef, useState } from "react";
import { pageDisplayName } from "../../../../shared/ipc";
import { basename } from "../../../../shared/paths";
import type { Doc } from "../../lib/documents";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

export function PageNameDialog({ doc, onApply, onClose }: {
  doc: Doc;
  onApply: (doc: Doc, name: string) => boolean;
  onClose: () => void;
}) {
  const [value, setValue] = useState(doc.name);
  const [failed, setFailed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const filename = basename(doc.id);
  const name = value.trim();
  const error = !name ? "표시 이름을 입력하세요." : name.length > 200 ? "200자 이내로 입력하세요."
    : !pageDisplayName.safeParse(name).success ? "제어 문자는 사용할 수 없습니다." : "";
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="link-dialog" onOpenAutoFocus={(event) => {
        event.preventDefault();
        input.current?.select();
      }}>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (error) return;
          if (onApply(doc, name)) onClose();
          else setFailed(true);
        }}>
          <DialogHeader>
            <DialogTitle>페이지 표시 이름 변경</DialogTitle>
            <DialogDescription>책 탐색기와 탭에 표시할 이름입니다. 파일 이름과 목차는 그대로 유지됩니다.</DialogDescription>
          </DialogHeader>
          <div className="link-fields">
            <Label htmlFor="page-display-name">표시 이름</Label>
            <Input ref={input} id="page-display-name" value={value} aria-invalid={!!error}
              aria-describedby="page-name-path page-name-error"
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
              }}
              onChange={(event) => { setValue(event.target.value); setFailed(false); }} />
            <div id="page-name-error" role="alert" className="text-destructive">
              {error || (failed && "페이지 상태가 바뀌었습니다. 창을 닫고 다시 시도하세요.")}
            </div>
            <div id="page-name-path" className="max-h-24 overflow-auto break-all text-muted-foreground">{doc.id}</div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" className="mr-auto" onClick={() => setValue(filename)}>파일 이름으로 표시</Button>
            <Button type="button" variant="ghost" onClick={onClose}>취소</Button>
            <Button type="submit" disabled={!!error}>변경</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
