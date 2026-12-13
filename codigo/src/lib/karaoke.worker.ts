/**
 * El trabajo pesado del karaoke, en un hilo aparte para que la pantalla no se quede parada:
 * carga el modelo con onnxruntime-web y quita la voz trozo a trozo.
 */
import * as ort from '../vendor/ort/ort.wasm.bundle.min.mjs';
import { MODEL_SHAPE, removeVocals } from './separate';

export interface Job {
  wasm: ArrayBuffer;
  vocals: ArrayBuffer;
  accompaniment: ArrayBuffer;
  left: Float32Array<ArrayBuffer>;
  right: Float32Array<ArrayBuffer>;
}

export type Reply = { progress: number } | { left: Float32Array<ArrayBuffer>; right: Float32Array<ArrayBuffer> } | { error: string };

const send = (reply: Reply, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(reply, transfer);

self.onmessage = async ({ data }: MessageEvent<Job>) => {
  try {
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmBinary = data.wasm;
    const open = (model: ArrayBuffer) => ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ['wasm'] });
    const vocals = await open(data.vocals);
    const accompaniment = await open(data.accompaniment);
    const run = async (session: typeof vocals, input: Float32Array) => {
      const result = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [...MODEL_SHAPE]) });
      return result[session.outputNames[0]].data as Float32Array;
    };
    send({ progress: 0 });
    const [left, right] = await removeVocals(
      [data.left, data.right],
      async (input) => ({ vocals: await run(vocals, input), accompaniment: await run(accompaniment, input) }),
      (progress) => send({ progress }),
    );
    send({ left, right }, [left.buffer, right.buffer]);
  } catch (e) {
    send({ error: e instanceof Error ? e.message : String(e) });
  }
};
