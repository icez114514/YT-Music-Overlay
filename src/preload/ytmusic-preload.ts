import { ipcRenderer } from "electron";
import { LyricsPayload, LyricLine, LyricsStatus, PlayerState } from "../shared/types";

const ACTIVE_LINE_HINTS = [
  "selected",
  "active",
  "current",
  "highlight",
  "playing",
  "focused"
];

let lastSignature = "";
let lastSnapshot: LyricsPayload | undefined;
let revision = 0;
let lastPlayerStateSignature = "";
let lastTrackKey = "";
let lastSource: WeakRef<Element> | undefined;
let lastFirstLine: WeakRef<Element> | undefined;
let firstTextAtLoad = "";
let loadingTimer: number | undefined;
let trackLoadingUntil = 0;
let publishTimer: number | null = null;
let playerStateTimer: number | null = null;
const crossScriptTitleMatchCache = new Map<string, boolean>();
let lastValidatedTitlePair = "";
let lastValidatedTitlePairMatches = false;

function cleanText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function isInstrumentalText(text: string): boolean {
  return /^(?:[\u266a\u266b\u266c]+|instrumental|\u9593\u594f|\u7eaf\u97f3\u4e50|\u7d14\u97f3\u6a02)$/i.test(text.trim());
}

function isInstrumentalElement(_element: Element, text: string): boolean {
  return isInstrumentalText(cleanText(text));
}

function hasEmptyInstrumentalClass(element: Element, text: string): boolean {
  if (cleanText(text)) {
    return false;
  }

  return Array.from(element.classList).some((className) => {
    const normalized = className.toLowerCase();
    return normalized.includes("instrumental") && !normalized.includes("non-instrumental");
  });
}

function readBetterLyricsTime(element: Element): number | undefined {
  const timedElement = element.hasAttribute("data-time")
    ? element
    : element.querySelector("[data-time]");
  const rawValue = timedElement?.getAttribute("data-time");
  if (!rawValue) {
    return undefined;
  }

  const value = Number(rawValue);
  return Number.isFinite(value) ? value : undefined;
}

let boundaryTimer: number | undefined;
let waitingForMedia = false;

type SourceLine = LyricLine & { background?: boolean };

function chooseLine(lines: SourceLine[], container: Element | null): number {
  const media = document.querySelector<HTMLMediaElement>("video, audio");
  if (!media || !Number.isFinite(media.currentTime)) return lines.findIndex(line => line.active);
  const root = container?.matches(".blyrics-container") ? container : container?.querySelector(".blyrics-container");
  // Better Lyrics has already mapped each data-time to the selected audio/video version.
  const key = root?.getAttribute("data-sync") === "richsync" ? "--blyrics-richsync-timing-offset" : "--blyrics-timing-offset";
  const value = root ? getComputedStyle(root).getPropertyValue(key).trim() : "";
  const offset = (parseFloat(value) || 0) / (value.endsWith("ms") ? 1000 : 1);
  const now = media.currentTime + offset;
  let next = Infinity;
  let selected = -1;
  lines.forEach((line, index) => {
    if (!line.active) return;
    if (line.time !== undefined && line.time > now) {
      next = Math.min(next, line.time);
    } else if (selected < 0 ||
      (lines[selected].background && !line.background) ||
      (Boolean(lines[selected].background) === Boolean(line.background) &&
        line.time !== undefined && line.time > (lines[selected].time ?? -Infinity))) {
      selected = index;
    }
  });
  // Recheck the actual media clock once at the next marked boundary, never advance on wall time.
  if (Number.isFinite(next) && !media.paused && !media.seeking && !waitingForMedia && media.playbackRate > 0) {
    const start = media.currentTime;
    boundaryTimer = window.setTimeout(() => {
      if (media.currentTime !== start) schedulePublish(0);
    }, Math.ceil((next - now) * 1000 / media.playbackRate) + 5);
  }
  return selected;
}

function extractBetterLyricsText(element: Element): string {
  const hasWords = Boolean(element.querySelector(".blyrics--word"));
  const pieces: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!hasWords || !node.textContent?.trim()) pieces.push(node.textContent ?? "");
      return;
    }
    if (!(node instanceof Element)) return;
    const before = pieces.length;
    if (node.matches(".blyrics--word")) {
      pieces.push(node.textContent || node.getAttribute("data-content") || "");
    } else {
      for (const child of Array.from(node.childNodes)) walk(child);
    }
    if (pieces.length > before && node.classList.contains("blyrics--has-trailing-space")) {
      pieces.push(" ");
    }
  };

  walk(element);
  return cleanText(pieces.join(""));
}

function firstText(selectors: string[]): string {
  for (const selector of selectors) {
    const text = cleanText(document.querySelector(selector)?.textContent);
    if (text) {
      return text;
    }
  }
  return "";
}

function normalizeTrackText(value: string): string {
  return cleanText(value)
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");
}

function sameTrackText(left: string, right: string): boolean {
  const normalizedLeft = normalizeTrackText(left);
  const normalizedRight = normalizeTrackText(right);
  if (!normalizedLeft || !normalizedRight) {
    return false;
  }

  if (normalizedLeft === normalizedRight) {
    return true;
  }

  const shorter = normalizedLeft.length <= normalizedRight.length ? normalizedLeft : normalizedRight;
  const longer = normalizedLeft.length > normalizedRight.length ? normalizedLeft : normalizedRight;
  return shorter.length >= 6 && longer.includes(shorter);
}

function titleContainsTrackText(left: string, right: string): boolean {
  const normalizedLeft = normalizeTrackText(left);
  const normalizedRight = normalizeTrackText(right);
  if (!normalizedLeft || !normalizedRight) {
    return false;
  }

  const shorter = normalizedLeft.length <= normalizedRight.length ? normalizedLeft : normalizedRight;
  const longer = normalizedLeft.length > normalizedRight.length ? normalizedLeft : normalizedRight;
  if (longer.includes(shorter)) {
    return true;
  }

  const cacheKey = `${left}\n${right}`;
  const cached = crossScriptTitleMatchCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let matches = false;
  try {
    matches = ipcRenderer.sendSync("ytmusic:titles-match", left, right) === true;
  } catch {
    matches = false;
  }
  if (crossScriptTitleMatchCache.size >= 64) {
    const oldestKey = crossScriptTitleMatchCache.keys().next().value;
    if (oldestKey !== undefined) {
      crossScriptTitleMatchCache.delete(oldestKey);
    }
  }
  crossScriptTitleMatchCache.set(cacheKey, matches);
  return matches;
}

function splitSubtitle(value: string): string[] {
  return cleanText(value)
    .split(/\s*[\u2022\u00b7]\s*/)
    .map((part) => cleanText(part))
    .filter(Boolean);
}

function readTrackInfo(): {
  title: string;
  artist: string;
  album: string;
  betterTitle: string;
  playerTitle: string;
  betterArtist: string;
  playerArtist: string;
} {
  const betterTitle = firstText(["#blyrics-title", ".blyrics-title"]);
  const playerTitle = firstText([
    "ytmusic-player-bar .title",
    "ytmusic-player-bar yt-formatted-string.title",
    ".content-info-wrapper .title"
  ]);
  const subtitle = firstText([
    "ytmusic-player-bar .subtitle",
    "ytmusic-player-bar .subtitle yt-formatted-string",
    ".content-info-wrapper .subtitle"
  ]);
  const subtitleParts = splitSubtitle(subtitle);
  const betterArtist = firstText(["#blyrics-artist", ".blyrics-artist"]);
  const betterAlbum = firstText(["#blyrics-album", ".blyrics-album"]);

  return {
    title: playerTitle || betterTitle,
    artist: subtitleParts[0] || betterArtist,
    album: subtitleParts.slice(1).join(" \u2022 ") || betterAlbum,
    betterTitle,
    playerTitle,
    betterArtist,
    playerArtist: subtitleParts[0] || ""
  };
}

function isBetterLyricsTrackStale(
  container: Element | null,
  track: { betterTitle: string; playerTitle: string; betterArtist: string; playerArtist: string }
): boolean {
  const hasBetterLyrics = Boolean(container?.matches(".blyrics-container") || container?.querySelector(".blyrics-container"));
  if (!hasBetterLyrics || !track.playerTitle || !track.betterTitle) {
    return false;
  }

  const titlePair = `${track.betterTitle}\n${track.playerTitle}`;
  if (titlePair !== lastValidatedTitlePair) {
    lastValidatedTitlePair = titlePair;
    lastValidatedTitlePairMatches = titleContainsTrackText(track.betterTitle, track.playerTitle);
  }

  return !lastValidatedTitlePairMatches;
}

function updateTrack(track: ReturnType<typeof readTrackInfo>, container: Element | null): boolean {
  const root = container?.matches(".blyrics-container") ? container : container?.querySelector(".blyrics-container");
  const playerId = document.documentElement.dataset.ytmoVideoId;
  const resultId = root?.getAttribute("data-ytmo-video-id");
  const key = playerId || normalizeTrackText(track.playerTitle || track.title);
  if (key && key !== lastTrackKey) {
    lastTrackKey = key;
    lastSignature = "";
    trackLoadingUntil = Date.now() + 12000;
    window.clearTimeout(loadingTimer);
    loadingTimer = window.setTimeout(() => schedulePublish(0), 12005);
  }
  if (!root) return false;
  if (playerId && resultId) return resultId !== playerId;
  if (isBetterLyricsTrackStale(container, track)) return true;

  // Without result IDs, don't relabel the last accepted DOM while metadata is changing.
  if (lastSource?.deref() === root && sourceKey !== key && lastFirstLine?.deref() === root.firstElementChild &&
      firstTextAtLoad === root.firstElementChild?.textContent) return true;
  if (root.firstElementChild && (lastSource?.deref() !== root || lastFirstLine?.deref() !== root.firstElementChild || sourceKey !== key)) {
    sourceKey = key;
    lastSource = new WeakRef(root);
    lastFirstLine = new WeakRef(root.firstElementChild);
    firstTextAtLoad = root.firstElementChild.textContent ?? "";
  }
  return false;
}
let sourceKey = "";

function isTrackLoadingWindow(track: { title: string }): boolean {
  return Boolean(track.title) && Date.now() < trackLoadingUntil;
}

function isVisible(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);
  return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
}

function hasActiveHint(element: Element): boolean {
  const text = `${element.className} ${element.getAttribute("aria-current") ?? ""} ${element.getAttribute("aria-selected") ?? ""}`.toLowerCase();
  return ACTIVE_LINE_HINTS.some((hint) => text.includes(hint));
}

function isBetterLyricsActive(element: Element): boolean {
  if (element.matches(".blyrics--line.blyrics--animating")) {
    return true;
  }

  if (element.matches(".blyrics--line.blyrics--pre-animating")) {
    return false;
  }

  const activeSelector = ".blyrics--active";
  if (element.matches(activeSelector) || element.querySelector(activeSelector)) {
    return true;
  }

  let current: Element | null = element;
  while (current) {
    const className = String(current.className).toLowerCase();
    if (className.includes("blyrics--line") && className.includes("blyrics--animating")) {
      return true;
    }
    if (className.includes("blyrics--line") && className.includes("blyrics--pre-animating")) {
      return false;
    }
    if (className.includes("blyrics--active")) {
      return true;
    }
    if (className.includes("blyrics-wrapper") || className.includes("blyrics-container")) {
      return false;
    }
    current = current.parentElement;
  }
  return false;
}

const lyricsRoots = [
  ".blyrics-container", "#blyrics-wrapper", ".blyrics-wrapper",
  "ytmusic-lyrics-renderer", "ytmusic-tab-renderer[page-type='MUSIC_PAGE_TYPE_TRACK_LYRICS']",
  "ytmusic-player-page #lyrics", "ytmusic-player-page [data-testid='lyrics']"
];

function findLyricsContainer(): Element | null {
  for (const selector of lyricsRoots) {
    for (const element of Array.from(document.querySelectorAll(selector))) {
      if (!element.matches("button, [role=button], [role=tab]") && isVisible(element)) return element;
    }
  }
  const tab = document.querySelector("ytmusic-player-page [role=tab][aria-selected=true], ytmusic-player-page tp-yt-paper-tab.iron-selected");
  if (!tab || !/lyrics|歌詞|歌词/i.test(tab.textContent ?? "")) return null;
  const shelf = document.querySelector("ytmusic-player-page ytmusic-description-shelf-renderer");
  return shelf && isVisible(shelf) ? shelf : tab;
}

type LineIndex = {
  rows: Map<Element, SourceLine | null>;
  dirty: Set<Element>;
  structural: boolean;
};
const indexes = new WeakMap<Element, LineIndex>();

function invalidateRow(record: MutationRecord): void {
  const element = record.target instanceof Element ? record.target : record.target.parentElement;
  const root = element?.closest(".blyrics-container");
  if (!root || !element) return;
  const index = indexes.get(root);
  if (!index) return;
  const row = element.closest(".blyrics-container > *");
  if (row) index.dirty.add(row);
  else if (record.type === "childList") index.structural = true;
  else if (record.attributeName === "hidden" || record.attributeName === "class") indexes.delete(root);
}

function parseRow(element: Element): SourceLine | null {
  if (!(element instanceof HTMLElement) || element.hidden ||
      element.matches(".blyrics--word,.blyrics-footer,.blyrics-modal,.blyrics-loader,.blyrics-hidden,[aria-hidden=true]") ||
      !isVisible(element)) return null;
  const content = extractBetterLyricsText(element);
  const text = isInstrumentalText(content) || hasEmptyInstrumentalClass(element, content) ||
    element.getAttribute("data-instrumental") === "true" ? "\u266a" : content;
  if (!text) return null;
  return {
    text,
    time: readBetterLyricsTime(element),
    active: isBetterLyricsActive(element) || Boolean(element.querySelector(".blyrics--line.blyrics--animating")),
    background: element.matches(".blyrics-background-lyric") ||
      Boolean(element.querySelector(".blyrics-background-lyric") && !element.querySelector(".blyrics--word:not(.blyrics-background-lyric)"))
  };
}

function collectBetterLyricsLines(container: Element): LyricLine[] {
  const root = container.matches(".blyrics-container") ? container : container.querySelector(".blyrics-container");
  if (!root) return [];
  let index = indexes.get(root);
  if (!index) {
    index = { rows: new Map(), dirty: new Set(), structural: true };
    indexes.set(root, index);
  }
  if (index.structural) {
    const rows = new Map<Element, SourceLine | null>();
    for (const row of Array.from(root.children)) {
      rows.set(row, index.rows.has(row) ? index.rows.get(row)! : parseRow(row));
    }
    index.rows = rows;
    index.structural = false;
  }
  for (const row of index.dirty) {
    if (index.rows.has(row)) index.rows.set(row, parseRow(row));
  }
  index.dirty.clear();
  const lines = Array.from(index.rows.values()).filter((line): line is SourceLine => line !== null);
  return lines;
}

function collectLyricLines(container: Element | null): LyricLine[] {
  if (!container || container.matches("[role=tab], tp-yt-paper-tab, [data-no-lyrics=true], [data-loader-visible=true]")) {
    return [];
  }

  const betterLyricsLines = collectBetterLyricsLines(container);
  if (betterLyricsLines.length || container.matches(".blyrics-container") || container.querySelector(".blyrics-container")) {
    return betterLyricsLines;
  }

  const nodes = Array.from(
    container.querySelectorAll("yt-formatted-string, div, span, p")
  ).filter(element => !element.closest("button, [role=button], [role=tab], [aria-hidden=true]") &&
    !element.querySelector("yt-formatted-string, div, p") &&
    (!element.parentElement?.closest("p, yt-formatted-string") || !element.matches("span")) &&
    (!element.matches("div") || !element.querySelector("span,button")) && isVisible(element));

  const lines: LyricLine[] = [];

  for (const element of nodes) {
    const raw = cleanText(element.textContent);
    const text = isInstrumentalElement(element, raw) || hasEmptyInstrumentalClass(element, raw) ? "\u266a" : raw;

    if (!text) {
      continue;
    }

    const role = element.getAttribute("role") ?? "";
    if (/button|tab/i.test(role)) {
      continue;
    }

    lines.push({
      text,
      active: hasActiveHint(element) || hasActiveHint(element.parentElement ?? element)
    });
  }

  return lines;
}

function getPlaybackState(): boolean {
  const playPause = document.querySelector(
    "ytmusic-player-bar #play-pause-button, ytmusic-player-bar .play-pause-button"
  );
  const label = `${playPause?.getAttribute("title") ?? ""} ${playPause?.getAttribute("aria-label") ?? ""}`.toLowerCase();
  if (label.includes("pause") || label.includes("暫停")) {
    return true;
  }
  if (label.includes("play") || label.includes("播放")) {
    return false;
  }

  const video = document.querySelector<HTMLMediaElement>("video, audio");
  return Boolean(video && !video.paused && !video.ended);
}

function volumeSlider() {
  const slider = document.querySelector<HTMLElement & { value?: number; immediateValue?: number }>(
    "ytmusic-player-bar #volume-slider"
  );
  const number = (...values: unknown[]) => {
    for (const value of values) {
      if (value != null && String(value).trim() && Number.isFinite(Number(value))) return Number(value);
    }
    return undefined;
  };
  const max = number(slider?.getAttribute("aria-valuemax"), slider?.getAttribute("max")) || 100;
  const value = number(slider?.getAttribute("aria-valuenow"), slider?.getAttribute("value"),
    slider?.immediateValue, slider?.value);
  return { slider, max, value };
}

ipcRenderer.on("ytmusic:set-volume", (_, requested: number) => {
  if (location.origin !== "https://music.youtube.com" || !Number.isFinite(requested)) return;
  const volume = Math.max(0, Math.min(1, requested));
  const { slider, max } = volumeSlider();
  if (slider) {
    const value = max === 1 ? volume : Math.round(volume * max);
    slider.value = slider.immediateValue = value;
    slider.setAttribute("value", String(value));
    slider.setAttribute("aria-valuenow", String(value));
    for (const type of ["input", "change"]) slider.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
  }
  const media = document.querySelector<HTMLMediaElement>("video, audio");
  if (media) {
    media.volume = volume;
    media.muted = volume === 0;
  }
  schedulePlayerStatePublish();
});

function getPlayerState(): PlayerState {
  const media = document.querySelector<HTMLMediaElement>("video, audio");
  const { max, value } = volumeSlider();
  const volume = value === undefined ? media?.volume ?? 0.8 : Math.max(0, Math.min(1, value / max));

  return {
    isPlaying: getPlaybackState(),
    volume,
    muted: Boolean(media?.muted || volume <= 0),
    updatedAt: Date.now()
  };
}

function publishPlayerState(): void {
  const state = getPlayerState();
  const signature = JSON.stringify({
    isPlaying: state.isPlaying,
    volume: state.volume,
    muted: state.muted
  });

  if (signature === lastPlayerStateSignature) {
    return;
  }

  lastPlayerStateSignature = signature;
  ipcRenderer.send("ytmusic:player-state", state);
}

function schedulePlayerStatePublish(delay = 80): void {
  if (playerStateTimer !== null) {
    return;
  }
  playerStateTimer = window.setTimeout(() => {
    playerStateTimer = null;
    publishPlayerState();
  }, delay);
}

function eventTouchesPlayerControl(event: Event): boolean {
  const target = event.target;
  if (!(target instanceof Element)) {
    return false;
  }

  return Boolean(target.closest(
    [
      "video",
      "audio",
      "ytmusic-player-bar .volume",
      "ytmusic-player-bar #volume-slider",
      "ytmusic-player-bar .play-pause-button",
      "ytmusic-player-bar #play-pause-button",
      "ytmusic-player-bar .previous-button",
      "ytmusic-player-bar .next-button"
    ].join(", ")
  ));
}

function bindPlayerStateEvents(): void {
  document.addEventListener("click", event => {
    // Overlay commands already expand in main. Ignore their synthetic .click().
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const button = event.target.closest(".play-pause-button, #play-pause-button, .previous-button, .next-button");
    if (!button?.closest("ytmusic-player-bar")) return;
    const command = button.matches(".next-button") ? "next" : button.matches(".previous-button") ? "previous" : "play-pause";
    ipcRenderer.send("ytmusic:player-control-activated", command);
  }, true);
  for (const eventName of ["volumechange", "play", "pause", "playing", "ended"]) {
    document.addEventListener(eventName, () => schedulePlayerStatePublish(), true);
  }

  for (const eventName of ["input", "change", "click", "pointerup", "keyup"]) {
    document.addEventListener(eventName, (event) => {
      if (eventTouchesPlayerControl(event)) {
        schedulePlayerStatePublish();
      }
    }, true);
  }

  const observe = new MutationObserver(() => schedulePlayerStatePublish());
  const bind = () => {
    observe.disconnect();
    const { slider } = volumeSlider();
    if (slider) observe.observe(slider, { attributes: true, attributeFilter: ["value", "aria-valuenow", "aria-valuemax", "max"] });
    schedulePlayerStatePublish();
  };
  document.addEventListener("ytmo:slider-mounted", bind);
  bind();
}

function collectPayload(): LyricsPayload {
  if (!location.hostname.endsWith("music.youtube.com")) {
    return makePayload("not-youtube-music", [], -1, "This page is not YouTube Music.");
  }

  window.clearTimeout(boundaryTimer);
  const track = readTrackInfo();
  const isPlaying = getPlaybackState();
  const container = findLyricsContainer();
  const staleBetterLyrics = updateTrack(track, container);
  const lines = staleBetterLyrics ? [] : collectLyricLines(container);
  const activeIndex = chooseLine(lines, container);
  const hasVisibleLines = lines.length > 0;
  const root = container?.matches(".blyrics-container") ? container : container?.querySelector(".blyrics-container");
  const sync = root?.getAttribute("data-sync");
  const timed = sync === "richsync" || sync === "linesync" ||
    (sync !== "none" && lines.some(line => line.time !== undefined && line.time > 0));
  const instrumental = lines[activeIndex]?.text === "\u266a" || (hasVisibleLines && timed && activeIndex < 0);
  const loadingTimedOut = Boolean(track.title) && Date.now() > trackLoadingUntil;
  const shouldHoldLyrics = Boolean(container) && !loadingTimedOut && !container?.matches("[data-no-lyrics=true]") && (
    staleBetterLyrics ||
    (!hasVisibleLines && isTrackLoadingWindow(track))
  );
  let status: LyricsStatus = "ready";
  let message = "";
  let outputLines = shouldHoldLyrics ? [] : lines;
  let outputActiveIndex = shouldHoldLyrics ? -1 : activeIndex;

  if (instrumental && !shouldHoldLyrics) {
    outputLines = [{ text: "\u266a", active: true }];
    outputActiveIndex = 0;
  }

  if (!isPlaying && !track.title) {
    status = "not-playing";
    message = "Play a song in YouTube Music.";
  } else if (shouldHoldLyrics) {
    status = "loading-lyrics";
    message = "Waiting for Better Lyrics to update.";
  } else if (!container) {
    status = "lyrics-closed";
    message = "Open the Lyrics tab in YouTube Music.";
  } else if (outputLines.length === 0) {
    status = "no-lyrics";
    message = "No lyrics are visible for this song.";
  } else if (outputActiveIndex < 0) {
    status = "static-lyrics";
    message = "Lyrics are visible, but no synced line is highlighted.";
  }

  return makePayload(status, outputLines, outputActiveIndex, message, track);
}

function makePayload(
  status: LyricsStatus,
  lines: LyricLine[],
  activeIndex: number,
  message: string,
  track = readTrackInfo()
): LyricsPayload {
  return {
    status,
    title: track.title,
    artist: track.artist,
    album: track.album,
    isPlaying: getPlaybackState(),
    volume: 0.8,
    muted: false,
    lines,
    activeIndex,
    message,
    updatedAt: Date.now()
  };
}

function publish(): void {
  const payload = collectPayload();
  const previous = lastSnapshot;
  const sameContent = previous && lastSignature && previous.title === payload.title &&
    previous.artist === payload.artist && previous.album === payload.album &&
    previous.status === payload.status && previous.lines.length === payload.lines.length &&
    previous.lines.every((line, i) => line.text === payload.lines[i].text && line.time === payload.lines[i].time);
  lastSnapshot = payload;
  if (sameContent && previous) {
    if (previous.activeIndex !== payload.activeIndex || previous.isPlaying !== payload.isPlaying) {
      const { activeIndex, isPlaying, updatedAt } = payload;
      ipcRenderer.send("ytmusic:line", { revision, activeIndex, isPlaying, updatedAt });
    }
    return;
  }
  lastSignature = String(++revision);
  payload.revision = revision;
  ipcRenderer.send("ytmusic:lyrics", payload);
}

function schedulePublish(delay = 150): void {
  if (publishTimer !== null) {
    return;
  }
  publishTimer = window.setTimeout(() => {
    publishTimer = null;
    publish();
  }, delay);
}

window.addEventListener("DOMContentLoaded", () => {
  publish();
  bindPlayerStateEvents();
  for (const name of ["playing", "play", "waiting", "pause", "ratechange", "seeking", "seeked", "ended", "loadedmetadata"]) {
    document.addEventListener(name, event => {
      if (!(event.target instanceof HTMLMediaElement)) return;
      waitingForMedia = name === "waiting" || name === "seeking";
      schedulePublish(0);
    }, true);
  }
  observeSources();
  window.addEventListener("ytmusic-overlay:lyrics-refresh", () => schedulePublish(0));
});

const sourceSelector = [
  "ytmusic-player-bar #volume-slider", ...lyricsRoots, "ytmusic-player-page ytmusic-description-shelf-renderer", "#blyrics-song-info",
  "#blyrics-title", ".blyrics-title", "#blyrics-artist", "#blyrics-album",
  "ytmusic-player-bar .title", "ytmusic-player-bar .subtitle", ".content-info-wrapper",
  "ytmusic-player-page [role=tab]", "ytmusic-player-page tp-yt-paper-tab"
].join(",");

function observeSources(): void {
  let roots: Element[] = [];
  const sources = new MutationObserver(records => {
    const relevant = records.filter(record => {
      const target = record.target;
      return !(target instanceof Element && target.closest(".blyrics--word") &&
        record.type === "attributes" && record.attributeName === "class" &&
        target.classList.contains("blyrics--has-trailing-space") ===
          (record.oldValue ?? "").includes("blyrics--has-trailing-space"));
    });
    relevant.forEach(invalidateRow);
    if (relevant.length) schedulePublish(16);
  });
  function bind(): void {
    roots = Array.from(document.querySelectorAll(sourceSelector));
    for (const record of sources.takeRecords()) invalidateRow(record);
    document.dispatchEvent(new Event("ytmo:slider-mounted"));
    sources.disconnect();
    sources.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ytmo-video-id"] });
    for (const root of roots) {
      if (root.id === "volume-slider") continue;
      sources.observe(root, {
        childList: true, subtree: true, characterData: true, attributes: true, attributeOldValue: true,
        attributeFilter: ["class", "hidden", "aria-current", "aria-selected", "aria-hidden",
          "data-ytmo-video-id", "data-sync", "data-time", "data-content", "data-instrumental",
          "data-loader-visible", "data-no-lyrics"]
      });
    }
  }
  bind();
  // Only inspect added subtrees for late mounts. Never watch attributes across the page.
  const mounts = new MutationObserver(records => {
    if (roots.some(root => !root.isConnected) || records.some(record =>
      Array.from(record.addedNodes).some(node => node instanceof Element &&
        (node.matches(sourceSelector) || node.childElementCount && node.querySelector(sourceSelector))))) {
      bind();
      schedulePublish(16);
    }
  });
  mounts.observe(document.documentElement, { childList: true, subtree: true });
}
