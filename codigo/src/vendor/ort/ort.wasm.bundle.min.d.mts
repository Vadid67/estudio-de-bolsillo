// Lo que se usa de onnxruntime-web (el paquete entero no se instala).
export const env: { wasm: { numThreads: number; wasmBinary?: ArrayBuffer } };
export class Tensor {
  constructor(type: 'float32', data: Float32Array, dims: number[]);
  readonly data: unknown;
}
export class InferenceSession {
  static create(model: Uint8Array, options: { executionProviders: string[] }): Promise<InferenceSession>;
  readonly inputNames: string[];
  readonly outputNames: string[];
  run(feeds: Record<string, Tensor>): Promise<Record<string, Tensor>>;
}
