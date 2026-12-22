import type { RecoveryState } from "../../../shared/ipc";
import { RECOVERY_IDLE_MS, RECOVERY_MAX_INTERVAL_MS } from "../../../shared/limits";
import { buildSaveRequest } from "./save";
import { isDirty, projectState, sameBook, type ProjectState } from "../state/project-state";
import { projectStore } from "../store";

// 복구본 보관(design.md 5.1, 5.4): 바뀐 파일만, 입력이 멈춘 뒤 1초 또는 계속 입력 중이면 5초마다.
// 구조 변경(새 파일, 책 정보)은 바로. 미저장 여부는 창 닫기 판단을 위해 store에 알린다(4.4).

const project = () => projectState.getState();

export function startRecoverySync(): () => void {
  let pending = new Set<string>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let first: number | null = null;
  let lastState = "";
  let lastDirty = false;

  function stateOf(): RecoveryState {
    const request = buildSaveRequest();
    const { book, savedBook } = project();
    return { book: sameBook(book, savedBook) ? null : book, creates: request?.creates ?? [], pageOrder: request?.pageOrder, displayNameChanges: request?.displayNameChanges };
  }

  async function flush() {
    clearTimeout(idle);
    idle = undefined;
    first = null;
    const { open, docs } = project();
    if (!open) return;
    const paths = pending;
    pending = new Set();
    const store = projectStore();
    let failed = false;
    for (const path of paths) {
      const doc = docs.find((item) => item.id === path);
      if (doc?.isNew) continue;
      const text = doc && doc.text !== doc.saved ? doc.text : null;
      const result = await store.recoveryPut({ sessionId: open.sessionId, path, text });
      if (!result.ok && result.error.code !== "STALE_SESSION") {
        failed = true;
        pending.add(path);
      }
    }
    const state = JSON.stringify(stateOf());
    if (state !== lastState) {
      const result = await store.recoveryPutState({ sessionId: open.sessionId, state: JSON.parse(state) as RecoveryState });
      if (result.ok) lastState = state;
      else if (result.error.code !== "STALE_SESSION") failed = true;
    }
    if (project().open?.sessionId === open.sessionId) project().setRecoveryFailed(failed);
  }

  function schedule(immediate: boolean) {
    const now = Date.now();
    first ??= now;
    clearTimeout(idle);
    const wait = immediate ? 0 : Math.min(RECOVERY_IDLE_MS, Math.max(0, first + RECOVERY_MAX_INTERVAL_MS - now));
    idle = setTimeout(() => void flush(), wait);
  }

  const unsubscribe = projectState.subscribe((next: ProjectState, previous: ProjectState) => {
    const dirty = isDirty(next);
    if (dirty !== lastDirty) {
      lastDirty = dirty;
      void projectStore().setDirty({ dirty });
    }
    if (next.open?.sessionId !== previous.open?.sessionId) {
      // 책이 바뀌면 이전 책의 대기 중인 보관은 버린다(늦게 도착해도 STALE_SESSION으로 거부됨).
      clearTimeout(idle);
      pending = new Set();
      first = null;
      lastState = JSON.stringify({ book: null, creates: [] });
      return;
    }
    if (next.docs === previous.docs && next.book === previous.book) return;
    const before = new Map(previous.docs.map((doc) => [doc.id, doc]));
    let structural = !sameBook(next.book, previous.book) || next.savedOrder !== previous.savedOrder
      || next.docs.length !== previous.docs.length || next.docs.some((doc, index) => doc.id !== previous.docs[index].id);
    for (const doc of next.docs) {
      const old = before.get(doc.id);
      if (!old) { structural = true; continue; }
      if (doc.name !== old.name || doc.savedName !== old.savedName) structural = true;
      if (old.text !== doc.text || old.saved !== doc.saved) {
        pending.add(doc.id);
      }
    }
    for (const doc of previous.docs) if (!next.docs.some((item) => item.id === doc.id)) pending.add(doc.id);
    schedule(structural);
  });
  return () => {
    unsubscribe();
    clearTimeout(idle);
  };
}
