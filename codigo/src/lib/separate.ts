/**
 * Quitar la voz a una canción con el modelo Spleeter (2 pistas, de Deezer): aquí está el
 * trabajo con las frecuencias, que no depende del navegador. El modelo recibe la «foto» de
 * frecuencias de 12 segundos y dice cuánto de cada una es voz y cuánto música.
 *
 * Los números (44100 Hz, ventana de 4096, saltos de 1024, 512 ventanas por trozo y solo las
 * 1024 frecuencias más graves) son los con los que se entrenó el modelo: no se pueden cambiar.
 */
export const RATE = 44100;
const N = 4096;
const HOP = 1024;
const FRAMES = 512;
const MODEL_BINS = 1024;
const BINS = N / 2 + 1;
/** Silencio añadido delante para que el principio de la canción también se reconstruya entero. */
const PAD = N - HOP;

export const MODEL_SHAPE = [2, 1, FRAMES, MODEL_BINS] as const;

/** Recibe las magnitudes [canal][ventana][frecuencia] y devuelve las de la voz y las de la música. */
export type Infer = (input: Float32Array<ArrayBuffer>) => Promise<{ vocals: Float32Array; accompaniment: Float32Array }>;

/** Transformada de Fourier de N puntos, con las tablas calculadas una sola vez. */
export function createFft(n: number) {
  const reverse = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    reverse[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  return (re: Float64Array, im: Float64Array, inverse: boolean) => {
    for (let i = 0; i < n; i++) {
      const j = reverse[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step];
          const wi = sign * sin[k * step];
          const a = start + k;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) {
        re[i] /= n;
        im[i] /= n;
      }
    }
  };
}

/** Devuelve la música sin la voz (dos canales, igual de larga que la original). */
export async function removeVocals(
  channels: Float32Array[],
  infer: Infer,
  onProgress: (fraction: number) => void = () => undefined,
): Promise<[Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>]> {
  const input = [channels[0], channels[1] ?? channels[0]];
  const length = input[0].length;
  const total = Math.ceil((length + PAD) / HOP);
  const fft = createFft(N);
  // Ventana de Hann periódica: la misma al analizar y al reconstruir.
  const window = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));

  const out: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [new Float32Array(length), new Float32Array(length)];
  const weight = new Float32Array(length);
  for (let frame = 0; frame < total; frame++) {
    const at = frame * HOP - PAD;
    for (let i = Math.max(0, -at); i < N && at + i < length; i++) weight[at + i] += window[i] * window[i];
  }

  // Espectro de un trozo (parte real e imaginaria de cada ventana y canal).
  const specRe = [new Float32Array(FRAMES * BINS), new Float32Array(FRAMES * BINS)];
  const specIm = [new Float32Array(FRAMES * BINS), new Float32Array(FRAMES * BINS)];
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const mask = new Float64Array(BINS);

  for (let first = 0; first < total; first += FRAMES) {
    const count = Math.min(FRAMES, total - first);
    const magnitudes = new Float32Array(2 * FRAMES * MODEL_BINS);
    for (let c = 0; c < 2; c++) {
      for (let f = 0; f < count; f++) {
        const at = (first + f) * HOP - PAD;
        for (let i = 0; i < N; i++) {
          const s = at + i;
          re[i] = s >= 0 && s < length ? input[c][s] * window[i] : 0;
          im[i] = 0;
        }
        fft(re, im, false);
        for (let k = 0; k < BINS; k++) {
          specRe[c][f * BINS + k] = re[k];
          specIm[c][f * BINS + k] = im[k];
        }
        const base = c * FRAMES * MODEL_BINS + f * MODEL_BINS;
        for (let k = 0; k < MODEL_BINS; k++) magnitudes[base + k] = Math.hypot(re[k], im[k]);
      }
    }

    const { vocals, accompaniment } = await infer(magnitudes);

    for (let c = 0; c < 2; c++) {
      for (let f = 0; f < count; f++) {
        const base = c * FRAMES * MODEL_BINS + f * MODEL_BINS;
        let sum = 0;
        for (let k = 0; k < MODEL_BINS; k++) {
          const v = vocals[base + k] ** 2;
          const a = accompaniment[base + k] ** 2;
          mask[k] = (a + 5e-11) / (v + a + 1e-10);
          sum += mask[k];
        }
        // El modelo no mira por encima de 11 kHz: ahí se aplica la media de lo que hay debajo.
        mask.fill(sum / MODEL_BINS, MODEL_BINS);
        for (let k = 0; k < BINS; k++) {
          re[k] = specRe[c][f * BINS + k] * mask[k];
          im[k] = specIm[c][f * BINS + k] * mask[k];
        }
        for (let k = 1; k < N / 2; k++) {
          re[N - k] = re[k];
          im[N - k] = -im[k];
        }
        fft(re, im, true);
        const at = (first + f) * HOP - PAD;
        for (let i = Math.max(0, -at); i < N && at + i < length; i++) out[c][at + i] += re[i] * window[i];
      }
    }
    onProgress(Math.min(1, (first + count) / total));
  }

  for (let c = 0; c < 2; c++) for (let i = 0; i < length; i++) out[c][i] /= weight[i] || 1;
  return out;
}
