/**
 * Karaoke: se descarga una sola vez el separador de voz (se guarda en el aparato) y luego se le
 * quita la voz a la canción sin que salga del dispositivo.
 */
import KaraokeWorker from './karaoke.worker?worker&inline';
import type { Job, Reply } from './karaoke.worker';
import { RATE } from './separate';

const PUBLISHED = 'https://vadid67.github.io/estudio-de-bolsillo/karaoke/';
const base = () => (window as unknown as { __KARAOKE_BASE?: string }).__KARAOKE_BASE ?? PUBLISHED;

const FILES = {
  wasm: { name: 'ort-wasm-simd-threaded.wasm', bytes: 14_848_852 },
  vocals: { name: 'vocals.fp16.onnx', bytes: 19_681_017 },
  accompaniment: { name: 'accompaniment.fp16.onnx', bytes: 19_681_024 },
} as const;
type Key = keyof typeof FILES;

export const DOWNLOAD_MB = Math.round(Object.values(FILES).reduce((s, f) => s + f.bytes, 0) / 1e6);

const DB = 'estudio-karaoke';
const STORE = 'piezas';

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function stored<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = d.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    d.close();
  }
}

export class Cancelled extends Error {}

/** Lee las tres piezas del aparato o, la primera vez, las descarga. */
async function fetchParts(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<Record<Key, ArrayBuffer>> {
  const total = Object.values(FILES).reduce((s, f) => s + f.bytes, 0);
  let done = 0;
  const out = {} as Record<Key, ArrayBuffer>;
  for (const key of Object.keys(FILES) as Key[]) {
    const file = FILES[key];
    const saved = await stored<Blob | undefined>('readonly', (s) => s.get(file.name) as IDBRequest<Blob | undefined>).catch(() => undefined);
    if (saved && saved.size === file.bytes) {
      out[key] = await saved.arrayBuffer();
      done += file.bytes;
      continue;
    }
    const res = await fetch(base() + file.name, { signal }).catch((e) => {
      if (signal.aborted) throw new Cancelled();
      throw new Error(`No se pudo descargar el separador de voz. Comprueba que tienes internet (${(e as Error).message}).`);
    });
    if (!res.ok || !res.body) throw new Error(`No se pudo descargar el separador de voz (${res.status}).`);
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let got = 0;
    for (;;) {
      const step = await reader.read().catch(() => {
        if (signal.aborted) throw new Cancelled();
        throw new Error('La descarga se ha cortado: vuelve a intentarlo.');
      });
      if (step.done) break;
      chunks.push(step.value as Uint8Array<ArrayBuffer>);
      got += step.value.length;
      onProgress(Math.min(1, (done + got) / total));
    }
    const blob = new Blob(chunks);
    if (blob.size !== file.bytes) throw new Error('La descarga ha llegado incompleta: vuelve a intentarlo.');
    // Si no cabe en el aparato se usa igual; solo habrá que descargarlo otra vez.
    await stored('readwrite', (s) => s.put(blob, file.name)).catch(() => undefined);
    out[key] = await blob.arrayBuffer();
    done += file.bytes;
  }
  onProgress(1);
  return out;
}

/** El modelo trabaja a 44100 Hz y en estéreo. */
async function prepare(audio: AudioBuffer): Promise<[Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>]> {
  let buffer = audio;
  if (audio.sampleRate !== RATE) {
    const ctx = new OfflineAudioContext(2, Math.ceil(audio.duration * RATE), RATE);
    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(ctx.destination);
    src.start();
    buffer = await ctx.startRendering();
  }
  return [new Float32Array(buffer.getChannelData(0)), new Float32Array(buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1)))];
}

export interface Progress {
  step: 'download' | 'separate';
  fraction: number;
}

export interface Task {
  result: Promise<AudioBuffer>;
  cancel(): void;
}

export function karaoke(audio: AudioBuffer, onProgress: (p: Progress) => void): Task {
  const abort = new AbortController();
  let worker: Worker | null = null;
  let fail: (e: Error) => void = () => undefined;
  const result = (async () => {
    onProgress({ step: 'download', fraction: 0 });
    const parts = await fetchParts((fraction) => onProgress({ step: 'download', fraction }), abort.signal);
    onProgress({ step: 'separate', fraction: 0 });
    const [left, right] = await prepare(audio);
    if (abort.signal.aborted) throw new Cancelled();
    const channels = await new Promise<[Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>]>((resolve, reject) => {
      fail = reject;
      worker = new KaraokeWorker();
      worker.onmessage = ({ data }: MessageEvent<Reply>) => {
        if ('progress' in data) onProgress({ step: 'separate', fraction: data.progress });
        else if ('error' in data) reject(new Error(`No se pudo quitar la voz (${data.error}). Si la canción es muy larga, prueba con una más corta.`));
        else resolve([data.left, data.right]);
      };
      worker.onerror = () => reject(new Error('El separador de voz se ha parado: puede que falte memoria. Cierra otras aplicaciones y vuelve a probar.'));
      const job: Job = { ...parts, left, right };
      worker.postMessage(job, [parts.wasm, parts.vocals, parts.accompaniment, left.buffer, right.buffer]);
    }).finally(() => worker?.terminate());
    const out = new AudioBuffer({ numberOfChannels: 2, length: channels[0].length, sampleRate: RATE });
    out.copyToChannel(channels[0], 0);
    out.copyToChannel(channels[1], 1);
    return out;
  })();
  return {
    result,
    cancel() {
      abort.abort();
      worker?.terminate();
      fail(new Cancelled());
    },
  };
}
