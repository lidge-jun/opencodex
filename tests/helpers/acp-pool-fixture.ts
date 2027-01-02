import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

export class FakeAgyChild extends EventEmitter {
stdin = new PassThrough();
stdout = new PassThrough();
stderr = new PassThrough();
pid = 7171;
exitCode: number | null = null;
signalCode: NodeJS.Signals | null = null;

kill(): boolean { return true; }

emitFrame(frame: Record<string, unknown>): void {
  this.stdout.write(`${JSON.stringify(frame)}\n`);
}

finishExit(): void {
  this.exitCode = 0;
  this.stdout.end();
  this.emit("exit", 0, null);
  this.emit("close", 0, null);
}
}

const roots: string[] = [];

export function createTestRoot(prefix: string): string {
const root = mkdtempSync(join(tmpdir(), prefix));
roots.push(root);
return root;
}

export function restoreFixture() {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
}
