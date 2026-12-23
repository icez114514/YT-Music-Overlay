const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const electron = require("electron");
if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ytmo-test-"));
  try {
    const result = require("node:child_process").spawnSync(electron, [__filename, dir, ...process.argv.slice(2)],
      { stdio: "inherit", timeout: 50000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
  return;
}

const { app, BrowserWindow, ipcMain, session } = electron;
const { titlesMatchAcrossChineseScripts: match } = require("../dist/main/title-matcher");
app.setPath("userData", process.argv[2]);
app.setPath("sessionData", process.argv[2]);
app.commandLine.appendSwitch("disable-background-networking");
const dist = name => path.resolve(__dirname, "../dist", name);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const { advanceLyrics, OverlayDelivery } = require("../dist/main/lyrics-stream");
let payload, player, page, overlay, deltaBytes;
const run = (win, fn, data) => win.webContents.executeJavaScript("(" + fn + ")(" + JSON.stringify(data) + ")");
const read = fn => run(overlay, fn);
const active = () => read(() => document.querySelector(".line.active")?.textContent);
const note = "\u266a";
let checks = 0;
function check(name, actual, expected) {
  checks++;
  assert.equal(actual, expected, name);
}
// Install media descriptors in the same isolated world as the real preload.
const fixturePreload = path.join(process.argv[2], "fixture.js");
fs.writeFileSync(fixturePreload, `
  const query = Document.prototype.querySelectorAll;
  Document.prototype.querySelectorAll = function (selector) {
    if (selector.split(",").some(s => s.trim() === "div")) document.documentElement.dataset.fullScan = "yes";
    return query.call(this, selector);
  };
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    document.documentElement.dataset.rects = Number(document.documentElement.dataset.rects || 0) + 1;
    return rect.call(this);
  };
  const originalNow = Date.now;
  Date.now = () => originalNow() + Number(document.querySelector("video")?.dataset.clock || 0);
  for (const key of ["currentTime", "paused", "ended", "playbackRate"]) {
    Object.defineProperty(HTMLMediaElement.prototype, key, {
      get() { return JSON.parse(this.dataset[key] ?? (key === "paused" ? "true" : "0")); }
    });
  }
` + fs.readFileSync(dist("preload/ytmusic-preload.js"), "utf8"));
function windowFor(name) {
  return new BrowserWindow({ show: false, webPreferences: {
    partition: "offline", backgroundThrottling: false,
    preload: name === "ytmusic" ? fixturePreload : dist("preload/" + name + "-preload.js")
  }});
}
async function openOverlay() {
  overlay = windowFor("overlay");
  await overlay.loadFile(dist("renderer/overlay.html"));
  await delay(80);
}

async function setup() {
  ipcMain.handle("app:get-state", () => ({ settings: {} }));
  ipcMain.handle("app:get-latest-lyrics", () => payload);
  ipcMain.handle("app:get-latest-player-state", () => player);
  ipcMain.handle("ytmusic:titles-match", async (e, a, b) => {
    if (b === "Delayed") await delay(420);
    const start = performance.now();
    const result = match(a, b);
    console.log("title match ms", (performance.now() - start).toFixed(1));
    return result;
  });
  ipcMain.on("ytmusic:line", (_, update) => {
    if (payload.lines.length === 200) deltaBytes = JSON.stringify(update).length;
    payload = advanceLyrics(payload, update);
    overlay?.webContents.send("lyrics:line", update);
  });
  ipcMain.on("ytmusic:lyrics", (_, data) => {
    payload = data;
    overlay?.webContents.send("lyrics:update", data);
  });
  ipcMain.on("ytmusic:player-state", (_, data) => {
    player = data;
    overlay?.webContents.send("player-state:update", data);
    overlay?.webContents.send("player-state:update", data);
  });
  session.fromPartition("offline").protocol.handle("https", () => new Response(
    '<style>ytmusic-player-bar,.blyrics--line{display:block;min-height:12px}</style>' +
    '<video></video><ytmusic-player-bar><div class="title">Alpha</div><div class="subtitle">One</div></ytmusic-player-bar>' +
    '<div id="blyrics-title">Alpha</div><div id="blyrics-artist">Two</div><div id="host"></div><div id="noise"></div>',
    { headers: { "Content-Type": "text/html" } }));
  page = windowFor("ytmusic");
  await page.loadURL("https://music.youtube.com/watch?v=a");
  await run(page, () => {
    const video = document.querySelector("video");
    for (const [key, value] of Object.entries({ currentTime: 0, paused: true, ended: false, playbackRate: 1 })) {
      video.dataset[key] = value;
    }
    video.volume = 0.42;
    video.dispatchEvent(new Event("volumechange"));
    window.change = ({ rows, time, title, plugin, id, result, sync, paused, album }) => {
      if (id) document.documentElement.dataset.ytmoVideoId = id;
      if (title != null) document.querySelector(".title").textContent = title;
      if (plugin != null) document.querySelector("#blyrics-title").textContent = plugin;
      if (album) document.querySelector(".subtitle").textContent = "One \u2022 " + album;
      if (rows) {
        const root = document.createElement("div");
        root.className = "blyrics-container";
        if (sync) root.dataset.sync = sync;
        if (result) root.dataset.ytmoVideoId = result;
        for (const [text, start, state = "", extra = ""] of rows) {
          const line = document.createElement("div");
          line.className = "blyrics--line " + state.split(" ").map(s => "blyrics--" + s).join(" ") + " " + extra;
          if (start != null) line.dataset.time = start;
          if (Array.isArray(text)) {
            for (const word of text) {
              const node = document.createElement("span");
              node.className = "blyrics--word" + (word.endsWith("_") ? " blyrics--has-trailing-space" : "");
              node.textContent = word.replace(/_$/, "");
              line.append(node);
            }
          } else line.textContent = text;
          root.append(line);
        }
        document.querySelector("#host").replaceChildren(root);
      }
      if (time != null) {
        video.dataset.currentTime = time;
        video.dispatchEvent(new Event("seeked"));
      }
      if (paused != null) {
        video.dataset.paused = paused;
        video.dispatchEvent(new Event(paused ? "pause" : "playing"));
      }
    };
  });
  await delay(400);
  await openOverlay();
}
async function change(data) {
  await run(page, data => window.change(data), data);
  await delay(220);
}

async function controls() {
  const { openPlayerPageForLyricsOnce: expand } = require("../dist/main/player-page-expander");
  const wc = page.webContents;
  const native = [];
  ipcMain.on("ytmusic:player-control-activated", (_, command) => native.push(command));
  await run(page, () => {
    const bar = document.querySelector("ytmusic-player-bar");
    bar.style.cssText = "position:fixed;bottom:0;left:0;right:0;height:70px;background:black";
    bar.innerHTML = '<button class="previous-button">Prev</button><button class="play-pause-button" title="Pause">Play</button><button class="next-button">Next</button>';
    window.counts = [0, 0];
    bar.onclick = event => {
      if (event.target !== bar) return;
      counts[0]++;
      const tabs = document.createElement("ytmusic-player-page");
      tabs.innerHTML = '<button role="tab">Lyrics</button>';
      tabs.onclick = e => { counts[1]++; e.target.setAttribute("aria-selected", "true"); };
      document.body.append(tabs);
    };
  });
  const points = await run(page, () => Array.from(document.querySelectorAll("ytmusic-player-bar button"), b => {
    b.click();
    const { x, y } = b.getBoundingClientRect();
    return { x: Math.ceil(x + 4), y: Math.ceil(y + 4) };
  }));
  check("synthetic ignored", native.length, 0);
  for (const point of points) {
    for (const type of ["mouseDown", "mouseUp"]) wc.sendInputEvent({ ...point, type, button: "left", clickCount: 1 });
    await delay(60);
  }
  check("native transport", native.join(), "previous,play-pause,next");
  const open = () => expand(wc, page.getContentBounds());
  await Promise.all([open(), open(), open()]);
  await open();
  check("expand once, tab once", await run(page, () => counts.join()), "1,1");
  await run(page, () => { document.querySelector(".play-pause-button").title = "Play"; });
  check("pause", (await open()).reason, "not-playing");
}

async function geometry() {
  // Run only the compiled window handlers. Never execute main's profile setup or app startup.
  const ts = require("typescript");
  const code = fs.readFileSync(dist("main/main.js"), "utf8");
  const ast = ts.createSourceFile("main.js", code, ts.ScriptTarget.Latest);
  const names = new Set(["moveFixed", "correctRounding", "updateOverlaySettings", "applyOverlayModeMinSize", "currentOverlayBounds",
    "sanitizeOverlayBounds", "minimumOverlayHeight", "overlayToolbarHeight", "syncOverlayWindowBounds",
    "rememberOverlayBounds", "positionSettingsWindow", "schedulePersist", "persistNow", "wireIpc"]);
  const handlers = {};
  let writes = 0;
  const win = new BrowserWindow({ show: false, frame: false, transparent: true, width: 720, height: 250 });
  const state = { settings: { compactMode: false, locked: false }, bounds: win.getBounds(),
    compactBounds: { x: 100, y: 100, width: 290, height: 90 } };
  const context = {
    sizeAdjustment: new WeakMap(), overlayWindow: win, state, playerWindow: null, settingsWindow: null, lyricsWindow: null,
    normalOverlayMinSize: { width: 420, height: 120 }, compactOverlayMinSize: { width: 180, height: 48 },
    normalToolbarHeight: 58, compactToolbarHeight: 42, splitOverlayWindowsEnabled: false,
    persistTimer: null, applyingOverlayBounds: false, state_store_1: { saveState: () => writes++ },
    electron_1: { ipcMain: { on: (name, fn) => { handlers[name] = fn; }, handle() {} } },
    setTimeout, clearTimeout
  };
  require("node:vm").runInNewContext(ast.statements.filter(node =>
    ts.isFunctionDeclaration(node) && names.has(node.name.text)).map(node => node.getText(ast)).join("\n"), context);
  context.wireIpc();
  const normalWidth = win.getBounds().width;
  console.log("initial", win.getBounds(), win.getSize(), electron.screen.getPrimaryDisplay().scaleFactor);
  const update = changes => context.updateOverlaySettings({ ...state.settings, ...changes });
  for (const color of ["red", "blue", "green"]) update({ textColor: color });
  check("no eager save", writes, 0);
  check("color width", win.getBounds().width, normalWidth);
  update({ compactMode: true });
  await delay(50);
  check("compact width", Math.abs(win.getBounds().width - 290) <= 2, true);
  win.setSize(320, 100);
  const resized = win.getSize().join();
  context.rememberOverlayBounds();
  update({ compactMode: false });
  await delay(50);
  check("normal width", win.getBounds().width, normalWidth);
  update({ compactMode: true });
  await delay(550);
  check("remember compact size", win.getSize().join(), resized);
  check("one save", writes, 1);
  const origin = win.getPosition();
  handlers["overlay:drag-start"](null, { x: 10, y: 10 });
  handlers["overlay:drag-to"](null, { x: 35, y: 35 });
  handlers["overlay:drag-end"]();
  check("drag moves", win.getPosition()[0], origin[0] + 25);
  check("drag size", win.getSize().join(), resized);
  for (let i = 0; i < 4; i++) {
    update({ compactMode: false });
    await delay(25);
    check("normal again", win.getBounds().width, normalWidth);
    update({ compactMode: true });
    await delay(25);
    handlers["overlay:drag-start"](null, { x: 0, y: 0 });
    for (let offset = 1; offset <= 12; offset++) handlers["overlay:drag-to"](null, { x: offset, y: offset });
    handlers["overlay:drag-end"]();
    check("repeated drag", win.getSize().join(), resized);
  }
  win.destroy();
}

async function test() {
  await setup();
  await change({ title: "\u6b4c\u8a5e", plugin: "\u6b4c\u8bcd (live)", rows: [["A", 1], ["B", 2], ["A", 3, "active"]], time: 3 });
  check("script and repeat", payload.activeIndex, 2);
  check("renderer", await active(), "A");
  await change({ title: "Delayed", plugin: "Other", rows: [["Stale", 1, "active"]] });
  await change({ title: "Alpha", plugin: "Alpha extra", rows: [["Intro", 10, "animating pre-animating"]], time: 9 });
  await delay(80);
  check("discard late title check", payload.title, "Alpha");
  check("intro", await active(), note);
  await run(page, () => {
    const media = document.querySelector("video");
    media.dataset.currentTime = 9.9;
    media.dataset.paused = false;
    media.dispatchEvent(new Event("playing"));
    setTimeout(() => { media.dataset.currentTime = 10; }, 60);
  });
  await delay(190);
  check("unchanged class boundary", await active(), "Intro");
  await run(page, () => document.querySelector(".blyrics-container").style.setProperty("--blyrics-timing-offset", "-500ms"));
  await change({ time: 10.1, paused: true });
  check("offset", await active(), note);
  await run(page, () => document.querySelector(".blyrics-container").removeAttribute("style"));
  await change({ time: 10.1 });
  check("seek forward", await active(), "Intro");
  await change({ rows: [["First", 1, "active"], ["Second", 10, "animating"]], time: 9 });
  check("before overlap", await active(), "First");
  await change({ time: 10.2 });
  check("overlap", await active(), "Second");
  await change({ time: 9, paused: true });
  check("seek back", await active(), "First");
  await change({ rows: [["Chorus", 1], ["Back", 8, "active", "blyrics-background-lyric"], ["Chorus", 8, "active"]] });
  check("lead over harmony", payload.activeIndex, 2);
  await change({ rows: [["Now", 1, "active"], [note, 20]] });
  check("future note", await active(), "Now");
  await change({ rows: [["", 0, "instrumental active"], ["Later", 20]] });
  check("SVG interlude", await active(), note);
  check("single note", payload.lines.length, 1);
  await change({ rows: [["Before", 2], ["Later", 20]], sync: "linesync" });
  check("gap", await active(), note);
  await change({ rows: [["Now", 1, "active"]] });
  await change({ title: "Beta", plugin: "", id: "b" });
  check("old lyrics", payload.lines.length, 0);
  await change({ rows: [], plugin: "Beta" });
  check("empty", payload.lines.length, 0);
  await change({ title: "Gamma", plugin: "Gamma", id: "c", rows: [["Static"]] });
  check("recovery", payload.status, "static-lyrics");
  await change({ result: "c", rows: [["Same title", 0, "active"]] });
  await change({ id: "d" });
  check("new version", payload.lines.length, 0);
  await change({ id: "e", result: "d", rows: [["Late", 0, "active"]] });
  check("late result", payload.lines.length, 0);
  await run(page, () => document.querySelector("video").dataset.clock = 13000);
  await change({ plugin: "Other" });
  check("timeout", payload.status, "no-lyrics");
  await change({ result: "e", plugin: "", rows: [["Static"]] });
  check("late recovery", await active(), "Static");
  await change({ rows: [["Edited"]] });
  check("revision", await active(), "Edited");
  await change({ rows: [[["He", "llo_", "world"], 1, "active"]] });
  check("syllables", await active(), "Hello world");
  await change({ rows: [[["\u4e2d", "\u6587", "He", "llo ", "world"], 1, "active"]] });
  check("mixed", await active(), "\u4e2d\u6587Hello world");
  await change({ rows: [["x".repeat(240)]] });
  check("long row", (await active()).length, 240);
  await change({ rows: Array.from({ length: 150 }, (_, i) => ["Verse " + i]) });
  check("long list", await read(() => document.querySelectorAll(".line").length), 150);
  check("end reachable", await read(() => {
    const list = document.querySelector(".static-list");
    list.scrollTop = list.scrollHeight;
    return list.lastElementChild.textContent === "Verse 149" &&
      list.lastElementChild.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1;
  }), true);
  const scroll = await read(() => {
    const list = document.querySelector(".static-list");
    list.scrollTop = 120;
    return list.scrollTop;
  });
  await run(page, () => { document.querySelector(".blyrics-container").firstElementChild.textContent = "Correction"; });
  await delay(100);
  check("static scroll", await read(() => document.querySelector(".static-list").scrollTop), 120);
  assert.equal(scroll, 120);
  check("volume", player.volume, 0.42);
  await change({ rows: Array.from({length: 200}, (_, i) => [Array(10).fill("test_"), i, i === 1 ? "active" : ""]) });
  await run(page, () => { document.documentElement.dataset.rects = 0; });
  for (let i = 0; i < 6; i++) {
    await run(page, () => document.querySelector("#noise").classList.toggle("hover"));
    await delay(180);
  }
  await delay(510);
  check("idle and unrelated", await run(page, () => Number(document.documentElement.dataset.rects)), 0);
  await run(page, () => {
    const lines = document.querySelector(".blyrics-container").children;
    lines[1].classList.remove("blyrics--active");
    lines[2].classList.add("blyrics--active");
  });
  await delay(90);
  check("two dirty rows", await run(page, () => Number(document.documentElement.dataset.rects) <= 3), true);
  check("indexed repeat", payload.activeIndex, 2);
  check("bounded delta", deltaBytes < 110, true);
  check("stale revision", advanceLyrics(payload, { revision: -1, activeIndex: 1 }), null);
  await run(page, () => { document.querySelector(".blyrics-container").children[3].textContent = "Next edited"; });
  await delay(100);
  check("next only", await read(() => document.querySelector(".next").textContent), "Next edited");
  await change({ album: "New album" });
  check("album", payload.album, "New album");
  await overlay.reload();
  await delay(250);
  check("reloaded", await read(() => document.querySelector(".next").textContent), "Next edited");
  await run(page, () => {
    const lines = document.querySelector(".blyrics-container").children;
    lines[1].hidden = true;
    lines[2].textContent = "Changed";
    lines[2].dataset.time = "3";
  });
  await delay(100);
  check("dirty text", await active(), "Changed");
  check("dirty timing and visibility", payload.lines[1].time, 3);
  await run(page, () => document.querySelector(".blyrics-container").remove());
  await delay(100);
  check("detach", payload.lines.length, 0);
  await run(page, () => {
    document.querySelector("#noise").innerHTML = "<div>Home</div>".repeat(2000) + '<button aria-label="Lyrics">Lyrics</button>';
    window.change({ title: "Next" });
  });
  await delay(100);
  check("closed", payload.status, "lyrics-closed");
  check("no broad scan", await run(page, () => !!document.documentElement.dataset.fullScan), false);
  await run(page, () => {
    document.querySelector("#host").innerHTML = '<ytmusic-lyrics-renderer style="display:block;min-height:10px"><div><p><span>Native</span></p><button>Play</button></div></ytmusic-lyrics-renderer>';
  });
  await delay(100);
  check("no duplicate parents", payload.lines.length, 1);
  await change({ rows: [["Unavailable"]] });
  await run(page, () => { document.querySelector(".blyrics-container").dataset.noLyrics = "true"; });
  await delay(100);
  check("explicit unavailable", payload.status, "no-lyrics");
  await change({ plugin: "Next", rows: [["Remount", 0, "active"]] });
  check("late mount", await active(), "Remount");
  const delivery = new OverlayDelivery();
  const cancelled = delivery.begin();
  delivery.cancel();
  check("cancel reveal", delivery.accept(cancelled), false);
  check("no hidden sends", delivery.canSend(false), false);
  const serial = delivery.begin();
  const ready = new Promise(resolve => ipcMain.once("overlay:prepared", (_, n) => resolve(delivery.accept(n))));
  overlay.webContents.send("overlay:prepare", serial, { ...payload, lines: [{ text: "Latest", active: true }] }, player);
  check("prepared", await ready, true);
  check("first frame", await active(), "Latest");
  await run(page, () => document.querySelector("ytmusic-player-bar").insertAdjacentHTML("beforeend",
    '<tp-yt-paper-slider value="99"></tp-yt-paper-slider><input id="volume-slider" max="100" value="1">'));
  await delay(160);
  check("one percent", player.volume, 0.01);
  for (const value of [0, 0.01, 1, 0.42]) {
    page.webContents.send("ytmusic:set-volume", value);
    await delay(140);
    check("volume " + value, player.volume, value);
    check("mute " + value, player.muted, value === 0);
    check("native " + value, await run(page, () => Number(document.querySelector("#volume-slider").value)), value * 100);
  }
  await read(() => document.querySelector("#volumeInput").dispatchEvent(new Event("change")));
  await run(page, () => document.querySelector("#volume-slider").setAttribute("aria-valuenow", "38"));
  await delay(160);
  check("native change", player.volume, 0.38);
  await delay(420);
  check("drag release", await read(() => document.querySelector("#volumeInput").value), "38");
  await read(() => { window.beforeColor = document.querySelector(".line"); });
  overlay.webContents.send("overlay:settings", { textColor: "#123456" });
  await delay(100);
  check("color preserves DOM", await read(() => window.beforeColor === document.querySelector(".line")), true);
  await controls();
  await geometry();
  console.log(checks, "checks passed");
}
app.whenReady().then(process.argv.includes("--geometry") ? geometry : test).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
