/**
 * Genera «Estudio de Bolsillo.html»: la app entera (interfaz, código y el motor de ffmpeg) en
 * UN solo archivo que se abre con doble clic y funciona sin internet.
 *
 *   node scripts/unico.mjs            compila (vite build) y crea el archivo
 *   node scripts/unico.mjs --sin-compilar   usa la carpeta dist/ tal como está
 *
 * El núcleo de ffmpeg (≈32 MB de WebAssembly) va comprimido con gzip y en base64 dentro de
 * dos etiquetas <script type="text/plain">; src/lib/engine.ts lo descomprime al arrancar y se
 * lo pasa al worker (src/lib/ffworker.js) en el mensaje de carga.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST = join(ROOT, 'dist');
const SALIDA = join(ROOT, 'Estudio de Bolsillo.html');

function fallo(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

if (!process.argv.includes('--sin-compilar')) {
  console.log('Compilando la app…');
  const r = spawnSync(process.execPath, [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (r.status !== 0) fallo('Falló la compilación.');
}

const leer = (ruta) => readFileSync(ruta);
const assets = existsSync(join(DIST, 'assets')) ? readdirSync(join(DIST, 'assets')) : [];
const buscar = (patron) => {
  const f = assets.filter((n) => patron.test(n));
  if (f.length !== 1) fallo(`Se esperaba un único archivo ${patron} en dist/assets y hay ${f.length}.`);
  return join(DIST, 'assets', f[0]);
};

const html = readFileSync(join(DIST, 'index.html'), 'utf8');
const js = leer(buscar(/^index-.*\.js$/)).toString('utf8');
const css = leer(buscar(/^index-.*\.css$/)).toString('utf8');
// El worker del archivo único es src/lib/ffworker.js (ya va dentro del código) y es CLÁSICO,
// así que necesita el núcleo en versión UMD (el de dist/ffmpeg es el de módulos ES).
const umd = join(ROOT, 'node_modules', '@ffmpeg', 'core', 'dist', 'umd');
const coreJs = leer(join(umd, 'ffmpeg-core.js'));
const coreWasm = leer(join(umd, 'ffmpeg-core.wasm'));
const icono = leer(join(DIST, 'icono.svg'));

// Dentro de un <script> o <style> no puede aparecer su propia etiqueta de cierre.
if (/<\/script/i.test(js)) fallo('El código contiene «</script»: hay que escaparlo.');
if (/<!--/.test(js)) fallo('El código contiene «<!--»: hay que escaparlo.');
if (/<\/style/i.test(css)) fallo('La hoja de estilos contiene «</style».');

const b64 = (buf) => buf.toString('base64');
const gz = (buf) => gzipSync(buf, { level: 9 });

// Se parte de la cabecera del index.html compilado, quitando lo que apunta a archivos sueltos.
const cabecera = html
  .slice(html.indexOf('<head>') + 6, html.indexOf('</head>'))
  .split('\n')
  .filter((l) => l.trim() && !/<script|<link/.test(l))
  .join('\n');
const lang = /<html([^>]*)>/.exec(html)?.[1] ?? ' lang="es"';

const salida = `<!doctype html>
<html${lang}>
  <head>
${cabecera}
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,${b64(icono)}" />
    <style>${css}</style>
  </head>
  <body>
    <div id="root"></div>
    <noscript>Esta aplicación necesita JavaScript.</noscript>
    <script type="module">${js}</script>
    <!-- Motor de audio (ffmpeg en WebAssembly): lo lee src/lib/engine.ts -->
    <script id="nucleo-js" type="text/plain">${b64(gz(coreJs))}</script>
    <script id="nucleo-wasm" type="text/plain">${b64(gz(coreWasm))}</script>
  </body>
</html>
`;

writeFileSync(SALIDA, salida, 'utf8');
const mb = (n) => (n / 1024 / 1024).toFixed(1).replace('.', ',');
console.log(`✓ ${SALIDA}`);
console.log(`  ${mb(statSync(SALIDA).size)} MB (motor ${mb(coreWasm.length)} MB sin comprimir → ${mb(gz(coreWasm).length)} MB en gzip)`);
