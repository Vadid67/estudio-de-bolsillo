/*
 * Worker del archivo único («Estudio de Bolsillo.html»). Es el worker de @ffmpeg/ffmpeg 0.12
 * (mismo protocolo de mensajes) con un cambio: el núcleo no se carga desde una URL. El código
 * UMD de ffmpeg-core se pega delante de este script al crear el blob del worker y el wasm
 * llega como bytes dentro del mensaje LOAD.
 *
 * Motivo: abierta desde file://, la página tiene origen «null» y Edge/Chrome no dejan que un
 * worker lea las URLs blob que ella crea (ni con fetch, ni importScripts, ni import()); en
 * cambio sí deja crear el worker desde un blob clásico y recibir datos por postMessage.
 *
 * Se importa como texto (?raw) desde src/lib/engine.ts y se arranca como worker CLÁSICO.
 * Debe seguir siendo JavaScript plano: nada de import/export.
 */
let ffmpeg;

const T = {
  LOAD: 'LOAD',
  EXEC: 'EXEC',
  FFPROBE: 'FFPROBE',
  WRITE_FILE: 'WRITE_FILE',
  READ_FILE: 'READ_FILE',
  DELETE_FILE: 'DELETE_FILE',
  RENAME: 'RENAME',
  CREATE_DIR: 'CREATE_DIR',
  LIST_DIR: 'LIST_DIR',
  DELETE_DIR: 'DELETE_DIR',
  ERROR: 'ERROR',
  PROGRESS: 'PROGRESS',
  LOG: 'LOG',
  MOUNT: 'MOUNT',
  UNMOUNT: 'UNMOUNT',
};

const ERROR_UNKNOWN_MESSAGE_TYPE = new Error('unknown message type');
const ERROR_NOT_LOADED = new Error('ffmpeg is not loaded, call `await ffmpeg.load()` first');
const ERROR_IMPORT_FAILURE = new Error('failed to import ffmpeg-core.js');

const load = async ({ wasmBinary }) => {
  const first = !ffmpeg;
  // El código de ffmpeg-core (UMD) va pegado delante de este script, así que
  // «createFFmpegCore» ya existe; no hace falta eval (que algunos entornos prohíben).
  if (!self.createFFmpegCore) throw ERROR_IMPORT_FAILURE;
  ffmpeg = await self.createFFmpegCore({ wasmBinary: new Uint8Array(wasmBinary) });
  ffmpeg.setLogger((data) => self.postMessage({ type: T.LOG, data }));
  ffmpeg.setProgress((data) => self.postMessage({ type: T.PROGRESS, data }));
  return first;
};

const exec = ({ args, timeout = -1 }) => {
  ffmpeg.setTimeout(timeout);
  ffmpeg.exec(...args);
  const ret = ffmpeg.ret;
  ffmpeg.reset();
  return ret;
};

const ffprobe = ({ args, timeout = -1 }) => {
  ffmpeg.setTimeout(timeout);
  ffmpeg.ffprobe(...args);
  const ret = ffmpeg.ret;
  ffmpeg.reset();
  return ret;
};

const writeFile = ({ path, data }) => {
  ffmpeg.FS.writeFile(path, data);
  return true;
};

const readFile = ({ path, encoding }) => ffmpeg.FS.readFile(path, { encoding });

const deleteFile = ({ path }) => {
  ffmpeg.FS.unlink(path);
  return true;
};

const rename = ({ oldPath, newPath }) => {
  ffmpeg.FS.rename(oldPath, newPath);
  return true;
};

const createDir = ({ path }) => {
  ffmpeg.FS.mkdir(path);
  return true;
};

const listDir = ({ path }) => {
  const names = ffmpeg.FS.readdir(path);
  const nodes = [];
  for (const name of names) {
    const stat = ffmpeg.FS.stat(`${path}/${name}`);
    nodes.push({ name, isDir: ffmpeg.FS.isDir(stat.mode) });
  }
  return nodes;
};

const deleteDir = ({ path }) => {
  ffmpeg.FS.rmdir(path);
  return true;
};

const mount = ({ fsType, options, mountPoint }) => {
  const fs = ffmpeg.FS.filesystems[fsType];
  if (!fs) return false;
  ffmpeg.FS.mount(fs, options, mountPoint);
  return true;
};

const unmount = ({ mountPoint }) => {
  ffmpeg.FS.unmount(mountPoint);
  return true;
};

self.onmessage = async ({ data: { id, type, data: _data } }) => {
  const trans = [];
  let data;
  try {
    if (type !== T.LOAD && !ffmpeg) throw ERROR_NOT_LOADED;
    switch (type) {
      case T.LOAD:
        data = await load(_data);
        break;
      case T.EXEC:
        data = exec(_data);
        break;
      case T.FFPROBE:
        data = ffprobe(_data);
        break;
      case T.WRITE_FILE:
        data = writeFile(_data);
        break;
      case T.READ_FILE:
        data = readFile(_data);
        break;
      case T.DELETE_FILE:
        data = deleteFile(_data);
        break;
      case T.RENAME:
        data = rename(_data);
        break;
      case T.CREATE_DIR:
        data = createDir(_data);
        break;
      case T.LIST_DIR:
        data = listDir(_data);
        break;
      case T.DELETE_DIR:
        data = deleteDir(_data);
        break;
      case T.MOUNT:
        data = mount(_data);
        break;
      case T.UNMOUNT:
        data = unmount(_data);
        break;
      default:
        throw ERROR_UNKNOWN_MESSAGE_TYPE;
    }
  } catch (e) {
    self.postMessage({ id, type: T.ERROR, data: e.toString() });
    return;
  }
  if (data instanceof Uint8Array) trans.push(data.buffer);
  self.postMessage({ id, type, data }, trans);
};
