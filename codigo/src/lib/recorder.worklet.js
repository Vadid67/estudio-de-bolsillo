/*
 * Recoge lo que entra por el micrófono en el hilo de audio y lo manda a la página en trozos,
 * cada uno con su número de muestra (para saber exactamente cuándo se grabó).
 * Se carga como texto desde recorder.ts: nada de import/export.
 */
class Grabadora extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Float32Array(2048);
    this.filled = 0;
    this.start = 0;
    this.port.onmessage = () => {
      this.flush();
      this.port.postMessage({ done: true });
    };
  }
  flush() {
    if (!this.filled) return;
    const data = this.chunk.slice(0, this.filled);
    this.port.postMessage({ frame: this.start, data }, [data.buffer]);
    this.filled = 0;
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    const length = input ? input.length : 128;
    if (this.filled + length > this.chunk.length) this.flush();
    if (!this.filled) this.start = currentFrame;
    if (input) this.chunk.set(input, this.filled);
    else this.chunk.fill(0, this.filled, this.filled + length);
    this.filled += length;
    return true;
  }
}
registerProcessor('grabadora', Grabadora);
