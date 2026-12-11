// Page side of the GAEMBOY 3DS web POC. The emulator runs in gaemboy3ds-worker.js (+ its pthreads);
// this page draws frames and writes input through the SharedState struct exported by
// gaemboy3ds_web.cpp (offsets below must match it), and plays audio through an AudioWorklet.
const OFF = {
  status: 0, frameSeq: 4, fbWidth: 8, fbHeight: 12, fbPtr: 16, throttle: 20, buttons: 24,
  pointerX: 28, pointerY: 32, pointerDown: 36, analogLX: 40, analogLY: 44, framesTotal: 48,
  audioFrames: 52, lastFrameMs: 56, avgFrameMs: 60, emuFps: 64, loadMs: 68, messageSeq: 72,
  message: 76, analogRX: 332, analogRY: 336, audioRingPtr: 340, audioRingFrames: 344,
  audioWrite: 348, audioRead: 352, audioDropped: 356, shaderWarmTotal: 360, shaderWarmDone: 364,
  shaderCompiling: 368,
};
import {
  forgetRootHandle, gamesFromFileList, loadRootHandle, metadataOf, openGame, saveRootHandle, scanDirectoryHandle,
} from './gaemboy3ds-library.js?v=27';
import { bindTouchControls } from './gaemboy3ds-touch.js?v=27';

const STATE_SIZE = 372;
const STATUS = ['avvio', 'caricamento…', 'in esecuzione', 'errore'];
const NATIVE_FPS = 59.83;
const AUDIO_HZ = 32728;
// libretro joypad ids: B0 Y1 Select2 Start3 Up4 Down5 Left6 Right7 A8 X9 L10 R11 ZL12 ZR13 Home14
const KEYMAP = {
  ArrowUp: 4, ArrowDown: 5, ArrowLeft: 6, ArrowRight: 7, KeyX: 8, KeyZ: 0, KeyS: 9, KeyA: 1,
  KeyQ: 10, KeyW: 11, KeyE: 12, KeyR: 13, Enter: 3, Backspace: 2,
};
// Analog sticks on the keyboard (libretro analog: Y grows downwards).
const STICK_KEYS = {
  KeyJ: ['analogLX', -1], KeyL: ['analogLX', 1], KeyI: ['analogLY', -1], KeyK: ['analogLY', 1],
  KeyF: ['analogRX', -1], KeyH: ['analogRX', 1], KeyT: ['analogRY', -1], KeyG: ['analogRY', 1],
};
// Standard Gamepad API layout mapped by position, Nintendo style (bottom = B, right = A, ...).
const PAD_BUTTONS = { 0: 0, 1: 8, 2: 1, 3: 9, 4: 10, 5: 11, 6: 12, 7: 13, 8: 2, 9: 3, 12: 4, 13: 5, 14: 6, 15: 7, 16: 14 };
const PAD_DEADZONE = 0.15;

const $ = (id) => document.getElementById(id);
let canvas = $('screen');
const gameMenu = $('game-menu');
const touchControls = bindTouchControls($('touch-controls'));

// Layout for the virtual gamepad. Touch devices (iPadOS reports a Mac user agent, so this checks
// touch points, not the user agent) get the split layout in landscape: a cluster for each thumb on
// either side of the screen. Short landscape windows get it too.
const touchDevice = navigator.maxTouchPoints > 0
  && (matchMedia('(pointer: coarse)').matches || matchMedia('(any-pointer: coarse)').matches);
document.body.classList.toggle('touch-device', touchDevice);
function updatePadLayout() {
  const landscape = innerWidth > innerHeight;
  document.body.classList.toggle('split-pad', landscape && (touchDevice || innerHeight <= 520));
}
updatePadLayout();
addEventListener('resize', updatePadLayout);
addEventListener('orientationchange', updatePadLayout);
// With a physical controller connected the touch pad is hidden (more room for the screen);
// tapping the controller indicator shows or hides it again.
$('pad-indicator')?.addEventListener('click', () => {
  document.body.classList.toggle('show-touch');
  touchControls.reset();
});
const urlParams = new URLSearchParams(location.search);
// WebGL2 (GPU) everywhere, Safari included; ?sw forces the much slower software renderer.
const useSw = urlParams.has('sw');
const ctx = useSw ? canvas.getContext('2d') : null;
const logEl = $('log');
const bench = { startedAt: 0, frames: [] };
window.__gb3ds = bench;

// The log panel keeps the last lines only and is re-rendered at most twice a second.
const LOG_KEEP = 400;
const logLines = [];
// Larger history kept only for the "Scarica log" export (freeze reports).
const LOG_EXPORT_KEEP = 20000;
const logHistory = [];
let logDirty = false;
let logTotal = 0;
let logRate = { t: performance.now(), total: 0, perSec: 0 };
function log(line) {
  logHistory.push(`${(performance.now() / 1000).toFixed(3)} ${line}`);
  if (logHistory.length > LOG_EXPORT_KEEP) logHistory.splice(0, logHistory.length - LOG_EXPORT_KEEP);
  logLines.push(line);
  if (logLines.length > LOG_KEEP) logLines.splice(0, logLines.length - LOG_KEEP);
  logDirty = true;
}
setInterval(() => {
  if (!logDirty) return;
  logDirty = false;
  logEl.textContent = logLines.join('\n');
  logEl.scrollTop = logEl.scrollHeight;
}, 500);
// Italian hints for the core messages a user hits with real game dumps.
const HINTS = [
  [/encrypted/i, 'Il gioco è criptato: Azahar richiede un dump decrittato della tua cartuccia (es. GodMode9 → "Decrypt").'],
  [/obtain loader|not supported|invalid format/i, 'Formato non riconosciuto: usa .3ds/.cci/.cxi/.app decrittati o un homebrew .3dsx (i .cia vanno prima installati).'],
  [/GBA Virtual Console/i, 'I titoli GBA Virtual Console non sono supportati da Azahar.'],
  [/system archive/i, 'Il gioco richiede file di sistema del 3DS che non sono inclusi.'],
  [/ROM metadata/i, 'Il file non sembra un gioco 3DS valido (danneggiato, troncato o di un altro sistema).'],
];
// While a game runs, alerts are small, close when tapped and go away by themselves; those that end
// the game (sticky) stay until closed.
let worker = null;
let noticeTimer = 0;
const hideNotice = () => { clearTimeout(noticeTimer); $('notice').hidden = true; };
$('notice').addEventListener('click', hideNotice);
function notice(text, kind = 'info', sticky = false) {
  const hint = HINTS.find(([re]) => re.test(text));
  if (hint) text = `${text} — ${hint[1]}`;
  $('notice').hidden = false;
  $('notice').className = kind;
  $('notice').textContent = text;
  clearTimeout(noticeTimer);
  if (worker && !sticky) noticeTimer = setTimeout(hideNotice, kind === 'bad' ? 8000 : 4000);
  if (gameMenu.open && kind === 'bad') $('menu-status').textContent = text;
}

if (useSw) {
  notice(`Renderer software forzato da ?sw: i giochi 3D pesanti girano molto più lenti. Per WebGL2 (GPU, consigliato) apri ${location.origin}${location.pathname}`, 'bad');
}
if (!crossOriginIsolated) {
  notice('La pagina non è cross-origin isolated (servono header COOP/COEP): i thread WASM non possono partire.', 'bad');
}

let memory = null;
let base = 0;
let cameraBuffer = 0;
let storageAvailable = false;
let featureBusy = false;
let mediaBusy = false;
let slots = [];
let nextRequestId = 1;
const pendingRequests = new Map();
const i32 = () => new Int32Array(memory.buffer);
const f32 = () => new Float32Array(memory.buffer);
const u8 = () => new Uint8Array(memory.buffer);
const readI = (k) => Atomics.load(i32(), (base + OFF[k]) >> 2);
const writeI = (k, v) => Atomics.store(i32(), (base + OFF[k]) >> 2, v);
const readF = (k) => f32()[(base + OFF[k]) >> 2];

function featureMessage(message, error = false) {
  $('feature-status').textContent = message;
  $('feature-status').className = error ? 'bad' : 'good';
  if (error) log(`[funzioni] ${message}`);
}

function refreshFeatureControls() {
  const running = !!memory && readI('status') === 2;
  $('touch-controls').disabled = !running || gameMenu.open;
  $('back-library').disabled = featureBusy || mediaBusy;
  $('storage-actions').disabled = $('cheat-actions').disabled = !running || !storageAvailable || featureBusy;
  $('media-actions').disabled = !running || mediaBusy;
  const selected = slots.find((slot) => slot.slot === Number($('state-slot').value));
  $('state-save').disabled = !selected;
  $('state-load').disabled = $('state-delete').disabled = !selected?.exists;
  $('camera-facing').disabled = !!cameraStream;
}

function requestCommand(action, data = {}) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    pendingRequests.set(id, { resolve, reject });
    try {
      worker.postMessage({ type: 'command', id, action, ...data });
    } catch (err) {
      pendingRequests.delete(id);
      reject(err);
    }
  });
}

function failRequests(message) {
  for (const { reject } of pendingRequests.values()) reject(new Error(message));
  pendingRequests.clear();
}

function renderSlots(items) {
  slots = items;
  for (const slot of items) {
    const option = $('state-slot').querySelector(`option[value="${slot.slot}"]`);
    option.textContent = slot.exists
      ? `Slot ${slot.slot} — ${new Date(slot.modified).toLocaleString()}`
      : `Slot ${slot.slot} — vuoto`;
  }
  refreshFeatureControls();
}

function renderCheats(items) {
  const list = $('cheat-list');
  list.replaceChildren();
  for (const [index, cheat] of items.entries()) {
    const item = document.createElement('div');
    item.className = 'cheat-item';
    const label = document.createElement('label');
    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.checked = cheat.enabled;
    enabled.addEventListener('change', async () => {
      const result = await performFeature('toggle-cheat', { index, enabled: enabled.checked }, 'Cheat aggiornato.');
      if (!result) enabled.checked = cheat.enabled;
    });
    label.append(enabled, document.createTextNode(cheat.name));
    const code = document.createElement('pre');
    code.textContent = cheat.code;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'alt';
    remove.textContent = 'Elimina';
    remove.addEventListener('click', () => {
      if (confirm(`Eliminare il cheat "${cheat.name}"?`)) {
        performFeature('delete-cheat', { index }, 'Cheat eliminato.');
      }
    });
    item.append(label, code, remove);
    list.append(item);
  }
}

async function performFeature(action, data = {}, success = '') {
  featureBusy = true;
  refreshFeatureControls();
  try {
    const result = await requestCommand(action, data);
    if (result.slots) renderSlots(result.slots);
    if (result.cheats) renderCheats(result.cheats);
    if (success) featureMessage(success);
    return result;
  } catch (err) {
    let message = err.message || String(err);
    const refresh = action === 'save-state' || action === 'delete-state' ? 'slots' :
      action === 'add-cheat' || action === 'toggle-cheat' || action === 'delete-cheat' ? 'cheats' : null;
    if (refresh) {
      try {
        const current = await requestCommand(refresh);
        if (current.slots) renderSlots(current.slots);
        if (current.cheats) renderCheats(current.cheats);
      } catch (refreshError) {
        message += ` Impossibile aggiornare la lista: ${refreshError.message || refreshError}`;
      }
    }
    featureMessage(message, true);
    return null;
  } finally {
    featureBusy = false;
    refreshFeatureControls();
  }
}

async function initializeFeatures() {
  await performFeature('slots');
  await performFeature('cheats');
}

// ---------------------------------------------------------------- audio
let audioCtx = null;
let audioNode = null;
let audioOn = true;
async function ensureAudio() {
  if (audioCtx) return;
  try {
    audioCtx = new AudioContext({ latencyHint: 'interactive' });
    await audioCtx.audioWorklet.addModule('./gaemboy3ds-audio.js?v=27');
    audioNode = new AudioWorkletNode(audioCtx, 'gaemboy3ds-audio', { outputChannelCount: [2] });
    audioNode.connect(audioCtx.destination);
    audioNode.port.onmessage = ({ data }) => { if (data.type === 'stats') bench.audio = data; };
    audioNode.port.postMessage({ type: 'mute', muted: !audioOn });
    if (memory) initAudio();
  } catch (err) {
    log(`[audio] non disponibile: ${err}`);
    audioCtx = null;
  }
}
function initAudio() {
  if (!audioNode || !memory) return;
  audioNode.port.postMessage({
    type: 'init', buffer: memory.buffer, state: base, srcRate: AUDIO_HZ,
    ringPtr: readI('audioRingPtr'), ringFrames: readI('audioRingFrames'),
  });
  audioCtx.resume();
}

// ---------------------------------------------------------------- boot
// The graphics can be lost while playing (a driver reset, or the browser restarting its GPU process,
// e.g. while many shaders compile). The worker saves that moment; a new worker with a new canvas
// continues from it without leaving the page.
let graphicsLost = false;
let loopsStarted = false;
let gameFile = null;
const recoveries = [];
const RELOAD_HINT = 'Ricarica la pagina e riapri il gioco: riparte da dove si era fermato.';
const canUseWebGL = () => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) return false;
  const ok = !gl.isContextLost();
  gl.getExtension('WEBGL_lose_context')?.loseContext(); // do not keep a spare context alive
  return ok;
};
async function recoverGraphics(saved) {
  const now = performance.now();
  while (recoveries.length && now - recoveries[0] > 600000) recoveries.shift();
  if (!saved) {
    notice('La grafica si è interrotta e non è stato possibile salvare questo momento. Ricarica la pagina per ripartire dall\'ultimo salvataggio nel gioco.', 'bad', true);
    return;
  }
  if (recoveries.length >= 4) {
    notice(`La grafica continua a interrompersi. ${RELOAD_HINT}`, 'bad', true);
    return;
  }
  recoveries.push(now);
  // The browser needs a moment to restart its graphics, and may refuse them for up to 2 minutes.
  for (let wait = 0; ; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (canUseWebGL()) break;
    if (wait === 8) notice(`In attesa che il browser consenta di nuovo la grafica… ${RELOAD_HINT}`, 'bad', true);
    if (wait >= 150) return;
  }
  log('[video] riavvio dell\'emulatore dopo l\'interruzione della grafica');
  worker.terminate();
  worker = null;
  memory = loopStats = null;
  cameraBuffer = 0;
  const fresh = canvas.cloneNode(false);
  canvas.replaceWith(fresh);
  canvas = fresh;
  bindScreen();
  resetInput();
  lastSeq = lastMsgSeq = lastCommits = 0;
  lastCoreMsg = { text: '', repeats: 0 };
  sentRefresh = 0;
  logTotal = 0;
  Object.assign(watchdog, { frames: -1, since: performance.now(), reported: false });
  boot(gameFile);
}

function boot(file) {
  if (worker) return;
  gameFile = file;
  for (const id of ['demo', 'demo3d']) $(id).disabled = true;
  $('pick').disabled = true;
  $('rom-info').textContent = `${file.name} · ${(file.size / 1048576).toFixed(1)} MB · letto in locale, nessun upload`;
  log(`Avvio ${file.name} (${(file.size / 1048576).toFixed(1)} MB)…`);
  const t0 = performance.now();
  worker = new Worker('./gaemboy3ds-worker.js?v=27', { type: 'module' });
  $('selection-view').hidden = $('selection-footer').hidden = true;
  $('game-view').hidden = false;
  document.body.classList.add('playing');
  $('game-title').textContent = file.name;
  $('notice').hidden = true;
  $('game-status').textContent = 'Caricamento…';
  canvas.focus({ preventScroll: true });
  window.scrollTo(0, 0);
  renderLibrary();
  worker.onerror = (e) => {
    watchdog.reported = true;
    const msg = `${e.message || 'errore sconosciuto'} (${e.filename || '?'}:${e.lineno || '?'})`;
    log(`[worker] ${msg}`);
    $('game-status').textContent = 'Errore: apri il Menu per cambiare gioco.';
    resetInput();
    $('touch-controls').disabled = true;
    notice(`Il worker dell'emulatore si è interrotto: ${msg}`, 'bad', true);
    failRequests(`Worker interrotto: ${msg}`);
  };
  worker.onmessageerror = () => {
    log('[worker] messaggio non deserializzabile');
    failRequests('Risposta del worker non leggibile.');
  };
  worker.onmessage = ({ data }) => {
    switch (data.type) {
      case 'logs':
        for (const line of data.lines) log(line);
        if (data.dropped) log(`… ${data.dropped} righe di log omesse`);
        logTotal = data.total;
        break;
      case 'error':
        $('game-status').textContent = 'Caricamento non riuscito: apri il Menu per cambiare gioco.';
        notice(graphicsLost ? `Il gioco non è riuscito a ripartire da solo. ${RELOAD_HINT}`
          : `Errore nel caricamento del modulo: ${data.message}`, 'bad', true);
        log(`[errore] ${data.message}`);
        failRequests(data.message);
        break;
      case 'warning':
        featureMessage(data.message, true);
        break;
      case 'context-lost':
        bench.contextLost = (bench.contextLost || 0) + 1;
        graphicsLost = true;
        failRequests('La grafica si è interrotta.');
        break;
      case 'context-saved':
        recoverGraphics(data.ok);
        break;
      case 'recovered':
        notice('La grafica si è interrotta per un momento. Il gioco continua da dove era.');
        break;
      case 'response': {
        const request = pendingRequests.get(data.id);
        if (!request) break;
        pendingRequests.delete(data.id);
        if (data.ok) request.resolve(data.result);
        else request.reject(new Error(data.error));
        break;
      }
      case 'perf':
        onPerf(data);
        break;
      case 'saved':
        $('s-saves').textContent = data.ok ? `ok ${new Date().toLocaleTimeString()}` : `errore: ${data.error}`;
        if (!data.ok) notice(`Impossibile conservare i salvataggi nel browser: ${data.error}`, 'bad');
        break;
      case 'ready':
        memory = data.memory;
        base = data.state;
        loopStats = data.loopStats || null;
        cameraBuffer = data.cameraBuffer;
        if (data.stateSize !== STATE_SIZE) {
          notice(`Struct condivisa incoerente (${data.stateSize} B, attesi ${STATE_SIZE}): ricompila.`, 'bad', true);
          return;
        }
        log(`Modulo WASM pronto in ${(performance.now() - t0).toFixed(0)} ms`);
        bench.startedAt = performance.now();
        for (const id of ['throttle', 'audio', 'save']) $(id).disabled = false;
        storageAvailable = !data.storageError;
        if (data.storageError) featureMessage(`Salvataggi non disponibili: ${data.storageError}`, true);
        refreshFeatureControls();
        if (storageAvailable && readI('status') === 2) initializeFeatures();
        initAudio();
        graphicsLost = false;
        if (!loopsStarted) {
          loopsStarted = true;
          requestAnimationFrame(frame);
          setInterval(updateStats, 250);
        }
        if (microphoneBuffer) worker.postMessage({ type: 'microphone-buffer', buffer: microphoneBuffer });
        break;
      default:
        break;
    }
  };
  // ?args=a,b passes extra argv to the frontend (e.g. --io-selftest for large-file diagnostics).
  const extraArgs = (new URLSearchParams(location.search).get('args') || '').split(',').filter(Boolean);
  if (useSw) extraArgs.push('--sw');
  // ?cpu=NN underclocks the emulated CPU (Citra's classic fix for CPU-bound heavy games).
  const cpuClock = parseInt(new URLSearchParams(location.search).get('cpu'), 10);
  if (cpuClock >= 25 && cpuClock <= 400) {
    extraArgs.push(`--opt=citra_cpu_clock_percentage=${cpuClock}`);
    log(`[gaemboy] clock CPU emulata al ${cpuClock}%`);
  }
  // GPU upload path for vertex/index/uniform data. 'batch' queues the draws of a frame and uploads
  // their data at once: 40% less CPU time in the browser's GPU process than 'ring' (a sub-upload per
  // draw into one buffer) on Windows. Apple devices keep 'orphan' (a new buffer per upload) until
  // batch is tested there. ?stream=batch / ring / orphan override.
  // ?prime=0: warmed-up shaders are validated at their first use instead of during the warm-up.
  if (new URLSearchParams(location.search).get('prime') === '0') extraArgs.push('--prime=0');
  { const idx = new URLSearchParams(location.search).get('idx16'); if (idx === '0' || idx === '1' || idx === '2') extraArgs.push(`--idx16=${idx}`); }
  const streamParam = new URLSearchParams(location.search).get('stream');
  const apple = /iPad|iPhone|Macintosh/.test(navigator.userAgent);
  const stream = /^(batch|ring|orphan)$/.test(streamParam || '') ? streamParam : apple ? 'orphan' : 'batch';
  if (stream !== 'orphan') extraArgs.push(`--stream=${stream}`);
  // Lighting/fog tables: rewriting the table texture that earlier draws of the frame read stalls
  // the GPU (on Metal it splits the render pass, very costly on Apple's tile-based GPUs; Direct3D
  // pays too: NSMB2 world map 12.2 -> 10.0 ms/frame), so every distinct table keeps its own place in
  // the texture and is sent once (--lut=3). ?lut=0 (one texture), 1 (diagnostic: first upload only,
  // wrong lighting), 2 (a fresh texture from a pool for every change) override.
  // ?timing=2: the [frame-split] log line also splits the draw time (costs a few clock reads per draw).
  if (new URLSearchParams(location.search).get('timing') === '2') extraArgs.push('--timing=2');
  { const lut = new URLSearchParams(location.search).get('lut');
    extraArgs.push(`--lut=${/^[0-2]$/.test(lut || '') ? lut : 3}`); }
  // ?links=N: most shader links requested by the game at once (default 4, 0 = no limit).
  { const links = new URLSearchParams(location.search).get('links');
    if (/^\d{1,2}$/.test(links || '')) extraArgs.push(`--max-links=${links}`); }
  // ?hold=0 shows pictures whose background still waits for its shader (default: keep the last one).
  if (new URLSearchParams(location.search).get('hold') === '0') extraArgs.push('--hold=0');
  // ?shaders=sync disables background shader linking (default: async, draws skipped until ready).
  if (new URLSearchParams(location.search).get('shaders') === 'sync') extraArgs.push('--shaders=sync');
  let offscreen = null;
  if (!useSw && canvas.transferControlToOffscreen) {
    try {
      offscreen = canvas.transferControlToOffscreen();
    } catch (err) {
      log(`[video] OffscreenCanvas non disponibile, uso software: ${err.message}`);
    }
  }
  // Ask to keep site storage (saves and the local ROM copy) from being evicted under pressure.
  navigator.storage?.persist?.().catch(() => {});
  if (offscreen) {
    worker.postMessage({ type: 'boot', file, extraArgs, canvas: offscreen, glPerf: urlParams.get('glperf') === '0' ? 0 : urlParams.get('glperf') === '2' ? 2 : 1 }, [offscreen]);
  } else {
    if (!extraArgs.includes('--sw')) extraArgs.push('--sw');
    worker.postMessage({ type: 'boot', file, extraArgs });
  }
}

// ---------------------------------------------------------------- video + input loop
let lastSeq = 0;
let lastMsgSeq = 0;
let image = null;
let keyButtons = 0;
const keySticks = new Set();
let padName = '';

function readGamepad() {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  const pad = [...pads].find((p) => p && p.connected);
  if (!pad) {
    padName = '';
    return { buttons: 0, axes: [0, 0, 0, 0] };
  }
  padName = pad.id;
  let buttons = 0;
  for (const [idx, id] of Object.entries(PAD_BUTTONS)) {
    const b = pad.buttons[idx];
    if (b && (b.pressed || b.value > 0.5)) buttons |= 1 << id;
  }
  // XInput: the Guide button is usually taken by the Xbox Game Bar, so View + Menu
  // (Select + Start) pressed together act as HOME.
  const SEL_START = (1 << 2) | (1 << 3);
  if ((buttons & SEL_START) === SEL_START) buttons = (buttons & ~SEL_START) | (1 << 14);
  const axes = [0, 1, 2, 3].map((i) => {
    const v = pad.axes[i] || 0;
    return Math.abs(v) < PAD_DEADZONE ? 0 : v;
  });
  return { buttons, axes };
}

// Frame pacing. The page measures the display refresh (its main thread is idle, unlike the
// emulator worker) and sends it to the worker, which locks its frame loop to it when it can.
// Pacing check: for each new canvas frame, how many refreshes since the previous one. Smooth =
// always the same count (1 at 60 Hz, 2 at 120 Hz); anything else means a frame stayed on screen
// longer or shorter than its neighbours. window.__gb3ds.vsync = [frames after 1, 2, 3, 4+ refreshes].
let loopStats = null;
let lastCoreMsg = { text: '', repeats: 0 };
let lastCommits = 0;
let lastRefreshTs = 0;
let refreshesSinceCommit = 0;
const refreshDeltas = [];
let sentRefresh = 0;
const vsyncLoop = new URLSearchParams(location.search).get('vsync') === '1';
bench.vsync = [0, 0, 0, 0];
function checkPacing(ts) {
  const dt = lastRefreshTs ? ts - lastRefreshTs : 0;
  lastRefreshTs = ts;
  if (dt > 2 && dt < 100) {
    refreshDeltas.push(dt);
    if (refreshDeltas.length > 120) refreshDeltas.shift();
    if (refreshDeltas.length >= 30 && refreshDeltas.length % 30 === 0) {
      const sorted = [...refreshDeltas].sort((a, b) => a - b);
      const refresh = sorted[Math.floor(sorted.length / 4)];
      // Opt-in (?vsync=1): on Chromium the page's refreshes wait on the worker's canvas frames, so
      // on a slow GPU the two loops drag each other down to ~30 Hz; the timer loop paces better.
      if (worker && vsyncLoop && Math.abs(refresh - sentRefresh) > 0.05) {
        sentRefresh = refresh;
        worker.postMessage({ type: 'refresh', ms: refresh });
      }
    }
  }
  if (!loopStats) return;
  // Wake the worker's vsync loop: one tick per display refresh.
  Atomics.add(loopStats, 4, 1);
  Atomics.notify(loopStats, 4);
  const commits = Atomics.load(loopStats, 0);
  refreshesSinceCommit++;
  if (commits !== lastCommits) {
    // Count only at full speed and between consecutive refreshes.
    if (dt < 1.5 * refreshDeltas[Math.floor(refreshDeltas.length / 4)] && readI('status') === 2 && readF('emuFps') > 55) {
      bench.vsync[Math.min(4, refreshesSinceCommit) - 1]++;
    }
    refreshesSinceCommit = 0;
    lastCommits = commits;
  }
}

function frame(ts) {
  if (!memory) { requestAnimationFrame(frame); return; } // restarting
  checkPacing(ts);
  const acceptingInput = !gameMenu.open && !document.hidden && readI('status') === 2;
  const pad = acceptingInput ? readGamepad() : { buttons: 0, axes: [0, 0, 0, 0] };
  const touch = touchControls.read();
  writeI('buttons', acceptingInput ? keyButtons | pad.buttons | touch.buttons : 0);
  const key = { analogLX: 0, analogLY: 0, analogRX: 0, analogRY: 0 };
  for (const code of keySticks) {
    const [axis, dir] = STICK_KEYS[code];
    key[axis] += dir;
  }
  const axis = (k, index) => writeI(k, acceptingInput
    ? Math.round(Math.max(-1, Math.min(1, key[k] || touch.axes[index] || pad.axes[index])) * 0x7fff) : 0);
  axis('analogLX', 0);
  axis('analogLY', 1);
  axis('analogRX', 2);
  axis('analogRY', 3);

  // video (in WebGL2 mode the worker draws directly onto the OffscreenCanvas)
  if (ctx) {
    const seq = readI('frameSeq');
    if (seq !== lastSeq) {
      lastSeq = seq;
      const w = readI('fbWidth');
      const h = readI('fbHeight');
      const ptr = readI('fbPtr');
      if (w > 0 && h > 0) {
        if (!image || image.width !== w || image.height !== h) {
          canvas.width = w;
          canvas.height = h;
          image = new ImageData(w, h);
        }
        image.data.set(u8().subarray(ptr, ptr + w * h * 4));
        ctx.putImageData(image, 0, 0);
      }
    }
  }
  requestAnimationFrame(frame);
}

// Status pill in the game header: what the emulator is busy with, briefly and only while it lasts
// (start-up, shader warm-up with progress, new shaders being built, sustained slowdown).
const pill = { lastActive: 0, slowSince: 0 };
function updateStatusPill(status, speed) {
  const el = $('status-pill');
  if (!el) return;
  const now = performance.now();
  let text = '';
  let progress = null; // 0..1, -1 = indeterminate, null = no bar
  let count = '';
  let tone = '';
  if (graphicsLost) {
    text = 'Ripristino della grafica';
    progress = -1;
  } else if (status === 0 || status === 1) {
    text = 'Avvio';
    progress = -1;
  } else if (status === 2) {
    const total = readI('shaderWarmTotal');
    const done = readI('shaderWarmDone');
    const compiling = readI('shaderCompiling');
    if (speed >= 90) pill.slowSince = 0;
    else if (!pill.slowSince) pill.slowSince = now;
    const stuck = watchdog.reported ? Math.round((now - watchdog.since) / 1000) : 0;
    if (stuck) {
      // No banner over the game: this usually ends by itself when a big shader is ready.
      text = `${compiling > 0 ? 'In attesa degli shader' : 'Nessuna risposta'} · ${stuck} s`;
      tone = 'slow';
    } else if (total > 0 && done < total) {
      text = 'Shader'; // warm-up of this game's known shaders
      progress = done / total;
      count = `${done}/${total}`;
    } else if (compiling > 0) {
      text = 'Nuovi shader';
      progress = -1;
      if (compiling > 1) count = String(compiling);
    } else if (pill.slowSince && now - pill.slowSince > 3000 && !document.hidden) {
      text = `Rallentamento · ${speed.toFixed(0)}%`;
      tone = 'slow';
    }
  }
  if (text) {
    pill.lastActive = now;
    el.querySelector('.pill-text').textContent = text;
    el.querySelector('.pill-count').textContent = count;
    const bar = el.querySelector('.pill-bar');
    bar.hidden = progress === null;
    bar.classList.toggle('indeterminate', progress === -1);
    bar.firstElementChild.style.width = progress >= 0 ? `${Math.round(progress * 100)}%` : '';
    el.dataset.tone = tone;
    el.classList.add('show');
  } else if (now - pill.lastActive > 1200) {
    // Lingers a moment so short bursts (one new shader) do not flicker.
    el.classList.remove('show');
  }
}

let loadFailed = false;
function updateStats() {
  if (!memory) { updateStatusPill(0, 0); return; } // restarting
  const status = readI('status');
  refreshFeatureControls();
  const frames = readI('framesTotal');
  const fps = readF('emuFps');
  const avgMs = readF('avgFrameMs');
  const audio = readI('audioFrames');
  const elapsed = (performance.now() - bench.startedAt) / 1000;
  const speed = (100 * fps) / NATIVE_FPS;
  updateStatusPill(status, speed);
  const buffered = (readI('audioWrite') - readI('audioRead')) >>> 0;
  $('s-status').textContent = STATUS[status] ?? status;
  $('game-status').textContent = status === 2 ? (romCopyPct != null && romCopyPct < 100 ? `Prima partita: copia locale del gioco ${romCopyPct}%` : '') : status === 3 ? 'Errore: apri il Menu per cambiare gioco.' : 'Caricamento…';
  $('s-renderer').textContent = ctx ? 'Software (CPU)' : 'WebGL2 (GPU)';
  $('s-status').className = status === 2 ? 'good' : status === 3 ? 'bad' : 'mid';
  $('s-load').textContent = readF('loadMs') ? `${readF('loadMs').toFixed(0)} ms` : '—';
  $('s-frames').textContent = frames;
  $('s-fps').textContent = fps.toFixed(1);
  $('s-speed').textContent = `${speed.toFixed(0)}%`;
  $('s-speed').className = speed >= 95 ? 'good' : speed >= 60 ? 'mid' : 'bad';
  $('s-ms').textContent = `${avgMs.toFixed(1)} ms (budget 16,7)`;
  $('s-audio').textContent = audio
    ? `${(audio / AUDIO_HZ).toFixed(1)} s · buffer ${((1000 * buffered) / AUDIO_HZ).toFixed(0)} ms${audioOn ? '' : ' · muto'}`
    : `nessun campione${audioOn ? '' : ' · muto'}`;
  $('s-input').textContent = padName ? `tastiera + ${padName.slice(0, 28)}` : 'tastiera + touch';
  const padInd = $('pad-indicator');
  if (padInd && padInd.title !== padName) {
    padInd.title = padName;
    padInd.hidden = !padName;
    document.body.classList.toggle('pad-connected', !!padName);
    if (!padName) document.body.classList.remove('show-touch');
    touchControls.reset();
  }
  $('s-mem').textContent = `${navigator.hardwareConcurrency} core · ${(memory.buffer.byteLength / 1048576).toFixed(0)} MB`;
  const now = performance.now();
  if (now - logRate.t >= 2000) {
    logRate = { t: now, total: logTotal, perSec: ((logTotal - logRate.total) * 1000) / (now - logRate.t) };
  }
  $('s-log').textContent = `${logRate.perSec.toFixed(0)} righe/s`;
  $('s-log').className = logRate.perSec > 50 ? 'mid' : '';
  const msgSeq = readI('messageSeq');
  if (msgSeq !== lastMsgSeq) {
    lastMsgSeq = msgSeq;
    const bytes = u8().slice(base + OFF.message, base + OFF.message + 256);
    const msg = new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(0)));
    // A stopped core can repeat the same message every frame: log it once, then a count.
    if (msg === lastCoreMsg.text) {
      lastCoreMsg.repeats++;
    } else {
      if (lastCoreMsg.repeats) log(`[core] (messaggio precedente ripetuto ${lastCoreMsg.repeats} volte)`);
      lastCoreMsg = { text: msg, repeats: 0 };
      log(`[core] ${msg}`);
      if (!graphicsLost) {
        notice(msg, status === 3 || /encrypt|fail|error|unable|not supported/i.test(msg) ? 'bad' : 'info', status === 3);
      }
    }
  }
  if (status === 3 && !loadFailed) {
    loadFailed = true;
    if ($('notice').hidden) notice('Il core non è riuscito a caricare il file (Menu → Avanzate).', 'bad', true);
  }
  bench.frames.push({ t: elapsed, frames, fps, avgMs, audioSeconds: audio / AUDIO_HZ, status });
  if (bench.frames.length > 4000) bench.frames.splice(0, bench.frames.length - 4000);
  checkFreeze(status, frames, now);
}

// Watchdog: the stats above are read from shared memory, so they keep updating even when the
// emulator thread is stuck — a frame counter that stops while "running" means a freeze.
const watchdog = { frames: -1, since: 0, reported: false };
function checkFreeze(status, frames, now) {
  if (status !== 2 || frames !== watchdog.frames || graphicsLost) {
    if (watchdog.reported && status === 2) {
      log(`[watchdog] l'emulazione è ripartita (frame ${frames})`);
    }
    watchdog.frames = frames;
    watchdog.since = now;
    watchdog.reported = false;
    return;
  }
  if (!watchdog.reported && now - watchdog.since > 5000 && !document.hidden) {
    watchdog.reported = true;
    log(`[watchdog] nessun frame da ${((now - watchdog.since) / 1000).toFixed(1)} s (fermo a ${frames})`);
  }
}

// Per-second breakdown sent by the worker (see gaemboy3ds-worker.js): kept for the log export.
const perfHistory = [];
// Running totals of frame gaps (see the worker), readable as window.__gb3ds.hitch; reset with
// window.__gb3ds.resetHitch() to measure one stretch of play.
const newHitch = () => ({ seconds: 0, ticks: 0, gaps: [0, 0, 0, 0, 0], lostMs: 0, glCalls: 0, tickMs: 0, glByName: {}, glMsByName: {}, slow: [] });
bench.hitch = newHitch();
bench.resetHitch = () => { bench.hitch = newHitch(); bench.vsync = [0, 0, 0, 0]; };
// Benchmarks: save/load a state slot without the menu (window.__gb3ds.state('load', 9)).
bench.state = (what, slot) => requestCommand(`${what}-state`, { slot });
bench.syncSaves = () => requestCommand('sync-saves');
bench.logHistory = logHistory;
bench.loseContext = () => worker?.postMessage({ type: 'debug-lose-context' });
bench.perfHistory = perfHistory;
let romCopyPct = null;
function onPerf(p) {
  const t = bench.startedAt ? (performance.now() - bench.startedAt) / 1000 : 0;
  perfHistory.push({ t: Math.round(t * 10) / 10, ...p });
  const h = bench.hitch;
  h.seconds++;
  h.ticks += p.ticks;
  h.tickMs += p.tickMs;
  h.lostMs += p.lostMs || 0;
  h.glCalls += p.glCalls || 0;
  (p.gaps || []).forEach((n, i) => { h.gaps[i] += n; });
  for (const [k, n] of Object.entries(p.glByName || {})) h.glByName[k] = (h.glByName[k] || 0) + n;
  for (const [k, n] of Object.entries(p.glMsByName || {})) h.glMsByName[k] = (h.glMsByName[k] || 0) + n;
  if (p.slow?.length && h.slow.length < 400) h.slow.push(...p.slow.map((x) => `${Math.round(t)}s ${x}`));
  romCopyPct = p.romCopy;
  if (perfHistory.length > 900) perfHistory.splice(0, perfHistory.length - 900);
  const glTotal = Object.values(p.gl).reduce((a, b) => a + b, 0);
  const links = p.compiles.linkProgram || 0;
  const el = $('s-perf');
  el.textContent = `${p.loop ? `${p.loop} · ` : ''}GL ${glTotal.toFixed(0)} ms/s · shader ${(p.gl.shader || 0).toFixed(0)} ms` +
    `${links ? ` (${links} link)` : ''} · file ${p.fileMs} ms` +
    `${p.romCopy != null && p.romCopy < 100 ? ` · copia ROM ${p.romCopy}%` : ''} · frame max ${p.tickMax} ms`;
  el.className = p.tickMax > 100 ? 'bad' : p.tickMax > 34 ? 'mid' : '';
  for (const l of p.long) log(`[perf] chiamata lenta: ${l}`);
}

function downloadLog() {
  const report = {
    when: new Date().toISOString(),
    userAgent: navigator.userAgent,
    cores: navigator.hardwareConcurrency,
    url: location.href,
    renderer: ctx ? 'software' : 'webgl2',
    rom: $('rom-info').textContent,
    notice: $('notice').hidden ? '' : $('notice').textContent,
    watchdog,
    stats: bench.frames.slice(-240),
    perf: perfHistory,
    logs: logHistory,
  };
  const blob = new Blob([JSON.stringify(report, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gaemboy3ds-log-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('dl-log').onclick = downloadLog;

// ---------------------------------------------------------------- local game library
// Chromium keeps a FileSystemDirectoryHandle (permission may be asked again after a reload);
// Safari/Firefox use <input webkitdirectory>, whose files must be selected again on each visit.
const LIB_META_KEY = 'gb3ds-library-meta';
const LIB_LAST_KEY = 'gb3ds-library-last';
const hasDirectoryPicker = typeof window.showDirectoryPicker === 'function';
let library = null; // { folderName, games, truncated, live }
let rootHandle = null;
let pendingGamePath = null; // game to launch once the folder is selected again (Safari/Firefox)

function libStatus(text, error = false) {
  $('lib-status').textContent = text;
  $('lib-status').className = error ? 'bad' : '';
}

function formatSize(bytes) {
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

function renderLibrary() {
  const list = $('lib-list');
  list.replaceChildren();
  $('library').hidden = !library && !rootHandle;
  $('lib-forget').disabled = !library && !rootHandle;
  $('lib-refresh').disabled = !library && !rootHandle;
  if (!library) return;
  $('lib-filter').hidden = library.games.length < 8;
  const query = $('lib-filter').value.trim().toLowerCase();
  const last = localStorage.getItem(LIB_LAST_KEY);
  for (const game of library.games) {
    if (query && !game.path.toLowerCase().includes(query)) continue;
    const item = document.createElement('li');
    const play = document.createElement('button');
    play.type = 'button';
    play.textContent = 'Gioca';
    play.disabled = !!worker;
    if (!library.live) play.title = hasDirectoryPicker
      ? 'Chiede di nuovo il permesso di lettura e avvia il gioco'
      : 'Apre la scelta della cartella: conferma la stessa cartella e il gioco parte';
    play.onclick = () => (library.live ? launchGame(game) : reconnectAndLaunch(game));
    const label = document.createElement('span');
    label.className = 'game';
    label.textContent = game.path + (game.path === last ? '  · ultimo avviato' : '');
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = formatSize(game.size);
    item.append(play, label, meta);
    list.append(item);
  }
}

function showLibrary(result, live) {
  library = { ...result, live };
  const count = result.games.length;
  const where = result.folderName ? `«${result.folderName}»` : 'la cartella';
  let text = count ? `${count} ${count === 1 ? 'gioco' : 'giochi'} in ${where}.` : `Nessun gioco 3DS trovato in ${where}.`;
  if (result.truncated) text += ' Elenco limitato ai primi 2000 file.';
  if (!live) {
    text += hasDirectoryPicker
      ? ' Premi «Riconnetti cartella» per leggerla di nuovo.'
      : ' Premi «Gioca» e conferma la stessa cartella.';
  }
  libStatus(text);
  try {
    localStorage.setItem(LIB_META_KEY, JSON.stringify(metadataOf(result)));
  } catch { /* metadata only: the library still works for this session */ }
  renderLibrary();
}

async function scanRoot(requestAccess) {
  if (!rootHandle) return;
  let permission = await rootHandle.queryPermission({ mode: 'read' });
  if (permission !== 'granted' && requestAccess) permission = await rootHandle.requestPermission({ mode: 'read' });
  if (permission !== 'granted') {
    $('lib-refresh').textContent = 'Riconnetti cartella';
    const saved = readSavedMetadata();
    if (saved) showLibrary(saved, false);
    else libStatus(`Cartella «${rootHandle.name}» memorizzata: premi «Riconnetti cartella» per leggerla.`);
    renderLibrary();
    return;
  }
  $('lib-refresh').textContent = 'Aggiorna';
  libStatus('Lettura della cartella…');
  showLibrary(await scanDirectoryHandle(rootHandle), true);
}

function readSavedMetadata() {
  try {
    const saved = JSON.parse(localStorage.getItem(LIB_META_KEY) || 'null');
    return saved && Array.isArray(saved.games) ? saved : null;
  } catch {
    return null;
  }
}

// Browsers cannot reopen a folder without a user gesture, nor preselect its path in the dialog;
// the click on «Gioca» provides the gesture, and macOS usually opens the last used folder.
async function reconnectAndLaunch(game) {
  if (worker) return;
  ensureAudio();
  if (!hasDirectoryPicker) {
    pendingGamePath = game.path;
    libStatus(`Conferma la cartella «${library.folderName || 'dei giochi'}» per avviare «${game.name}».`);
    $('lib-dir').value = '';
    $('lib-dir').click();
    return;
  }
  if (!rootHandle) {
    await pickFolder();
  } else {
    try {
      await scanRoot(true);
    } catch (err) {
      libStatus(`Impossibile leggere la cartella: ${err.message}`, true);
      return;
    }
  }
  if (library?.live) launchFromLibrary(game.path, game.size);
}

function launchFromLibrary(path, size) {
  const candidates = library.games.filter((g) => g.path === path);
  const game = candidates.find((g) => g.size === size) || candidates[0];
  if (game) launchGame(game);
  else libStatus(`«${path}» non è presente nella cartella selezionata: scegli il gioco dall'elenco aggiornato.`, true);
}

async function pickFolder() {
  pendingGamePath = null;
  if (!hasDirectoryPicker) {
    $('lib-dir').value = '';
    $('lib-dir').click();
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ id: 'gb3ds-games', mode: 'read' });
    rootHandle = handle;
    try {
      await saveRootHandle(handle);
    } catch (err) {
      libStatus(`La cartella non potrà essere ricordata dopo il ricaricamento: ${err.message}`, true);
    }
    await scanRoot(true);
  } catch (err) {
    if (err.name !== 'AbortError') libStatus(`Impossibile leggere la cartella: ${err.message}`, true);
  }
}

async function launchGame(game) {
  if (worker) return;
  ensureAudio();
  try {
    const file = await openGame(game);
    localStorage.setItem(LIB_LAST_KEY, game.path);
    boot(file);
  } catch (err) {
    const missing = err.name === 'NotFoundError' || err.name === 'NotReadableError';
    libStatus(missing
      ? `«${game.path}» non è più leggibile (spostato, rinominato o modificato): premi «${$('lib-refresh').textContent}».`
      : `Impossibile aprire «${game.path}»: ${err.message}`, true);
  }
}

$('lib-pick').onclick = pickFolder;
$('lib-dir').onchange = (e) => {
  const pending = pendingGamePath;
  pendingGamePath = null;
  if (!e.target.files.length) return;
  const previous = library?.games.find((g) => g.path === pending);
  $('lib-refresh').textContent = 'Aggiorna';
  showLibrary(gamesFromFileList(e.target.files), true);
  if (pending) launchFromLibrary(pending, previous?.size);
};
$('lib-dir').addEventListener('cancel', () => { pendingGamePath = null; });
$('lib-refresh').onclick = () => {
  if (rootHandle) scanRoot(true).catch((err) => libStatus(`Impossibile leggere la cartella: ${err.message}`, true));
  else pickFolder();
};
$('lib-forget').onclick = async () => {
  try {
    await forgetRootHandle();
  } catch { /* nothing stored */ }
  localStorage.removeItem(LIB_META_KEY);
  localStorage.removeItem(LIB_LAST_KEY);
  rootHandle = null;
  library = null;
  $('lib-dir').value = '';
  $('lib-refresh').textContent = 'Aggiorna';
  $('lib-filter').hidden = true;
  libStatus('Cartella dimenticata. I salvataggi nel browser non sono stati toccati.');
  renderLibrary();
};
$('lib-filter').oninput = renderLibrary;

(async function restoreLibrary() {
  if (!hasDirectoryPicker) {
    $('lib-refresh').textContent = 'Riseleziona cartella';
    const saved = readSavedMetadata();
    if (saved) showLibrary(saved, false);
    return;
  }
  try {
    rootHandle = (await loadRootHandle()) || null;
    await scanRoot(false);
  } catch (err) {
    libStatus(`Impossibile ripristinare la cartella: ${err.message}`, true);
  }
})();

// ---------------------------------------------------------------- UI
async function startDemo(name) {
  ensureAudio();
  try {
    const res = await fetch(`./homebrew/${name}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    boot(new File([await res.blob()], name));
  } catch (err) {
    notice(`Impossibile aprire la demo ${name}: ${err.message}. Usa «Apri ROM».`, 'bad');
  }
}
$('demo').onclick = () => startDemo($('demo').dataset.file);
$('demo3d').onclick = () => startDemo($('demo3d').dataset.file);
// Hosted builds only ship redistributable demos: hide buttons whose file is not deployed.
function hideEmptyDemos() {
  const picker = document.querySelector('.demo-picker');
  if (picker && ['demo', 'demo3d'].every((id) => $(id).hidden)) picker.hidden = true;
}
for (const id of ['demo', 'demo3d']) {
  const hide = () => { $(id).hidden = true; hideEmptyDemos(); };
  fetch(`./homebrew/${$(id).dataset.file}`, { method: 'HEAD' })
    .then((r) => { if (!r.ok) hide(); })
    .catch(hide);
}
$('pick').onclick = () => $('file').click();
$('file').onchange = (e) => {
  const file = e.target.files[0];
  if (!file) return;
  ensureAudio();
  boot(file);
};
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (!file || worker) return;
  ensureAudio();
  boot(file);
});
$('throttle').onclick = () => {
  const next = readI('throttle') ? 0 : 1;
  writeI('throttle', next);
  $('throttle').textContent = next ? 'Velocità: 60 fps' : 'Velocità: massima';
};
$('audio').onclick = async () => {
  audioOn = !audioOn;
  await ensureAudio();
  if (audioNode) audioNode.port.postMessage({ type: 'mute', muted: !audioOn });
  if (audioCtx) audioCtx.resume();
  $('audio').textContent = audioOn ? 'Audio: on' : 'Audio: off';
};
$('save').onclick = () => worker && worker.postMessage({ type: 'sync' });
$('open-menu').onclick = () => {
  resetInput();
  gameMenu.showModal();
  refreshFeatureControls();
};
$('close-menu').onclick = () => gameMenu.close();
gameMenu.addEventListener('close', () => {
  resetInput();
  refreshFeatureControls();
  canvas.focus({ preventScroll: true });
});
$('back-library').onclick = async () => {
  if (!confirm('Tornare alla selezione giochi? I progressi non salvati nel gioco o in uno stato andranno persi.')) return;
  resetInput();
  if (storageAvailable) {
    const result = await performFeature('sync-saves');
    if (!result) return;
  }
  // A fresh document is required to recreate the worker and its transferred canvas.
  const url = new URL(location.href);
  url.searchParams.delete('demo');
  location.replace(url.href);
};

$('state-slot').onchange = refreshFeatureControls;
$('state-save').onclick = () => {
  const slot = slots.find((item) => item.slot === Number($('state-slot').value));
  if (slot?.exists && !confirm(`Sovrascrivere lo stato nello slot ${slot.slot}?`)) return;
  performFeature('save-state', { slot: Number($('state-slot').value) }, 'Stato salvato nel browser.');
};
$('state-load').onclick = () => {
  performFeature('load-state', { slot: Number($('state-slot').value) }, 'Stato caricato.');
};
$('state-delete').onclick = () => {
  const slot = Number($('state-slot').value);
  if (confirm(`Eliminare lo stato nello slot ${slot}?`)) {
    performFeature('delete-state', { slot }, 'Stato eliminato.');
  }
};
$('export-saves').onclick = async () => {
  const result = await performFeature('export-saves');
  if (!result) return;
  const url = URL.createObjectURL(result.archive);
  const link = document.createElement('a');
  link.href = url;
  link.download = `gaemboy3ds-backup-${new Date().toISOString().slice(0, 10)}.zip`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  featureMessage(`Backup esportato: ${result.files} file.`);
};
$('cheat-add').onclick = async () => {
  const name = $('cheat-name').value.trim();
  const code = $('cheat-code').value.trim();
  if (!name || !code) {
    featureMessage('Inserisci il nome e il codice Gateway.', true);
    return;
  }
  const result = await performFeature('add-cheat', {
    name, code, enabled: $('cheat-enabled').checked,
  }, 'Cheat aggiunto.');
  if (result) {
    $('cheat-name').value = '';
    $('cheat-code').value = '';
    $('cheat-enabled').checked = false;
  }
};

// ---------------------------------------------------------------- microphone and camera
let microphoneStream = null;
let microphoneContext = null;
let microphoneNode = null;
let microphoneBuffer = null;
let cameraStream = null;
let cameraVideo = null;
let cameraTimer = null;
let pageActive = true;

function stopMicrophone() {
  if (microphoneBuffer) Atomics.store(new Int32Array(microphoneBuffer, 0, 3), 2, 0);
  if (worker) worker.postMessage({ type: 'microphone-buffer', buffer: null });
  if (microphoneStream) microphoneStream.getTracks().forEach((track) => track.stop());
  if (microphoneNode) microphoneNode.disconnect();
  if (microphoneContext && microphoneContext.state !== 'closed') {
    microphoneContext.close().catch((err) => log(`[microfono] chiusura: ${err}`));
  }
  microphoneStream = microphoneContext = microphoneNode = microphoneBuffer = null;
  $('mic-toggle').textContent = 'Attiva microfono';
  $('mic-status').textContent = 'Disattivato';
}

async function startMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode || !window.SharedArrayBuffer) {
    throw new Error('Il browser non supporta la cattura audio richiesta.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {
    channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
  }, video: false });
  if (!pageActive) {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error('Pagina chiusa.');
  }
  microphoneStream = stream;
  try {
    microphoneContext = new AudioContext({ latencyHint: 'interactive' });
    await microphoneContext.audioWorklet.addModule('./gaemboy3ds-microphone.js?v=27');
    if (!pageActive) throw new Error('Pagina chiusa.');
    microphoneBuffer = new SharedArrayBuffer(12 + 65536 * 2);
    microphoneNode = new AudioWorkletNode(microphoneContext, 'gaemboy3ds-microphone', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: { buffer: microphoneBuffer },
    });
    const source = microphoneContext.createMediaStreamSource(stream);
    const silent = microphoneContext.createGain();
    silent.gain.value = 0;
    source.connect(microphoneNode).connect(silent).connect(microphoneContext.destination);
    worker.postMessage({ type: 'microphone-buffer', buffer: microphoneBuffer });
    await microphoneContext.resume();
    if (!pageActive || microphoneContext.state !== 'running') throw new Error('Acquisizione audio non avviata.');
    stream.getAudioTracks()[0].addEventListener('ended', () => {
      stopMicrophone();
      featureMessage('Microfono scollegato.', true);
      refreshFeatureControls();
    }, { once: true });
    microphoneNode.addEventListener('processorerror', () => {
      stopMicrophone();
      featureMessage('Elaborazione del microfono interrotta.', true);
      refreshFeatureControls();
    }, { once: true });
    $('mic-toggle').textContent = 'Disattiva microfono';
    $('mic-status').textContent = 'Attivo';
  } catch (err) {
    stopMicrophone();
    throw err;
  }
}

function stopCamera() {
  if (cameraTimer) clearInterval(cameraTimer);
  if (memory && cameraBuffer) Atomics.store(new Int32Array(memory.buffer, cameraBuffer, 2), 1, 0);
  if (cameraStream) cameraStream.getTracks().forEach((track) => track.stop());
  if (cameraVideo) cameraVideo.srcObject = null;
  cameraStream = cameraVideo = cameraTimer = null;
  $('camera-toggle').textContent = 'Attiva fotocamera';
  $('camera-status').textContent = 'Disattivata';
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia || !cameraBuffer) {
    throw new Error('Il browser non supporta la cattura video richiesta.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: $('camera-facing').value }, width: { ideal: 320 }, height: { ideal: 240 } },
    audio: false,
  });
  if (!pageActive) {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error('Pagina chiusa.');
  }
  cameraStream = stream;
  try {
    cameraVideo = document.createElement('video');
    cameraVideo.muted = true;
    cameraVideo.playsInline = true;
    cameraVideo.srcObject = stream;
    await cameraVideo.play();
    if (!pageActive) throw new Error('Pagina chiusa.');
    const frameCanvas = document.createElement('canvas');
    frameCanvas.width = 320;
    frameCanvas.height = 240;
    const context = frameCanvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Impossibile preparare i frame della fotocamera.');
    cameraTimer = setInterval(() => {
      try {
        if (!cameraVideo?.videoWidth) return;
        context.drawImage(cameraVideo, 0, 0, 320, 240);
        const pixels = context.getImageData(0, 0, 320, 240).data;
        const header = new Int32Array(memory.buffer, cameraBuffer, 2);
        if (Atomics.compareExchange(header, 0, 0, 1) !== 0) return;
        try {
          new Uint8Array(memory.buffer, cameraBuffer + 8, pixels.length).set(pixels);
          Atomics.store(header, 1, 1);
        } finally {
          Atomics.store(header, 0, 0);
        }
      } catch (err) {
        stopCamera();
        featureMessage(`Fotocamera interrotta: ${err.message || err}`, true);
        refreshFeatureControls();
      }
    }, 1000 / 30);
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      stopCamera();
      featureMessage('Fotocamera scollegata.', true);
      refreshFeatureControls();
    }, { once: true });
    $('camera-toggle').textContent = 'Disattiva fotocamera';
    $('camera-status').textContent = 'Attiva';
  } catch (err) {
    stopCamera();
    throw err;
  }
}

async function toggleMedia(kind) {
  mediaBusy = true;
  refreshFeatureControls();
  try {
    if (kind === 'microfono') {
      if (microphoneStream) stopMicrophone();
      else await startMicrophone();
    } else {
      if (cameraStream) stopCamera();
      else await startCamera();
    }
  } catch (err) {
    featureMessage(`Impossibile attivare ${kind}: ${err.message || err}`, true);
  } finally {
    mediaBusy = false;
    refreshFeatureControls();
  }
}
$('mic-toggle').onclick = () => toggleMedia('microfono');
$('camera-toggle').onclick = () => toggleMedia('fotocamera');
addEventListener('pagehide', () => {
  resetInput();
  pageActive = false;
  stopMicrophone();
  stopCamera();
  if (worker) worker.postMessage({ type: 'sync' });
});

const isControl = (target) => target instanceof Element &&
  !!target.closest('input, textarea, select, button, summary, a, [contenteditable="true"]');
addEventListener('keydown', (e) => {
  if (!memory || gameMenu.open || readI('status') !== 2 || isControl(e.target)) return;
  if (e.code in KEYMAP) { keyButtons |= 1 << KEYMAP[e.code]; e.preventDefault(); }
  if (e.code in STICK_KEYS) { keySticks.add(e.code); e.preventDefault(); }
});
addEventListener('keyup', (e) => {
  if (e.code in KEYMAP) { keyButtons &= ~(1 << KEYMAP[e.code]); if (!isControl(e.target)) e.preventDefault(); }
  if (e.code in STICK_KEYS) { keySticks.delete(e.code); if (!isControl(e.target)) e.preventDefault(); }
});
let screenPointer = null;
function resetInput() {
  keyButtons = 0;
  keySticks.clear();
  touchControls.reset();
  screenPointer = null;
  if (memory) {
    for (const key of ['buttons', 'analogLX', 'analogLY', 'analogRX', 'analogRY', 'pointerDown']) writeI(key, 0);
  }
}
addEventListener('blur', resetInput);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) resetInput();
  // The frame loop follows the display while visible and falls back to a timer while hidden.
  worker?.postMessage({ type: 'visibility', hidden: document.hidden });
  // iPadOS may discard a background tab without pagehide: save (games, shader list) when hidden.
  if (document.hidden) worker?.postMessage({ type: 'sync' });
});

// libretro pointer space is [-0x7fff, 0x7fff] over the whole output frame; the core maps it onto
// the bottom screen when it falls inside its rectangle. Works for mouse, pen and touch.
function pointer(e, down) {
  if (!memory || gameMenu.open || readI('status') !== 2) return;
  const r = canvas.getBoundingClientRect();
  const coordinate = (position, start, size) =>
    Math.round(Math.max(-1, Math.min(1, ((position - start) / size) * 2 - 1)) * 0x7fff);
  writeI('pointerX', coordinate(e.clientX, r.left, r.width));
  writeI('pointerY', coordinate(e.clientY, r.top, r.height));
  if (down !== undefined) writeI('pointerDown', down ? 1 : 0);
}
function bindScreen() {
  canvas.addEventListener('pointerdown', (e) => {
    if (screenPointer !== null || !memory || gameMenu.open || readI('status') !== 2) return;
    e.preventDefault();
    screenPointer = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
    pointer(e, true);
  });
  canvas.addEventListener('pointermove', (e) => { if (screenPointer === e.pointerId) pointer(e); });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(type, releaseScreen);
}
bindScreen();
function releaseScreen(e) {
  if (screenPointer !== e.pointerId) return;
  if (memory) writeI('pointerDown', 0);
  screenPointer = null;
}

// iOS Safari: stop pinch/double-tap zoom, rubber-band scroll and long-press callouts while playing.
const playing = () => document.body.classList.contains('playing');
const insideMenu = (target) => target instanceof Element && !!target.closest('#game-menu');
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(type, (e) => e.preventDefault());
}
document.addEventListener('touchmove', (e) => {
  if (playing() && !insideMenu(e.target)) e.preventDefault();
}, { passive: false });
let lastTouchEnd = 0;
document.addEventListener('touchend', (e) => {
  const now = Date.now();
  if (playing() && !insideMenu(e.target) && now - lastTouchEnd < 350) e.preventDefault();
  lastTouchEnd = now;
}, { passive: false });
document.addEventListener('dblclick', (e) => {
  if (playing() && !insideMenu(e.target)) e.preventDefault();
});
document.addEventListener('contextmenu', (e) => {
  if (playing() && !insideMenu(e.target)) e.preventDefault();
});
// iOS only lets audio start from a user gesture: resume on touch if it was suspended.
document.addEventListener('pointerdown', () => {
  if (audioOn && audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
}, { capture: true });

const params = new URLSearchParams(location.search);
if (params.has('mute')) { audioOn = false; $('audio').textContent = 'Audio: off'; }
if (params.get('demo') !== null) (params.get('demo') === '3d' ? $('demo3d') : $('demo')).click();
