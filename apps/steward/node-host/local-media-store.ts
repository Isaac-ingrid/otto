import { constants } from "node:fs";
import { mkdir, open, lstat, realpath, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkSpan, mediaKey, type MediaStore } from "../src/media-store.ts";

export class LocalMediaStore implements MediaStore {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }
  private async path(id: string) {
    const file = resolve(this.root, mediaKey(id));
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if ((await lstat(this.root)).isSymbolicLink()) throw new Error("unsafe media root");
    return file;
  }
  async put(id: string, bytes: Uint8Array) {
    checkSpan(0, bytes.length);
    await writeFile(await this.path(id), bytes, { flag: "wx", mode: 0o600 });
  }
  private async safeOpen(id: string) {
    const file = await this.path(id);
    try {
      const stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (await realpath(file)) !== resolve(await realpath(this.root), mediaKey(id))
      )
        throw new Error("unsafe media path");
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const actual = await handle.stat();
      if (actual.ino === stat.ino && actual.dev === stat.dev && actual.isFile()) return handle;
      await handle.close();
      throw new Error("media file replaced");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async openRange(id: string, start: number, length: number) {
    checkSpan(start, length);
    const handle = await this.safeOpen(id);
    if (!handle) return null;
    try {
      const bytes = new Uint8Array(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(bytes, offset, length - offset, start + offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      return bytes;
    } finally {
      await handle.close();
    }
  }
  async delete(id: string) {
    try {
      await unlink(await this.path(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async stats(id: string) {
    const handle = await this.safeOpen(id);
    if (!handle) return null;
    try {
      return { byteLength: (await handle.stat()).size };
    } finally {
      await handle.close();
    }
  }
}
