/**
 * La mezcla: la base, las tomas de voz y el acabado de la voz. El mismo montaje sirve para
 * escuchar en directo y para sacar la canción (OfflineAudioContext), así suena igual.
 */
import { impulse } from './dsp';

export type Effect = 'natural' | 'estudio' | 'sala' | 'eco';

export interface MixSettings {
  /** Volúmenes, 1 = 100 %. */
  voice: number;
  base: number;
  effect: Effect;
  /** Cuánto efecto, 0..1. */
  amount: number;
}

export const DEFAULT_MIX: MixSettings = { voice: 1, base: 0.8, effect: 'estudio', amount: 0.5 };

export const EFFECTS: { id: Effect; name: string; hint: string }[] = [
  { id: 'natural', name: 'Natural', hint: 'La voz tal cual, solo limpia' },
  { id: 'estudio', name: 'Estudio', hint: 'Un poco de aire, como en un disco' },
  { id: 'sala', name: 'Sala grande', hint: 'Como cantar en una iglesia' },
  { id: 'eco', name: 'Eco', hint: 'La voz se repite' },
];

export interface Take {
  id: string;
  name: string;
  samples: Float32Array<ArrayBuffer>;
  sampleRate: number;
  /** Muestra de la grabación que corresponde al momento en que arrancó la base. */
  zero: number;
  /** Segundo de la canción en el que arrancó la base al grabar. */
  startAt: number;
  /** Retraso estimado al grabar (segundos): lo que tarda en oírse más lo que tarda el micrófono. */
  latency: number;
  /** Ganancia automática para igualar el volumen. */
  gain: number;
  /** Suena en la mezcla. */
  on: boolean;
}

/**
 * Los compresores del navegador retrasan 6 ms lo que pasa por ellos. La voz pasa por dos (el suyo
 * y el limitador) y la base solo por el limitador, así que la base se programa 6 ms más tarde.
 * Resultado: todo lo programado en `when` se oye en `when + GRAPH_DELAY`.
 */
const COMPRESSOR_DELAY = 0.006;
export const GRAPH_DELAY = 2 * COMPRESSOR_DELAY;

/** Retraso que se le quita a una toma: el medido (si se ha cuadrado) o el estimado, más el ajuste fino. */
export function takeDelay(take: Pick<Take, 'latency'>, calibrated: number | null, nudgeMs: number): number {
  return (calibrated ?? take.latency) + nudgeMs / 1000;
}

export interface TakeWindow {
  /** Segundo de la canción en el que empieza a sonar. */
  from: number;
  /** Segundo de la grabación por el que empieza. */
  offset: number;
  duration: number;
}

/** Qué trozo de la grabación suena y en qué punto de la canción, una vez quitado el retraso. */
export function takeWindow(take: Pick<Take, 'samples' | 'sampleRate' | 'zero' | 'startAt'>, delay: number): TakeWindow {
  const length = take.samples.length / take.sampleRate;
  let offset = take.zero / take.sampleRate + delay;
  let from = take.startAt;
  if (offset < 0) {
    from -= offset;
    offset = 0;
  }
  return { from, offset, duration: Math.max(0, length - offset) };
}

/** Duración de la canción: la de la base, o hasta donde llegue la voz si es más larga. */
export function songLength(baseSeconds: number, takes: Take[], calibrated: number | null, nudgeMs: number): number {
  let end = baseSeconds;
  for (const take of takes) {
    if (!take.on) continue;
    const w = takeWindow(take, takeDelay(take, calibrated, nudgeMs));
    end = Math.max(end, w.from + w.duration);
  }
  return end;
}

export interface Mix {
  voiceIn: AudioNode;
  baseIn: AudioNode;
  apply(settings: MixSettings): void;
  /** Desconecta el montaje cuando ya no se va a usar. */
  dispose(): void;
}

export function createMix(ctx: BaseAudioContext, settings: MixSettings, output: AudioNode = ctx.destination): Mix {
  // Salida común con un limitador suave para que no distorsione.
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -2;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.12;
  limiter.connect(output);

  const baseGain = ctx.createGain();
  baseGain.connect(limiter);

  // Voz: fuera graves de golpes y roces, se iguala y se le da brillo.
  const voiceIn = ctx.createGain();
  const lowCut = ctx.createBiquadFilter();
  lowCut.type = 'highpass';
  lowCut.frequency.value = 90;
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -22;
  compressor.knee.value = 12;
  compressor.ratio.value = 3;
  compressor.attack.value = 0.008;
  compressor.release.value = 0.2;
  const presence = ctx.createBiquadFilter();
  presence.type = 'highshelf';
  presence.frequency.value = 4500;
  presence.gain.value = 2.5;
  const voiceGain = ctx.createGain();
  voiceIn.connect(lowCut).connect(compressor).connect(presence).connect(voiceGain).connect(limiter);

  // Reverberación (dos salas) y eco, cada uno con su envío.
  const reverb = (seconds: number, decay: number) => {
    const convolver = ctx.createConvolver();
    const [l, r] = impulse(ctx.sampleRate, seconds, decay);
    const buffer = ctx.createBuffer(2, l.length, ctx.sampleRate);
    buffer.copyToChannel(l, 0);
    buffer.copyToChannel(r, 1);
    convolver.buffer = buffer;
    const send = ctx.createGain();
    send.gain.value = 0;
    voiceGain.connect(send).connect(convolver).connect(limiter);
    return send;
  };
  const room = reverb(1.1, 3);
  const hall = reverb(3.2, 2.2);

  const echoSend = ctx.createGain();
  echoSend.gain.value = 0;
  const delay = ctx.createDelay(1);
  delay.delayTime.value = 0.3;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.35;
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass';
  tone.frequency.value = 3500;
  voiceGain.connect(echoSend).connect(delay).connect(tone).connect(limiter);
  tone.connect(feedback).connect(delay);

  const apply = (s: MixSettings) => {
    baseGain.gain.value = s.base;
    voiceGain.gain.value = s.voice;
    room.gain.value = s.effect === 'estudio' ? 0.45 * s.amount : s.effect === 'eco' ? 0.15 * s.amount : 0;
    hall.gain.value = s.effect === 'sala' ? 0.7 * s.amount : 0;
    echoSend.gain.value = s.effect === 'eco' ? 0.75 * s.amount : 0;
  };
  apply(settings);

  return { voiceIn, baseIn: baseGain, apply, dispose: () => limiter.disconnect() };
}

export interface Playback {
  stop(): void;
}

export interface PlayOptions {
  base: AudioBuffer | null;
  /** Ajuste automático de la música (ver musicLevel). */
  baseLevel: number;
  takes: Take[];
  calibrated: number | null;
  nudgeMs: number;
  /** Segundo de la canción desde el que suena. */
  position: number;
  /** Instante del reloj del audio en el que arranca. */
  when: number;
}

/** Programa la base y las tomas activas para que suenen juntas desde `position`. */
export function playFrom(ctx: BaseAudioContext, mix: Mix, opts: PlayOptions): Playback {
  const sources: AudioBufferSourceNode[] = [];
  const start = (buffer: AudioBuffer, into: AudioNode, when: number, offset: number, duration?: number) => {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(into);
    if (duration === undefined) src.start(when, offset);
    else src.start(when, offset, duration);
    sources.push(src);
    return src;
  };
  const { base, position, when } = opts;
  if (base && position < base.duration) {
    const level = ctx.createGain();
    level.gain.value = opts.baseLevel;
    level.connect(mix.baseIn);
    start(base, level, when + COMPRESSOR_DELAY, position);
  }

  for (const take of opts.takes) {
    if (!take.on || !take.samples.length) continue;
    const w = takeWindow(take, takeDelay(take, opts.calibrated, opts.nudgeMs));
    const end = w.from + w.duration;
    if (end <= position || w.duration <= 0) continue;
    const skip = Math.max(0, position - w.from);
    const buffer = ctx.createBuffer(1, take.samples.length, take.sampleRate);
    buffer.copyToChannel(take.samples, 0);
    const level = ctx.createGain();
    level.gain.value = take.gain;
    level.connect(mix.voiceIn);
      start(buffer, level, when + Math.max(0, w.from - position), w.offset + skip, w.duration - skip);
  }
  return {
    stop() {
      for (const src of sources) {
        try {
          src.stop();
        } catch {
          /* ya había acabado */
        }
        src.disconnect();
      }
    },
  };
}
