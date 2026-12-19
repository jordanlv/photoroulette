// Zero-dependency Web Audio API sound effects for Photo Roulette

const STORAGE_KEY = 'photoroulette_muted';

class SoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = localStorage.getItem(STORAGE_KEY) === '1';
  }

  _ensureCtx() {
    if (this.muted) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  unlock() {
    this._ensureCtx();
  }

  toggleMute() {
    this.muted = !this.muted;
    localStorage.setItem(STORAGE_KEY, this.muted ? '1' : '0');
    if (!this.muted) this.click();
    return this.muted;
  }

  _tone(freq, { type = 'sine', start = 0, duration = 0.12, gain = 0.12, slideTo = null } = {}) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime + start;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo) {
      osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
    }
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(gain, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  click() {
    this._tone(540, { type: 'triangle', duration: 0.06, gain: 0.08, slideTo: 720 });
  }

  join() {
    this._tone(440, { type: 'sine', duration: 0.09, gain: 0.09 });
    this._tone(660, { type: 'sine', start: 0.07, duration: 0.12, gain: 0.1 });
  }

  rouletteTick(step = 0) {
    const base = 340 + (step % 5) * 55;
    this._tone(base, { type: 'triangle', duration: 0.045, gain: 0.065 });
  }

  photoPop() {
    this._tone(320, { type: 'sine', duration: 0.11, gain: 0.12, slideTo: 640 });
    this._tone(640, { type: 'triangle', start: 0.06, duration: 0.14, gain: 0.09 });
  }

  countdownTick(urgent = false) {
    this._tone(urgent ? 880 : 620, {
      type: urgent ? 'square' : 'triangle',
      duration: urgent ? 0.07 : 0.05,
      gain: urgent ? 0.06 : 0.045,
    });
  }

  voteLock() {
    this._tone(520, { type: 'sine', duration: 0.07, gain: 0.1, slideTo: 780 });
  }

  correct() {
    this._tone(523.25, { type: 'triangle', start: 0, duration: 0.14, gain: 0.13 });
    this._tone(659.25, { type: 'triangle', start: 0.09, duration: 0.14, gain: 0.13 });
    this._tone(783.99, { type: 'triangle', start: 0.18, duration: 0.24, gain: 0.14 });
    this._tone(1046.5, { type: 'sine', start: 0.26, duration: 0.34, gain: 0.12 });
  }

  wrong() {
    this._tone(280, { type: 'sawtooth', start: 0, duration: 0.16, gain: 0.08, slideTo: 210 });
    this._tone(210, { type: 'sawtooth', start: 0.14, duration: 0.24, gain: 0.08, slideTo: 155 });
  }

  revealNeutral() {
    this._tone(440, { type: 'triangle', start: 0, duration: 0.12, gain: 0.1 });
    this._tone(554.37, { type: 'triangle', start: 0.09, duration: 0.18, gain: 0.1 });
  }

  podiumFanfare() {
    const notes = [523.25, 659.25, 783.99, 1046.5, 783.99, 1046.5];
    const times = [0, 0.11, 0.22, 0.34, 0.5, 0.62];
    const durs = [0.12, 0.12, 0.12, 0.2, 0.12, 0.5];
    notes.forEach((n, i) => {
      this._tone(n, { type: 'triangle', start: times[i], duration: durs[i], gain: 0.13 });
    });
  }
}

export const sound = new SoundEngine();
