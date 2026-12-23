/** Serial frame work, including actions ordered at an already received byte boundary. */
export class CursorFrameWork {
  current: Promise<void> = Promise.resolve();
  private snapshots: { bytes: number; run: () => void }[] = [];

  constructor(private readonly fail: (error: unknown) => void) {}

  afterReceived(backlogBytes: number, run: () => void): void {
    if (backlogBytes === 0) this.append(run);
    else this.snapshots.push({ bytes: backlogBytes, run });
  }

  frame(wireBytes: number, run: () => Promise<void>): void {
    // Filling a partial frame after a timer fires puts that frame after the timer.
    for (const snapshot of this.snapshots) snapshot.bytes -= wireBytes;
    while (this.snapshots.length && this.snapshots[0]!.bytes < 0) this.append(this.snapshots.shift()!.run);
    this.append(run);
    while (this.snapshots.length && this.snapshots[0]!.bytes === 0) this.append(this.snapshots.shift()!.run);
  }

  noCompleteFrameRemaining(): void {
    // Only an incomplete suffix (or nothing) is left. No timer waits for new socket input.
    for (const snapshot of this.snapshots.splice(0)) this.append(snapshot.run);
  }

  private append(run: () => void | Promise<void>): void {
    this.current = this.current.then(run).catch(this.fail);
  }
}
