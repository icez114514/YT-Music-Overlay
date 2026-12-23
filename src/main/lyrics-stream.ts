import type { LyricsPayload, LineUpdate } from "../shared/types";

export function advanceLyrics(snapshot: LyricsPayload, update: LineUpdate): LyricsPayload | null {
  const { revision, activeIndex, isPlaying, updatedAt } = update;
  if (revision !== snapshot.revision || !Number.isInteger(activeIndex) ||
      activeIndex < -1 || activeIndex >= snapshot.lines.length) return null;
  return { ...snapshot, activeIndex, isPlaying, updatedAt };
}

// Track a pending reveal separately so a rapid hide invalidates its acknowledgement.
export class OverlayDelivery {
  private serial = 0;
  private pending = 0;

  begin(): number {
    return this.pending = ++this.serial;
  }

  cancel(): void {
    this.pending = 0;
  }

  canSend(visible: boolean): boolean {
    return visible || this.pending !== 0;
  }

  accept(serial: number): boolean {
    if (!this.pending || serial !== this.pending) return false;
    this.cancel();
    return true;
  }
}
