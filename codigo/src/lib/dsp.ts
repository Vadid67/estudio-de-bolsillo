/**
 * Cálculos con audio que no dependen del navegador: WAV, niveles, reverberación, dibujo de la
 * onda y medida del retraso entre lo que suena y lo que graba el micrófono.
 */

/** WAV de 16 bits a partir de uno o varios canales en coma flotante. */
export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array<ArrayBuffer> {
  const nch = channels.length;
  const frames = channels[0]?.length ?? 0;
  const bytes = frames * nch * 2;
  const out = new Uint8Array(44 + bytes);
  const v = new DataView(out.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, 'RIFF');
  v.setUint32(4, 36 + bytes, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, nch, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nch * 2, true);
  v.setUint16(32, nch * 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, bytes, true);
  let at = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(at, Math.round(s < 0 ? s * 32768 : s * 32767), true);
      at += 2;
    }
  }
  return out;
}

export function peakOf(channels: Float32Array[]): number {
  let peak = 0;
  for (const data of channels) {
    for (let i = 0; i < data.length; i++) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

/** Volumen (RMS) de las partes en las que hay sonido: los silencios y el ruido de fondo no cuentan. */
export function loudRms(samples: Float32Array, sampleRate: number): number {
  const size = Math.max(1, Math.round(sampleRate * 0.05));
  const windows: number[] = [];
  for (let start = 0; start + size <= samples.length; start += size) {
    let sum = 0;
    for (let i = start; i < start + size; i++) sum += samples[i] * samples[i];
    windows.push(Math.sqrt(sum / size));
  }
  if (!windows.length) return 0;
  windows.sort((a, b) => b - a);
  // «Sonando» es todo lo que se acerca a lo más fuerte (sin contar algún golpe suelto). Así da igual
  // que en la toma se cante todo el rato o solo un estribillo.
  const reference = windows[Math.floor(windows.length * 0.02)];
  const active = windows.filter((r) => r >= reference * 0.2);
  return Math.sqrt(active.reduce((s, r) => s + r * r, 0) / active.length);
}

/** Volumen al que se dejan la voz y la música antes de tocar los mandos: la voz, por delante. */
export const VOICE_TARGET = 0.1;
export const MUSIC_TARGET = 0.15;

/**
 * Ganancia para que la voz quede a un volumen normal. Los micrófonos de los móviles, sin el
 * volumen automático de las llamadas, pueden grabar muy flojo: se puede subir hasta 30 veces.
 * Los golpes sueltos los sujeta luego el limitador.
 */
export function autoGain(samples: Float32Array, sampleRate: number): number {
  const rms = loudRms(samples, sampleRate);
  if (rms < 0.0005) return 1;
  const gain = Math.min(30, Math.max(0.2, VOICE_TARGET / rms));
  const peak = peakOf([samples]);
  return peak > 0 ? Math.min(gain, Math.max(1, 3 / peak)) : gain;
}

/**
 * Cuánto bajar (o subir) la música: las canciones ya publicadas y las grabaciones de pantalla
 * vienen mucho más fuertes que cualquier voz recién grabada.
 */
export function musicLevel(samples: Float32Array, sampleRate: number): number {
  const rms = loudRms(samples, sampleRate);
  return rms < 0.001 ? 1 : Math.min(1.5, Math.max(0.1, MUSIC_TARGET / rms));
}

/** Respuesta de una sala inventada: ruido que se apaga. Siempre igual, para que lo oído sea lo exportado. */
export function impulse(sampleRate: number, seconds: number, decay: number): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const length = Math.max(1, Math.round(sampleRate * seconds));
  const make = (seed: number) => {
    let x = seed;
    const data = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      // Generador sencillo y repetible (xorshift).
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      const noise = ((x >>> 0) / 0xffffffff) * 2 - 1;
      data[i] = noise * Math.pow(1 - i / length, decay);
    }
    return data;
  };
  return [make(0x1234567), make(0x7654321)];
}

/** Picos de la onda para dibujarla en `count` barras (0..1). */
export function peaks(samples: Float32Array, count: number): number[] {
  const out = new Array<number>(count).fill(0);
  if (!samples.length) return out;
  const size = samples.length / count;
  for (let b = 0; b < count; b++) {
    const from = Math.floor(b * size);
    const to = Math.min(samples.length, Math.max(from + 1, Math.floor((b + 1) * size)));
    let max = 0;
    for (let i = from; i < to; i++) {
      const a = Math.abs(samples[i]);
      if (a > max) max = a;
    }
    out[b] = Math.min(1, max);
  }
  return out;
}

/** El «clic» que se reproduce para medir el retraso: 12 ms de tono agudo que se apaga. */
export function clickSignal(sampleRate: number): Float32Array<ArrayBuffer> {
  const length = Math.round(sampleRate * 0.012);
  const data = new Float32Array(length);
  for (let i = 0; i < length; i++) data[i] = Math.sin((2 * Math.PI * 2000 * i) / sampleRate) * Math.pow(1 - i / length, 2);
  return data;
}

/**
 * Cuánto tarda en volver por el micrófono lo que suena: se busca cada clic en la grabación
 * (correlación) a partir del momento en que sonó. Devuelve null si no se han oído con claridad.
 *
 * @param rec grabación cuyo índice 0 coincide con el instante 0 de `clickTimes`
 */
export function findDelay(rec: Float32Array, sampleRate: number, clickTimes: number[], maxDelay = 0.7): number | null {
  const click = clickSignal(sampleRate);
  const found: number[] = [];
  const span = Math.round(maxDelay * sampleRate);
  for (const time of clickTimes) {
    const start = Math.round(time * sampleRate);
    if (start + span + click.length > rec.length) continue;
    let best = 0;
    let bestAt = -1;
    let total = 0;
    for (let d = 0; d < span; d++) {
      let dot = 0;
      for (let i = 0; i < click.length; i++) dot += rec[start + d + i] * click[i];
      const a = Math.abs(dot);
      total += a;
      if (a > best) {
        best = a;
        bestAt = d;
      }
    }
    // Un clic de verdad destaca muchísimo sobre el resto de la ventana.
    if (bestAt >= 0 && best > 0.05 && best > (total / span) * 12) found.push(bestAt / sampleRate);
  }
  if (found.length < Math.ceil(clickTimes.length / 2)) return null;
  found.sort((a, b) => a - b);
  const median = found[Math.floor(found.length / 2)];
  const close = found.filter((d) => Math.abs(d - median) < 0.012);
  if (close.length < Math.ceil(clickTimes.length / 2)) return null;
  return close.reduce((s, d) => s + d, 0) / close.length;
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
