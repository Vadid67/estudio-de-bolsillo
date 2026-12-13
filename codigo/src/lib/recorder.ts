/**
 * El micrófono: se pide sin los «arreglos» de las llamadas (quita-eco, quita-ruido, volumen
 * automático estropean la voz cantada) y se graba muestra a muestra con su hora exacta.
 */
import workletSource from './recorder.worklet.js?raw';

export async function openMic(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Este navegador no deja usar el micrófono aquí. Abre la página en Chrome, Edge o Safari.');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
  } catch (e) {
    const name = (e as DOMException).name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      throw new Error('No tengo permiso para usar el micrófono. Permítelo en el navegador (el candado junto a la dirección) y vuelve a pulsar.');
    }
    if (name === 'NotFoundError') throw new Error('No encuentro ningún micrófono. Conecta uno y vuelve a pulsar.');
    if (name === 'NotReadableError') throw new Error('El micrófono está ocupado por otra aplicación. Ciérrala y vuelve a pulsar.');
    throw new Error(`No se pudo abrir el micrófono (${name}).`);
  }
}

/** Retraso del micrófono según el navegador (no todos lo dicen). */
export function inputLatency(stream: MediaStream): number {
  const settings = stream.getAudioTracks()[0]?.getSettings() as (MediaTrackSettings & { latency?: number }) | undefined;
  return settings?.latency ?? 0.02;
}

export interface Recording {
  samples: Float32Array<ArrayBuffer>;
  /** Muestra del reloj del audio en la que empieza `samples`. */
  firstFrame: number;
}

export interface Capture {
  /** Nivel de entrada ahora mismo (0..1), para el vúmetro. */
  level(): number;
  stop(): Promise<Recording>;
}

const modules = new WeakMap<AudioContext, Promise<boolean>>();

/** Carga la grabadora en el hilo de audio. Desde file:// algún navegador no admite una de las dos formas. */
function loadWorklet(ctx: AudioContext): Promise<boolean> {
  let ready = modules.get(ctx);
  if (!ready) {
    ready = (async () => {
      if (!ctx.audioWorklet) return false;
      const blobUrl = URL.createObjectURL(new Blob([workletSource], { type: 'text/javascript' }));
      const dataUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(workletSource)}`;
      // Abierta como archivo, Edge y Chrome no admiten la primera forma y se quejan en la consola.
      for (const url of location.protocol === 'file:' ? [dataUrl, blobUrl] : [blobUrl, dataUrl]) {
        try {
          await ctx.audioWorklet.addModule(url);
          return true;
        } catch {
          /* se prueba la siguiente */
        }
      }
      return false;
    })();
    modules.set(ctx, ready);
  }
  return ready;
}

export async function startCapture(ctx: AudioContext, stream: MediaStream): Promise<Capture> {
  const useWorklet = await loadWorklet(ctx);
  const source = ctx.createMediaStreamSource(stream);
  const meter = ctx.createAnalyser();
  meter.fftSize = 1024;
  source.connect(meter);
  const scope = new Float32Array(meter.fftSize);

  // La grabadora tiene que colgar de la salida para que el navegador la haga trabajar; en silencio.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  mute.connect(ctx.destination);

  const chunks: { frame: number; data: Float32Array }[] = [];
  let node: AudioNode;
  let finish: () => Promise<void>;

  if (useWorklet) {
    const worklet = new AudioWorkletNode(ctx, 'grabadora', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    let done: () => void = () => undefined;
    worklet.port.onmessage = ({ data }) => {
      if (data.done) done();
      else chunks.push(data);
    };
    node = worklet;
    finish = () =>
      new Promise<void>((resolve) => {
        done = resolve;
        window.setTimeout(resolve, 1000);
        worklet.port.postMessage('fin');
      });
  } else {
    // Camino antiguo, por si el navegador no tiene la grabadora moderna.
    const size = 2048;
    const processor = ctx.createScriptProcessor(size, 1, 1);
    processor.onaudioprocess = (e) => {
      const time = e.playbackTime ?? ctx.currentTime;
      chunks.push({ frame: Math.round(time * ctx.sampleRate) - size, data: new Float32Array(e.inputBuffer.getChannelData(0)) });
    };
    node = processor;
    finish = async () => undefined;
  }
  source.connect(node);
  node.connect(mute);

  return {
    level() {
      meter.getFloatTimeDomainData(scope);
      let max = 0;
      for (let i = 0; i < scope.length; i++) max = Math.max(max, Math.abs(scope[i]));
      return Math.min(1, max);
    },
    async stop() {
      await finish();
      source.disconnect();
      node.disconnect();
      mute.disconnect();
      const firstFrame = chunks[0]?.frame ?? 0;
      const end = chunks.reduce((m, c) => Math.max(m, c.frame - firstFrame + c.data.length), 0);
      const samples = new Float32Array(end);
      for (const c of chunks) samples.set(c.data, Math.max(0, c.frame - firstFrame));
      return { samples, firstFrame };
    },
  };
}
