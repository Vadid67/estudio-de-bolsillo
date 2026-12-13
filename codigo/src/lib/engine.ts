/**
 * Motor de audio: ffmpeg compilado a WebAssembly, dentro de un worker. Todo ocurre en el
 * ordenador; los archivos no salen de él. Los archivos del núcleo (≈32 MB) se sirven desde
 * la propia app (public/ffmpeg) y se cargan una vez.
 */
import { FFmpeg } from '@ffmpeg/ffmpeg';
import workerSource from './ffworker.js?raw';

export type EngineState = 'idle' | 'loading' | 'ready' | 'error';

export class CancelledError extends Error {
  constructor() {
    super('Cancelado');
    this.name = 'CancelledError';
  }
}

let coreUrls: Promise<Core> | null = null;
const loadListeners = new Set<(fraction: number) => void>();

async function fetchWithProgress(url: string, type: string, onBytes: (n: number, total: number) => void): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`No se pudo cargar ${url} (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body) {
    const buf = await res.arrayBuffer();
    onBytes(buf.byteLength, total || buf.byteLength);
    return URL.createObjectURL(new Blob([buf], { type }));
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value as Uint8Array<ArrayBuffer>);
    received += value.length;
    onBytes(received, total);
  }
  return URL.createObjectURL(new Blob(chunks, { type }));
}

/** Núcleo de ffmpeg listo para pasárselo a un worker, según de dónde venga. */
type Core =
  | { kind: 'server'; coreURL: string; wasmURL: string }
  | { kind: 'embedded'; classWorkerURL: string; wasmBinary: ArrayBuffer };

/**
 * En el archivo único («Estudio de Bolsillo.html») el núcleo viaja dentro de la propia página:
 * dos <script type="text/plain"> con el texto en base64 y comprimido con gzip (el código UMD
 * de ffmpeg-core y el wasm). Ver scripts/unico.mjs.
 *
 * Desde file:// el worker no puede leer URLs blob, así que ahí el worker es el de
 * src/lib/ffworker.js (clásico, creado desde un blob) y recibe el código y el wasm dentro del
 * mensaje de carga.
 */
const EMBEDDED_ID = { js: 'nucleo-js', wasm: 'nucleo-wasm' } as const;

function embeddedNode(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

const pausa = () => new Promise((r) => setTimeout(r, 0));

async function loadEmbedded(): Promise<Core> {
  const progress = (f: number) => loadListeners.forEach((l) => l(f));
  const text = (id: string) => (embeddedNode(id)?.textContent ?? '').trim();
  progress(0.02);
  await pausa(); // dejar respirar al navegador para que se vea avanzar la barra
  const coreSource = new TextDecoder().decode(await gunzip(fromBase64(text(EMBEDDED_ID.js))));
  progress(0.1);
  await pausa();
  const wasmBinary = await gunzip(fromBase64(text(EMBEDDED_ID.wasm)));
  progress(1);
  // Ya decodificado: se libera el texto (decenas de MB) que sigue colgando de la página.
  for (const id of Object.values(EMBEDDED_ID)) {
    const node = embeddedNode(id);
    if (node) node.textContent = '';
  }
  // Worker clásico = código de ffmpeg-core (UMD) + ffworker.js, en un solo script (sin eval).
  const classWorkerURL = URL.createObjectURL(new Blob([coreSource, '\n;\n', workerSource], { type: 'text/javascript' }));
  useClassicWorker(classWorkerURL);
  return { kind: 'embedded', classWorkerURL, wasmBinary };
}

/**
 * La clase FFmpeg crea siempre un worker de tipo «module», pero desde file:// Edge/Chrome
 * rechazan los workers de módulo creados desde un blob. Para ese worker concreto se pide uno
 * clásico (ffworker.js es JavaScript plano, vale en los dos modos).
 */
function useClassicWorker(url: string) {
  const Native = window.Worker;
  window.Worker = class extends Native {
    constructor(scriptURL: string | URL, options?: WorkerOptions) {
      super(scriptURL, String(scriptURL) === url ? { ...options, type: 'classic' } : options);
    }
  };
}

async function loadFromServer(): Promise<Core> {
  const base = new URL('ffmpeg/', document.baseURI);
  let jsDone = 0;
  let wasmDone = 0;
  const JS_SIZE = 112_000;
  const WASM_SIZE = 32_232_419;
  const report = () => {
    const f = Math.min(1, (jsDone + wasmDone) / (JS_SIZE + WASM_SIZE));
    loadListeners.forEach((l) => l(f));
  };
  const [coreURL, wasmURL] = await Promise.all([
    fetchWithProgress(new URL('ffmpeg-core.js', base).href, 'text/javascript', (n) => {
      jsDone = n;
      report();
    }),
    fetchWithProgress(new URL('ffmpeg-core.wasm', base).href, 'application/wasm', (n) => {
      wasmDone = n;
      report();
    }),
  ]);
  return { kind: 'server', coreURL, wasmURL };
}

/** Prepara (una sola vez) el núcleo, compartido por todos los motores. */
function loadCore(): Promise<Core> {
  if (!coreUrls) {
    coreUrls = embeddedNode(EMBEDDED_ID.wasm) ? loadEmbedded() : loadFromServer();
    coreUrls.catch(() => {
      coreUrls = null;
    });
  }
  return coreUrls;
}

export interface RunResult {
  code: number;
  lines: string[];
}

export class Engine {
  private ff: FFmpeg | null = null;
  private loading: Promise<FFmpeg> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lines: string[] = [];
  private onLine: ((line: string) => void) | null = null;
  private listeners = new Set<(state: EngineState, progress: number) => void>();
  state: EngineState = 'idle';
  progress = 0;
  lastError = '';

  constructor(public readonly name: string) {}

  subscribe(fn: (state: EngineState, progress: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private setState(state: EngineState, progress = this.progress) {
    this.state = state;
    this.progress = progress;
    this.listeners.forEach((l) => l(state, progress));
  }

  /** Carga el motor si hace falta. Se puede llamar muchas veces. */
  load(): Promise<FFmpeg> {
    if (this.ff) return Promise.resolve(this.ff);
    if (this.loading) return this.loading;
    this.setState('loading', 0);
    const onProgress = (f: number) => this.setState('loading', f);
    loadListeners.add(onProgress);
    this.loading = (async () => {
      try {
        const core = await loadCore();
        const ff = new FFmpeg();
        ff.on('log', ({ message }) => {
          this.lines.push(message);
          if (this.lines.length > 4000) this.lines.splice(0, 2000);
          this.onLine?.(message);
        });
        // El archivo único pasa datos propios en la carga (ver ffworker.js): de ahí la conversión de tipo.
        const config = core.kind === 'embedded' ? core : { coreURL: core.coreURL, wasmURL: core.wasmURL };
        await ff.load(config as Parameters<FFmpeg['load']>[0]);
        this.ff = ff;
        this.setState('ready', 1);
        return ff;
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
        this.setState('error', 0);
        throw e;
      } finally {
        loadListeners.delete(onProgress);
        this.loading = null;
      }
    })();
    return this.loading;
  }

  /** Ejecuta las tareas de una en una (el registro de ffmpeg es único por motor). */
  private exclusive<T>(fn: (ff: FFmpeg) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => fn(await this.load()));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * ffprobe y ffmpeg no se pueden mezclar en la misma instancia de WebAssembly: tras un
   * ffprobe, las pasadas de ffmpeg siguientes terminan en «Aborted()» sin escribir nada
   * (los análisis de silencio y volumen quedarían vacíos sin dar error). Por eso cada motor
   * sirve para una sola cosa y mezclarlas es un fallo de programación que se avisa en voz alta.
   */
  private use: 'run' | 'probe' | null = null;
  private claim(what: 'run' | 'probe'): void {
    if (this.use && this.use !== what) {
      throw new Error(`El motor «${this.name}» ya se usó para ${this.use === 'run' ? 'convertir' : 'leer'}: usa otro para ${what === 'run' ? 'convertir' : 'leer'}.`);
    }
    this.use = what;
  }

  /** Ejecuta ffmpeg y devuelve el código y el registro. */
  run(args: string[], onLine?: (line: string) => void): Promise<RunResult> {
    this.claim('run');
    return this.exclusive(async (ff) => {
      this.lines = [];
      this.onLine = onLine ?? null;
      try {
        const code = await ff.exec(args);
        return { code, lines: this.lines.slice() };
      } catch (e) {
        return this.fail(e);
      } finally {
        this.onLine = null;
      }
    });
  }

  /** Ejecuta ffprobe y devuelve el texto que escribe en `outName`. */
  probe(args: string[], outName: string): Promise<{ code: number; text: string; lines: string[] }> {
    this.claim('probe');
    return this.exclusive(async (ff) => {
      this.lines = [];
      try {
        const code = await ff.ffprobe([...args, '-o', outName]);
        let text = '';
        try {
          text = (await ff.readFile(outName, 'utf8')) as string;
          await ff.deleteFile(outName);
        } catch {
          /* sin salida */
        }
        return { code, text, lines: this.lines.slice() };
      } catch (e) {
        return this.fail(e);
      }
    });
  }

  async write(name: string, data: Uint8Array): Promise<void> {
    const ff = await this.load();
    try {
      await ff.writeFile(name, data);
    } catch (e) {
      this.fail(e);
    }
  }

  /**
   * Monta archivos del usuario en una carpeta del motor sin copiarlos en su memoria
   * (WORKERFS): imprescindible con vídeos, que pueden pesar cientos de MB.
   */
  async mount(dir: string, files: { name: string; data: Blob }[]): Promise<void> {
    const ff = await this.load();
    await ff.createDir(dir);
    const ok = await ff.mount('WORKERFS' as Parameters<FFmpeg['mount']>[0], { blobs: files } as Parameters<FFmpeg['mount']>[1], dir);
    if (!ok) throw new Error('El motor no puede abrir archivos tan grandes en este navegador.');
  }

  async unmount(dir: string): Promise<void> {
    if (!this.ff) return;
    try {
      await this.ff.unmount(dir);
      await this.ff.deleteDir(dir);
    } catch {
      /* no estaba montado */
    }
  }

  async read(name: string): Promise<Uint8Array> {
    const ff = await this.load();
    try {
      return (await ff.readFile(name)) as Uint8Array;
    } catch (e) {
      return this.fail(e);
    }
  }

  async remove(...names: string[]): Promise<void> {
    if (!this.ff) return;
    for (const n of names) {
      try {
        await this.ff.deleteFile(n);
      } catch {
        /* ya no estaba */
      }
    }
  }

  /**
   * Convierte el error del worker en uno útil. Si ffmpeg se ha roto por dentro (error de
   * WebAssembly), ese motor ya no sirve: se descarta y la próxima tarea carga otro.
   */
  private fail(e: unknown): never {
    const text = e instanceof Error ? e.message : String(e);
    if (text.includes('terminate')) throw new CancelledError();
    if (/RuntimeError|memory access|unreachable|Aborted|out of memory|OOM|Array buffer allocation/i.test(text)) {
      if (this.ff) {
        try {
          this.ff.terminate();
        } catch {
          /* ya estaba parado */
        }
        this.ff = null;
      }
      this.setState('idle', 0);
      this.use = null;
      void this.load().catch(() => undefined);
      const memory = /out of memory|OOM|allocation/i.test(text);
      throw new Error(
        memory
          ? 'No hay memoria suficiente en el navegador para este archivo. Prueba con uno más pequeño o recórtalo.'
          : `El motor de audio falló con estos ajustes (${text.replace(/^RuntimeError:\s*/, '')}) y se ha reiniciado solo. Prueba otro formato u otros ajustes.`,
      );
    }
    throw e instanceof Error ? e : new Error(text);
  }

  /**
   * Deja el motor como recién cargado (otra instancia de WebAssembly, sin archivos). La libopus
   * de ffmpeg.wasm se rompe al codificar varias veces seguidas en la misma instancia, así que
   * cada conversión a Opus empieza con una nueva. Si el motor aún no se ha usado, no hace nada.
   */
  async fresh(): Promise<void> {
    await this.queue;
    if (this.ff && this.use === null) return;
    if (this.ff) {
      try {
        this.ff.terminate();
      } catch {
        /* ya estaba parado */
      }
      this.ff = null;
    }
    this.use = null;
    await this.load();
  }

  /** Para en seco lo que esté haciendo. La próxima tarea vuelve a cargar el motor. */
  terminate(): void {
    if (this.ff) {
      this.ff.terminate();
      this.ff = null;
    }
    this.queue = Promise.resolve();
    this.use = null;
    this.setState('idle', 0);
  }
}

/** Motor para convertir y otro para leer archivos mientras se convierte. */
export const converter = new Engine('conversión');
export const prober = new Engine('lectura');
