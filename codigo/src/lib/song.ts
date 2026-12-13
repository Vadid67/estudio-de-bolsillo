/** Abrir la base (audio o vídeo) y sacar la canción terminada. */
import { converter } from './engine';
import { encodeWav, peakOf } from './dsp';
import { createMix, GRAPH_DELAY, playFrom, songLength, type MixSettings, type Take } from './mix';

const extensionOf = (name: string) => /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase() ?? 'dat';

/** Convierte el archivo en muestras. Lo que el navegador no sabe abrir se le pasa antes a ffmpeg. */
export async function decodeBase(ctx: BaseAudioContext, file: Blob, name: string): Promise<AudioBuffer> {
  const bytes = await file.arrayBuffer();
  try {
    return await ctx.decodeAudioData(bytes.slice(0));
  } catch {
    await converter.fresh();
    const input = `entrada.${extensionOf(name)}`;
    try {
      await converter.write(input, new Uint8Array(bytes));
      const { code } = await converter.run(['-hide_banner', '-i', input, '-vn', '-map', '0:a:0', '-ac', '2', '-ar', String(ctx.sampleRate), '-y', 'base.wav']);
      if (code !== 0) throw new Error('Ese archivo no tiene sonido que pueda abrir.');
      const wav = await converter.read('base.wav');
      return await ctx.decodeAudioData(new Uint8Array(wav).buffer);
    } finally {
      await converter.remove(input, 'base.wav');
    }
  }
}

export type Format = 'mp3' | 'm4a' | 'wav';

export const FORMATS: { id: Format; name: string; hint: string; mime: string }[] = [
  { id: 'mp3', name: 'MP3', hint: 'Se oye en todas partes', mime: 'audio/mpeg' },
  { id: 'm4a', name: 'M4A', hint: 'Para iPhone', mime: 'audio/mp4' },
  { id: 'wav', name: 'WAV', hint: 'Sin comprimir, pesa mucho', mime: 'audio/wav' },
];

export interface SongOptions {
  base: AudioBuffer | null;
  baseLevel: number;
  takes: Take[];
  mix: MixSettings;
  calibrated: number | null;
  nudgeMs: number;
  format: Format;
  title: string;
  artist: string;
  sampleRate: number;
}

/** Mezcla todo (igual que se oye) y devuelve el archivo final. */
export async function renderSong(opts: SongOptions, onStep: (text: string) => void): Promise<Blob> {
  const rate = opts.sampleRate;
  const seconds = songLength(opts.base?.duration ?? 0, opts.takes, opts.calibrated, opts.nudgeMs);
  if (seconds < 0.2) throw new Error('Todavía no hay nada que mezclar: elige una base o graba tu voz.');
  // Cola para que la reverberación o el eco no se corten en seco.
  const tail = opts.mix.effect === 'natural' ? 0.2 : 2.5;
  const skip = Math.round(GRAPH_DELAY * rate);
  const length = Math.ceil((seconds + tail) * rate);

  onStep('Mezclando…');
  const ctx = new OfflineAudioContext(2, length + skip, rate);
  const mix = createMix(ctx, opts.mix);
  playFrom(ctx, mix, { base: opts.base, baseLevel: opts.baseLevel, takes: opts.takes, calibrated: opts.calibrated, nudgeMs: opts.nudgeMs, position: 0, when: 0 });
  const rendered = await ctx.startRendering();

  const channels = [0, 1].map((c) => rendered.getChannelData(c).slice(skip));
  const peak = peakOf(channels);
  if (peak > 0.98) {
    const k = 0.98 / peak;
    for (const data of channels) for (let i = 0; i < data.length; i++) data[i] *= k;
  }
  const wav = encodeWav(channels, rate);
  if (opts.format === 'wav') return new Blob([wav], { type: 'audio/wav' });

  onStep(`Creando el ${opts.format.toUpperCase()}…`);
  await converter.fresh();
  const output = `cancion.${opts.format}`;
  const tags: string[] = [];
  if (opts.title.trim()) tags.push('-metadata', `title=${opts.title.trim()}`);
  if (opts.artist.trim()) tags.push('-metadata', `artist=${opts.artist.trim()}`);
  const codec = opts.format === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', '320k'] : ['-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart'];
  try {
    await converter.write('mezcla.wav', wav);
    const { code } = await converter.run(['-hide_banner', '-i', 'mezcla.wav', ...codec, ...tags, '-y', output]);
    if (code !== 0) throw new Error('No se pudo crear el archivo.');
    const data = await converter.read(output);
    const mime = FORMATS.find((f) => f.id === opts.format)!.mime;
    return new Blob([new Uint8Array(data)], { type: mime });
  } finally {
    await converter.remove('mezcla.wav', output);
  }
}

export function safeName(title: string): string {
  return (
    title
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'Mi canción'
  );
}
