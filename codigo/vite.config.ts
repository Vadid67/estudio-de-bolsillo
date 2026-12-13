import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Copia el núcleo de ffmpeg (WebAssembly, ≈32 MB) a public/ffmpeg para que la app lo
 * sirva ella misma y funcione sin internet. Se hace al arrancar y al compilar.
 */
function ffmpegCore(): Plugin {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const copy = () => {
    const from = `${here}node_modules/@ffmpeg/core/dist/esm`;
    const to = `${here}public/ffmpeg`;
    mkdirSync(to, { recursive: true });
    for (const f of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
      const src = `${from}/${f}`;
      const dst = `${to}/${f}`;
      if (!existsSync(dst) || statSync(dst).size !== statSync(src).size) copyFileSync(src, dst);
    }
  };
  return { name: 'conversor-ffmpeg-core', buildStart: copy, configureServer: copy };
}

// base './' para que funcione servida desde cualquier carpeta.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [react(), ffmpegCore()],
  // ffmpeg.wasm crea su worker con new URL(..., import.meta.url): no hay que preempaquetarlo.
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'] },
  worker: { format: 'iife' },
  server: { port: 5181, strictPort: true },
  preview: { port: 4181, strictPort: true },
  build: { chunkSizeWarningLimit: 800 },
});
