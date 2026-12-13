import { describe, expect, it } from 'vitest';
import { autoGain, clickSignal, encodeWav, findDelay, formatTime, impulse, loudRms, musicLevel, MUSIC_TARGET, peakOf, peaks, VOICE_TARGET } from './dsp';
import { currentLine, lyricLines } from './lyrics';
import { songLength, takeDelay, takeWindow, type Take } from './mix';
import { createFft, removeVocals } from './separate';

const SR = 48000;

/** Grabación inventada: los clics vuelven `delay` segundos más tarde, con ruido de fondo. */
function echoedClicks(delay: number, times: number[], level = 0.4, noise = 0.002) {
  const click = clickSignal(SR);
  const rec = new Float32Array(SR * 6);
  let x = 7;
  for (let i = 0; i < rec.length; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    rec[i] = (x / 2147483648 - 0.5) * 2 * noise;
  }
  for (const t of times) {
    const at = Math.round((t + delay) * SR);
    for (let i = 0; i < click.length; i++) rec[at + i] += click[i] * level;
  }
  return rec;
}

describe('medir el retraso', () => {
  const times = [0.4, 1.3, 2.1, 3, 3.8, 4.7];

  it('encuentra el retraso con el que vuelven los clics', () => {
    for (const delay of [0.012, 0.085, 0.31]) {
      expect(findDelay(echoedClicks(delay, times), SR, times)).toBeCloseTo(delay, 3);
    }
  });

  it('no se inventa nada si el micrófono no los oye', () => {
    expect(findDelay(echoedClicks(0.1, times, 0, 0.002), SR, times)).toBeNull();
    expect(findDelay(echoedClicks(0.1, times, 0, 0.3), SR, times)).toBeNull();
    expect(findDelay(new Float32Array(SR * 6), SR, times)).toBeNull();
  });
});

const take = (seconds: number, extra: Partial<Take> = {}): Take => ({
  id: 'a',
  name: 'Toma 1',
  samples: new Float32Array(Math.round(seconds * SR)),
  sampleRate: SR,
  zero: SR / 2,
  startAt: 0,
  latency: 0.1,
  gain: 1,
  on: true,
  ...extra,
});

describe('cuadrar las tomas', () => {
  it('quita el retraso medido, o el estimado, más el ajuste fino', () => {
    expect(takeDelay(take(1), null, 0)).toBeCloseTo(0.1);
    expect(takeDelay(take(1), 0.25, -50)).toBeCloseTo(0.2);
  });

  it('salta lo grabado antes de la canción y el retraso', () => {
    const w = takeWindow(take(10.5), 0.1);
    expect(w.from).toBe(0);
    expect(w.offset).toBeCloseTo(0.6);
    expect(w.duration).toBeCloseTo(9.9);
  });

  it('respeta el punto de la canción donde se empezó', () => {
    expect(takeWindow(take(5, { startAt: 42 }), 0.1).from).toBe(42);
  });

  it('si el ajuste pide más de lo grabado antes, retrasa la entrada', () => {
    const w = takeWindow(take(5), -0.8);
    expect(w.offset).toBe(0);
    expect(w.from).toBeCloseTo(0.3);
  });

  it('la canción dura lo que la base, o más si la voz sigue', () => {
    expect(songLength(100, [take(10.5)], null, 0)).toBe(100);
    expect(songLength(5, [take(10.5, { startAt: 2 })], null, 0)).toBeCloseTo(11.9);
    expect(songLength(5, [take(10.5, { on: false })], null, 0)).toBe(5);
    expect(songLength(0, [take(10.5)], null, 0)).toBeCloseTo(9.9);
  });
});

describe('niveles y archivos', () => {
  const tone = (level: number) => Float32Array.from({ length: SR }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / SR) * level);

  it('sube una voz floja sin pasarse y baja una fuerte', () => {
    expect(autoGain(tone(0.05), SR)).toBeCloseTo(VOICE_TARGET / (0.05 / Math.SQRT2), 1);
    expect(autoGain(tone(0.008), SR)).toBeGreaterThan(15);
    expect(autoGain(tone(0.6), SR)).toBeCloseTo(VOICE_TARGET / (0.6 / Math.SQRT2), 2);
    expect(autoGain(tone(0.99), SR)).toBe(0.2);
    expect(autoGain(tone(0.002), SR)).toBe(30);
    expect(autoGain(new Float32Array(SR), SR)).toBe(1);
  });

  it('baja la música que viene muy alta y deja la que ya está bien', () => {
    expect(musicLevel(tone(0.9), SR)).toBeCloseTo(MUSIC_TARGET / (0.9 / Math.SQRT2), 2);
    expect(musicLevel(tone(MUSIC_TARGET * Math.SQRT2), SR)).toBeCloseTo(1, 1);
    expect(musicLevel(tone(0.01), SR)).toBe(1.5);
    expect(musicLevel(new Float32Array(SR), SR)).toBe(1);
  });

  it('cantar solo un trozo de la toma no cambia cuánto se sube la voz', () => {
    const soloEstribillo = new Float32Array(SR * 20).map((_, i) => ((i % 7) - 3) * 0.0002);
    soloEstribillo.set(tone(0.05), SR * 5);
    expect(autoGain(soloEstribillo, SR)).toBeCloseTo(autoGain(tone(0.05), SR), 0);
  });

  it('no cuenta los silencios al medir el volumen', () => {
    const half = new Float32Array(SR * 2);
    half.set(tone(0.5), 0);
    expect(loudRms(half, SR)).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  it('escribe un WAV de 16 bits correcto', () => {
    const wav = encodeWav([Float32Array.of(0, 1, -1), Float32Array.of(0.5, -2, 2)], 44100);
    const v = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(v.getUint32(24, true)).toBe(44100);
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(40, true)).toBe(12);
    expect([v.getInt16(44, true), v.getInt16(46, true), v.getInt16(48, true), v.getInt16(50, true)]).toEqual([0, 16384, 32767, -32768]);
  });

  it('dibuja la onda y da la misma reverberación cada vez', () => {
    expect(peaks(Float32Array.of(0, 0.5, -1, 0.25), 2)).toEqual([0.5, 1]);
    expect(peakOf([Float32Array.of(0.1, -0.7)])).toBeCloseTo(0.7);
    const [a] = impulse(SR, 0.1, 2);
    const [b] = impulse(SR, 0.1, 2);
    expect(Array.from(a.slice(0, 20))).toEqual(Array.from(b.slice(0, 20)));
    expect(Math.abs(a[a.length - 1])).toBeLessThan(0.001);
    expect(formatTime(125.9)).toBe('2:05');
  });
});

describe('karaoke', () => {
  it('la transformada va y vuelve sin perder nada y encuentra el tono', () => {
    const n = 4096;
    const fft = createFft(n);
    const re = Float64Array.from({ length: n }, (_, i) => Math.cos((2 * Math.PI * 64 * i) / n));
    const im = new Float64Array(n);
    const original = re.slice();
    fft(re, im, false);
    expect(Math.hypot(re[64], im[64])).toBeCloseTo(n / 2, 3);
    expect(Math.hypot(re[65], im[65])).toBeCloseTo(0, 3);
    fft(re, im, true);
    for (const i of [0, 1, 1000, 4095]) expect(re[i]).toBeCloseTo(original[i], 6);
  });

  // Un tono de 1 kHz, más largo que un trozo del modelo (12 s), para pasar por dos.
  const song = Float32Array.from({ length: 44100 * 13 }, (_, i) => Math.sin((2 * Math.PI * 1000 * i) / 44100) * 0.5);
  const fake = (share: number) => async (input: Float32Array) => ({
    vocals: input.map((v) => v * share),
    accompaniment: input.map((v) => v * (1 - share)),
  });

  it('si el modelo dice que todo es música, devuelve la canción igual, del principio al final', async () => {
    const steps: number[] = [];
    const [left, right] = await removeVocals([song], fake(0), (f) => steps.push(f));
    expect(left.length).toBe(song.length);
    let worst = 0;
    for (let i = 0; i < song.length; i++) worst = Math.max(worst, Math.abs(left[i] - song[i]), Math.abs(right[i] - song[i]));
    expect(worst).toBeLessThan(0.001);
    expect(steps.at(-1)).toBe(1);
    expect(steps.length).toBe(2);
  });

  it('quita lo que el modelo señala como voz', async () => {
    const [left] = await removeVocals([song], fake(1));
    expect(Math.max(...left.slice(5000, 100000))).toBeLessThan(0.001);
    const [half] = await removeVocals([song], fake(0.5));
    expect(half[44100 + 11]).toBeCloseTo(song[44100 + 11] * 0.5, 3);
  });

  it('parte la letra en frases y sabe cuál toca', () => {
    expect(lyricLines(' uno \n\n dos \n')).toEqual(['uno', 'dos']);
    expect(currentLine([2, 6], 1)).toBe(-1);
    expect(currentLine([2, 6], 1.8)).toBe(0);
    expect(currentLine([2, 6], 7)).toBe(1);
    expect(currentLine([], 7)).toBe(-1);
  });
});
