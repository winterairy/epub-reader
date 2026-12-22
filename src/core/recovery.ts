// 복구본(design.md 5.4). 사용자 데이터 폴더의 recovery/<키>/ 아래에 둔다. 프로젝트 폴더에는 만들지 않는다(AC-01-48).
// 바뀐 파일 하나만 다시 쓰고, 이미지 바이트는 blobs/에 파일로 둔다.

import { z } from "zod";
import type { FsPort } from "./fs-port";
import { recoveryStateSchema, type RecoveryState, type Result } from "../shared/ipc";
import { fail, ok } from "../shared/ipc";
import { FORMAT_VERSION } from "../shared/limits";
import { decodeText, encodeText, sha256 } from "../shared/text-codec";
import { FsError } from "./fs-port";

const metaSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  projectDisplayPath: z.string().max(2048),
  updatedAt: z.iso.datetime(),
  state: recoveryStateSchema,
  files: z.record(z.string(), z.object({ blob: z.string().regex(/^[a-f0-9]{16,64}\.txt$/), baseHash: z.string().max(64) }).strict()),
  staged: z.record(z.string(), z.object({ blob: z.string().regex(/^[a-f0-9-]{36}$/), suggestedPath: z.string(), displayName: z.string() }).strict()).optional(),
}).strict();
type Meta = z.infer<typeof metaSchema>;

export type RecoverySummary = { updatedAt: string; fileCount: number; changedOutside: string[] };

/** 프로젝트 폴더 실제 경로에서 복구본 키를 만든다. Windows는 소문자로 바꾼 뒤(5.4). */
export async function recoveryKey(realPath: string, caseInsensitive: boolean): Promise<string> {
  return sha256(encodeText(caseInsensitive ? realPath.toLowerCase() : realPath));
}

export class RecoveryStore {
  private queue: Promise<unknown> = Promise.resolve();
  private dir: string;

  constructor(private userData: FsPort, key: string, private projectDisplayPath: string) {
    this.dir = `recovery/${key}`;
  }

  /** 쓰기를 한 줄로 세운다. 지우기도 진행 중인 쓰기가 끝난 뒤에(4.4의 3). */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async readMeta(): Promise<Meta | null> {
    const path = `${this.dir}/meta.json`;
    if ((await this.userData.stat(path))?.kind !== "file") return null;
    try {
      const parsed = metaSchema.safeParse(JSON.parse(new TextDecoder().decode(await this.userData.readBytes(path))));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async put(path: string, bytes: Uint8Array): Promise<void> {
    const target = `${this.dir}/${path}`;
    if ((await this.userData.stat(target))?.kind === "file") await this.userData.replace(target, bytes);
    else await this.userData.writeNew(target, bytes);
  }

  private async writeMeta(meta: Meta): Promise<void> {
    await this.put("meta.json", encodeText(JSON.stringify({ ...meta, updatedAt: new Date().toISOString() })));
  }

  private empty(): Meta {
    return { formatVersion: FORMAT_VERSION, projectDisplayPath: this.projectDisplayPath, updatedAt: new Date().toISOString(),
      state: { book: null, creates: [] }, files: {}, staged: {} };
  }

  private wrap<T>(task: () => Promise<T>): Promise<Result<T>> {
    return this.serial(async () => {
      try {
        return ok(await task());
      } catch (error) {
        if (error instanceof FsError) return { ok: false as const, error: error.toAppError() };
        return fail("IO_ERROR");
      }
    });
  }

  /** 파일 하나의 편집 내용을 보관한다. text가 null이면 그 파일의 복구 내용을 지운다. baseHash는 처음 보관할 때의 디스크 내용. */
  putText(path: string, text: string | null, diskBytes: () => Promise<Uint8Array | null>): Promise<Result<void>> {
    return this.wrap(async () => {
      const meta = (await this.readMeta()) ?? this.empty();
      const blob = `${(await sha256(encodeText(path))).slice(0, 32)}.txt`;
      if (text === null) {
        if (!meta.files[path]) return;
        delete meta.files[path];
        await this.userData.remove(`${this.dir}/${blob}`).catch(() => undefined);
      } else {
        if (!meta.files[path]) {
          const bytes = await diskBytes();
          meta.files[path] = { blob, baseHash: bytes ? await sha256(bytes) : "" };
        }
        await this.put(blob, encodeText(text));
      }
      await this.writeMeta(meta);
    });
  }

  putState(state: RecoveryState): Promise<Result<void>> {
    return this.wrap(async () => {
      const meta = (await this.readMeta()) ?? this.empty();
      meta.state = recoveryStateSchema.parse(state);
      // 보관한 이미지 가운데 더는 새 파일 목록에 없는 것은 지운다.
      const live = new Set(meta.state.creates.flatMap((create) => (create.role === "image" ? [create.stageId] : [])));
      for (const [stageId, value] of Object.entries(meta.staged ?? {}))
        if (!live.has(stageId)) {
          await this.userData.remove(`${this.dir}/blobs/${value.blob}`).catch(() => undefined);
          delete meta.staged![stageId];
        }
      await this.writeMeta(meta);
    });
  }

  /** 고른 이미지를 바로 복구본에 복사해 둔다(renderer를 거치지 않음). */
  putImage(image: { stageId: string; suggestedPath: string; displayName: string }, bytes: Uint8Array): Promise<Result<void>> {
    return this.wrap(async () => {
      const meta = (await this.readMeta()) ?? this.empty();
      await this.put(`blobs/${image.stageId}`, bytes);
      meta.staged = { ...(meta.staged ?? {}), [image.stageId]: { blob: image.stageId, suggestedPath: image.suggestedPath, displayName: image.displayName } };
      await this.writeMeta(meta);
    });
  }

  load(): Promise<Result<{ state: RecoveryState; texts: Record<string, string>; images: { stageId: string; suggestedPath: string; displayName: string; bytes: Uint8Array }[] }>> {
    return this.wrap(async () => {
      const meta = await this.readMeta();
      if (!meta) return { state: { book: null, creates: [] }, texts: {}, images: [] };
      const texts: Record<string, string> = {};
      for (const [path, value] of Object.entries(meta.files)) {
        const decoded = decodeText(await this.userData.readBytes(`${this.dir}/${value.blob}`));
        if (decoded) texts[path] = decoded.text;
      }
      const images = [];
      for (const [stageId, value] of Object.entries(meta.staged ?? {})) {
        const bytes = await this.userData.readBytes(`${this.dir}/blobs/${value.blob}`).catch(() => null);
        if (bytes) images.push({ stageId, suggestedPath: value.suggestedPath, displayName: value.displayName, bytes });
      }
      return { state: meta.state, texts, images };
    });
  }

  discard(): Promise<Result<void>> {
    return this.wrap(() => this.userData.removeDir(this.dir));
  }

  /** 열 때 복구를 제안할지(ProjectSnapshot.recovery). 보관된 것이 없으면 null. */
  async summary(diskBytes: (path: string) => Promise<Uint8Array | null>): Promise<RecoverySummary | null> {
    const meta = await this.serial(() => this.readMeta());
    if (!meta) return null;
    const paths = Object.keys(meta.files);
    if (!paths.length && !meta.state.book && !meta.state.creates.length && !meta.state.pageOrder && !meta.state.displayNameChanges?.length) return null;
    const changedOutside: string[] = [];
    for (const path of paths) {
      const bytes = await diskBytes(path).catch(() => null);
      if (!bytes || (await sha256(bytes)) !== meta.files[path].baseHash) changedOutside.push(path);
    }
    return { updatedAt: meta.updatedAt, fileCount: paths.length, changedOutside };
  }
}

/**
 * D-19: 방금 만든 프로젝트 폴더의 키에 예전 책의 복구본이 남아 있으면, 지우지 않고 `recovery/<키>.archived-<시각>/`로 옮긴다.
 * 새 책의 복구본이 그 자리에 쓰여 옛 복구본을 덮어쓰지 않게 하기 위해서다. 정리는 TASK-05.
 */
export async function archiveRecovery(userData: FsPort, key: string): Promise<void> {
  const dir = `recovery/${key}`;
  const files = (await userData.listFiles()).filter((file) => file.path.startsWith(`${dir}/`));
  if (!files.length) return;
  const target = `recovery/${key}.archived-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  for (const file of files) await userData.writeNew(`${target}/${file.path.slice(dir.length + 1)}`, await userData.readBytes(file.path));
  await userData.removeDir(dir);
}
