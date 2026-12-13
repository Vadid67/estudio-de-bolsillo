# Estudio de Bolsillo

Graba tu voz sobre una base y saca tu canción, en el móvil o en el ordenador.
**Ni tu voz ni tus canciones se envían a ningún sitio**: todo ocurre en tu aparato.

**Usarlo:** https://vadid67.github.io/estudio-de-bolsillo/

1. Elige la música sobre la que vas a cantar (o graba solo tu voz). Si lleva cantante, pulsa **Quitar la voz**.
2. Ponte auriculares, mejor con cable, y pulsa el botón rojo.
3. Ajusta el volumen de la voz y de la base, y elige efecto: Natural, Estudio, Sala grande o Eco.
4. Crea tu canción en MP3, M4A o WAV y descárgala o compártela.

**Karaoke:** quita la voz a una canción (no siempre del todo) y, si marcas la letra, cada frase se ilumina cuando toca.

También tiene la letra en grande mientras grabas, varias tomas, coros y un ajuste para cuadrar la voz con la base.
Lo que grabas se guarda en el propio aparato aunque cierres la página.

La primera vez descarga unos 13 MB. La primera vez que se quita una voz descarga además unos 54 MB (carpeta
[`karaoke/`](karaoke/)), que quedan guardados en el aparato.

## Código fuente

Está en la carpeta [`codigo/`](codigo/). El `index.html` de la raíz es la aplicación ya montada en un solo archivo, la
que sirve la web.

Con [Node.js](https://nodejs.org) instalado:

```sh
cd codigo
npm ci
npm test
npm run unico
```

El último paso crea `Estudio de Bolsillo.html`. Para publicar una versión nueva, se copia sobre el `index.html` de la raíz.

## Componentes de terceros

- FFmpeg compilado a WebAssembly (`@ffmpeg/core`): GPL-2.0-or-later.
  Código: [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm), [FFmpeg](https://ffmpeg.org) y
  [x264](https://www.videolan.org/developers/x264.html).
- `@ffmpeg/ffmpeg`: MIT.
- [React](https://react.dev): MIT.
- [Spleeter](https://github.com/deezer/spleeter) (Deezer), convertido por
  [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), y [onnxruntime](https://github.com/microsoft/onnxruntime)
  (Microsoft): MIT. Ver [`karaoke/LICENCIAS.txt`](karaoke/LICENCIAS.txt).
