import type { LyricsPayload, LineUpdate } from "../shared/types";

export function advanceLyrics(snapshot: LyricsPayload, update: LineUpdate): LyricsPayload | null {
  const { revision, activeIndex, isPlaying, updatedAt } = update;
  if (revision !== snapshot.revision || !Number.isInteger(activeIndex) ||
      activeIndex < -1 || activeIndex >= snapshot.lines.length) return null;
  return { ...snapshot, activeIndex, isPlaying, updatedAt };
}
