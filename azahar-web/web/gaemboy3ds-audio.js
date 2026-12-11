// Plays the emulator's audio ring (stereo s16 at the 3DS DSP rate, in shared wasm memory) and
// resamples it linearly to the AudioContext rate.
// The emulator delivers audio in bursts, one per emulated frame, and its frame clock is not the audio
// clock (the frame loop may also be locked to the display's refresh rate, a little faster than the 3DS).
// So playback keeps a small cushion of buffered audio and steers its level with a tiny resampling-rate
// adjustment (at most ±0.6 %, inaudible). After an underrun it fades out and waits until the cushion is
// back (a raised one, if underruns repeat) instead of clicking on every late frame.
// When the emulator runs below full speed (a slow device), it delivers less than real time of audio and
// the cushion can only run dry, fade out and refill over and over (audible as a steady on-off). Then
// playback switches to a pitch-preserving time stretch (WSOLA: overlapping 23 ms grains, each placed
// where its waveform best continues the previous one) that plays the audio at the emulator's speed.
const OFF_WRITE = 348;
const OFF_READ = 352;
const TARGET_MIN_S = 0.045; // cushion kept while playback is clean
const TARGET_MAX_S = 0.15; // largest cushion after repeated underruns
const MAX_LAG_S = 0.25; // beyond this the reader skips ahead (e.g. after the tab was hidden)
const MAX_RATE_ADJUST = 0.006;
const FADE_SAMPLES = 64;
const STRETCH_ON = 0.95; // measured emulator speed below which playback is time-stretched
const STRETCH_OFF = 0.985; // ...and above which it goes back to plain playback
const GRAIN = 768; // source frames per WSOLA grain (~23 ms at the 3DS DSP rate)
const HOP = GRAIN / 2; // output hop: 50 % overlap with a Hann window sums to one
const SEARCH = 160; // ± source frames searched for the best-matching grain position
const STRETCH_TARGET_S = 0.11; // cushion while stretching (slow frames deliver bigger, later bursts)
const HANN = Float32Array.from({ length: GRAIN }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / GRAIN));

class Gaemboy3DSAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.muted = false;
    this.pos = 0;
    this.underruns = 0;
    this.quanta = 0;
    this.waiting = true; // filling the cushion before (re)starting playback
    this.fill = 0; // smoothed buffer level, source frames
    this.bias = 0; // integral term of the rate control
    this.fadeIn = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.cleanQuanta = 0; // quanta played without an underrun
    // emulator speed, measured from how fast audio arrives
    this.speed = 1;
    this.lastWrite = -1;
    this.prodFrames = 0;
    this.prodQuanta = 0;
    // time stretch state
    this.stretch = false;
    this.sbase = 0; // absolute ring frame that ip and prevPos are relative to
    this.ip = 0; // next grain's nominal input position
    this.prevPos = 0;
    this.hasPrev = false;
    this.tailL = new Float32Array(HOP);
    this.tailR = new Float32Array(HOP);
    this.fifoL = new Float32Array(8192);
    this.fifoR = new Float32Array(8192);
    this.fifoLen = 0;
    this.fpos = 0;
    this.segL = new Float32Array(GRAIN + 2 * SEARCH + 64);
    this.segR = new Float32Array(GRAIN + 2 * SEARCH + 64);
    this.segM = new Float32Array(GRAIN + 2 * SEARCH + 64);
    this.port.onmessage = ({ data }) => {
      if (data.type === 'init') {
        this.i32 = new Int32Array(data.buffer);
        this.i16 = new Int16Array(data.buffer);
        this.base = data.state;
        this.ringPtr = data.ringPtr;
        this.ringFrames = data.ringFrames;
        this.srcRate = data.srcRate;
        this.step = data.srcRate / sampleRate;
        this.target = TARGET_MIN_S * data.srcRate;
        this.ready = true;
      } else if (data.type === 'mute') {
        this.muted = data.muted;
      }
    };
  }

  // Fades from the last played sample to silence over the rest of the block (no click).
  fadeOut(left, right, from) {
    for (let i = from; i < left.length; i++) {
      const k = Math.max(0, 1 - (i - from + 1) / FADE_SAMPLES);
      left[i] = this.lastL * k;
      right[i] = this.lastR * k;
    }
    this.lastL = 0;
    this.lastR = 0;
  }

  // Adds one WSOLA grain (HOP frames) to the output fifo. False when not enough audio has arrived.
  makeGrain(write, consume) {
    const avail = (write - this.sbase) >>> 0;
    if (this.ip + SEARCH + GRAIN + 2 > avail || this.fifoLen + HOP > this.fifoL.length) return false;
    // Copy the searched region once: positions ip-SEARCH .. ip+SEARCH+GRAIN (and prevPos+HOP .. +HOP).
    const ipi = Math.floor(this.ip);
    const from = Math.max(0, Math.min(ipi - SEARCH, this.hasPrev ? this.prevPos + HOP : ipi));
    const len = ipi + SEARCH + GRAIN + 1 - from;
    if (len > this.segL.length) return false;
    const ring = this.ringPtr >> 1;
    for (let j = 0; j < len; j++) {
      const a = ring + (((this.sbase + from + j) >>> 0) % this.ringFrames) * 2;
      const l = this.i16[a];
      const r = this.i16[a + 1];
      this.segL[j] = l;
      this.segR[j] = r;
      this.segM[j] = l + r;
    }
    let pos = ipi;
    if (this.hasPrev) {
      // Best continuation of the previous grain: its natural next samples start at prevPos + HOP.
      const want = this.prevPos + HOP - from;
      let best = -Infinity;
      for (let d = -SEARCH; d <= SEARCH; d += 2) {
        const start = ipi + d - from;
        if (start < 0 || start + GRAIN > len) continue;
        let dot = 0;
        let energy = 1e-3;
        for (let j = 0; j < HOP; j += 4) {
          const b = this.segM[start + j];
          dot += this.segM[want + j] * b;
          energy += b * b;
        }
        const score = dot / Math.sqrt(energy);
        if (score > best) {
          best = score;
          pos = start + from;
        }
      }
    }
    const o = pos - from;
    const gain = this.muted ? 0 : 1 / 32768;
    for (let n = 0; n < HOP; n++) {
      const w = HANN[n];
      this.fifoL[this.fifoLen + n] = this.tailL[n] + this.segL[o + n] * w * gain;
      this.fifoR[this.fifoLen + n] = this.tailR[n] + this.segR[o + n] * w * gain;
      const w2 = HANN[n + HOP];
      this.tailL[n] = this.segL[o + n + HOP] * w2 * gain;
      this.tailR[n] = this.segR[o + n + HOP] * w2 * gain;
    }
    this.fifoLen += HOP;
    this.prevPos = pos;
    this.hasPrev = true;
    this.ip += HOP * consume;
    // Drop audio no later grain can use.
    const keep = Math.max(0, Math.floor(Math.min(this.ip - SEARCH, this.prevPos + HOP)));
    this.sbase = (this.sbase + keep) >>> 0;
    this.ip -= keep;
    this.prevPos -= keep;
    return true;
  }

  processStretch(left, right, write, readIdx) {
    let avail = (write - this.sbase) >>> 0;
    if (this.waiting) {
      if (avail > MAX_LAG_S * 2 * this.srcRate) {
        this.sbase = (write - Math.floor(this.target)) >>> 0;
        avail = Math.floor(this.target);
      }
      if (avail < this.target + SEARCH + GRAIN) {
        this.fadeOut(left, right, 0);
        Atomics.store(this.i32, readIdx, this.sbase | 0);
        return true;
      }
      this.waiting = false;
      this.fill = avail;
      this.fadeIn = FADE_SAMPLES;
      this.ip = SEARCH;
      this.prevPos = 0;
      this.hasPrev = false;
      this.tailL.fill(0);
      this.tailR.fill(0);
      this.fifoLen = 0;
      this.fpos = 0;
    }
    // Consumption follows the measured speed, nudged by the cushion level so input and output balance.
    const level = Math.max(0, avail - this.ip);
    this.fill += (level - this.fill) * 0.03;
    const err = Math.max(-1, Math.min(1, (this.fill - this.target) / this.target));
    const consume = Math.max(0.25, Math.min(1.02, this.speed * (1 + 0.12 * err)));
    for (let i = 0; i < left.length; i++) {
      const idx = Math.floor(this.fpos);
      while (idx + 1 >= this.fifoLen) {
        if (!this.makeGrain(write, consume)) break;
      }
      if (idx + 1 >= this.fifoLen) {
        this.fadeOut(left, right, i);
        this.waiting = true;
        this.underruns++;
        this.target = Math.min(TARGET_MAX_S * 1.5 * this.srcRate, this.target * 1.2);
        this.fifoLen = 0;
        this.fpos = 0;
        break;
      }
      const frac = this.fpos - idx;
      let l = this.fifoL[idx] + (this.fifoL[idx + 1] - this.fifoL[idx]) * frac;
      let r = this.fifoR[idx] + (this.fifoR[idx + 1] - this.fifoR[idx]) * frac;
      if (this.fadeIn > 0) {
        const k = 1 - this.fadeIn / FADE_SAMPLES;
        l *= k;
        r *= k;
        this.fadeIn--;
      }
      left[i] = l;
      right[i] = r;
      this.lastL = l;
      this.lastR = r;
      this.fpos += this.step;
    }
    // Drop played fifo frames.
    const used = Math.min(Math.floor(this.fpos), this.fifoLen);
    if (used > 0) {
      this.fifoL.copyWithin(0, used, this.fifoLen);
      this.fifoR.copyWithin(0, used, this.fifoLen);
      this.fifoLen -= used;
      this.fpos -= used;
    }
    Atomics.store(this.i32, readIdx, this.sbase | 0);
    return true;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const left = out[0];
    const right = out[1] || out[0];
    if (!this.ready) return true;
    // Health report for the page (window.__gb3ds.audio), about once a second.
    if (++this.quanta % 375 === 0) {
      this.port.postMessage({ type: 'stats', underruns: this.underruns, cushionMs: Math.round(1000 * this.target / this.srcRate),
        fillMs: Math.round(1000 * this.fill / this.srcRate), speed: Math.round(this.speed * 100), stretch: this.stretch });
    }
    const writeIdx = (this.base + OFF_WRITE) >> 2;
    const readIdx = (this.base + OFF_READ) >> 2;
    const write = Atomics.load(this.i32, writeIdx) >>> 0;

    // Emulator speed = audio frames delivered per real second, over ~0.5 s windows.
    if (this.lastWrite >= 0) this.prodFrames += (write - this.lastWrite) >>> 0;
    this.lastWrite = write;
    if (++this.prodQuanta >= 188) {
      const measured = this.prodFrames / ((this.prodQuanta * left.length * this.srcRate) / sampleRate);
      this.speed = this.speed * 0.6 + Math.min(1.2, measured) * 0.4;
      this.prodFrames = 0;
      this.prodQuanta = 0;
    }
    const wantStretch = this.stretch ? this.speed < STRETCH_OFF : this.speed < STRETCH_ON;
    if (wantStretch !== this.stretch) {
      // Switch modes through a short fade and a refill.
      this.stretch = wantStretch;
      this.fadeOut(left, right, 0);
      this.waiting = true;
      this.fifoLen = 0;
      this.fpos = 0;
      this.sbase = Atomics.load(this.i32, readIdx) >>> 0;
      this.pos = 0;
      this.target = wantStretch ? Math.max(this.target, STRETCH_TARGET_S * this.srcRate) : TARGET_MIN_S * this.srcRate;
      return true;
    }
    if (this.stretch) return this.processStretch(left, right, write, readIdx);
    let read = Atomics.load(this.i32, readIdx) >>> 0;
    let avail = (write - read) >>> 0;

    if (avail > MAX_LAG_S * this.srcRate) {
      read = (write - Math.floor(this.target)) >>> 0;
      avail = Math.floor(this.target);
      this.pos = 0;
      this.fill = avail;
    }
    if (this.waiting) {
      if (avail < this.target) {
        this.fadeOut(left, right, 0);
        Atomics.store(this.i32, readIdx, read | 0);
        return true;
      }
      this.waiting = false;
      this.fill = avail;
      this.fadeIn = FADE_SAMPLES;
    }

    // Rate control: smoothed level (time constant ~0.1 s, longer than the per-frame bursts) against
    // the target, proportional plus a slow integral that absorbs a steady clock difference.
    this.fill += (avail - this.fill) * 0.03;
    const err = (this.fill - this.target) / this.target;
    this.bias = Math.max(-MAX_RATE_ADJUST, Math.min(MAX_RATE_ADJUST, this.bias + err * 2e-5));
    const ratio = 1 + Math.max(-MAX_RATE_ADJUST, Math.min(MAX_RATE_ADJUST, err * 0.003 + this.bias));
    const step = this.step * ratio;

    const ring = this.ringPtr >> 1;
    const frames = this.ringFrames;
    const gain = this.muted ? 0 : 1 / 32768;
    for (let i = 0; i < left.length; i++) {
      const idx = Math.floor(this.pos);
      if (idx + 1 >= avail) {
        // Underrun: fade out, then wait for a (larger) cushion before playing again.
        this.fadeOut(left, right, i);
        this.waiting = true;
        this.underruns++;
        this.cleanQuanta = 0;
        this.target = Math.min(TARGET_MAX_S * this.srcRate, this.target * 1.3);
        break;
      }
      const frac = this.pos - idx;
      const a = ring + (((read + idx) % frames) * 2);
      const b = ring + (((read + idx + 1) % frames) * 2);
      let l = (this.i16[a] + (this.i16[b] - this.i16[a]) * frac) * gain;
      let r = (this.i16[a + 1] + (this.i16[b + 1] - this.i16[a + 1]) * frac) * gain;
      if (this.fadeIn > 0) {
        const k = 1 - this.fadeIn / FADE_SAMPLES;
        l *= k;
        r *= k;
        this.fadeIn--;
      }
      left[i] = l;
      right[i] = r;
      this.lastL = l;
      this.lastR = r;
      this.pos += step;
    }
    // Clean playback slowly lowers a raised cushion again (by 5 % every ~10 s).
    if (!this.waiting && ++this.cleanQuanta >= 3750) {
      this.cleanQuanta = 0;
      this.target = Math.max(TARGET_MIN_S * this.srcRate, this.target * 0.95);
    }
    const consumed = Math.min(Math.floor(this.pos), avail);
    this.pos -= consumed;
    Atomics.store(this.i32, readIdx, (read + consumed) | 0);
    return true;
  }
}

registerProcessor('gaemboy3ds-audio', Gaemboy3DSAudio);
