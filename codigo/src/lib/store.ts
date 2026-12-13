/**
 * Guardado automático en el propio aparato (IndexedDB): si se cierra o se recarga la página,
 * la base, las tomas y la letra siguen ahí. Nada sale del dispositivo.
 */
import { DEFAULT_MIX, type MixSettings, type Take } from './mix';

export interface Project {
  title: string;
  artist: string;
  lyrics: string;
  mix: MixSettings;
  nudgeMs: number;
  calibrated: number | null;
  /** Segundo en el que entra cada frase de la letra. */
  marks: number[];
  /** La base que suena es la versión sin voz. */
  voiceless: boolean;
}

export const EMPTY_PROJECT: Project = { title: '', artist: '', lyrics: '', mix: DEFAULT_MIX, nudgeMs: 0, calibrated: null, marks: [], voiceless: false };

export interface BaseFile {
  name: string;
  data: Blob;
}

const DB = 'estudio-de-bolsillo';
const STORE = 'sesion';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const put = (key: string, value: unknown) => run('readwrite', (s) => s.put(value, key));
const get = <T>(key: string) => run<T | undefined>('readonly', (s) => s.get(key) as IDBRequest<T | undefined>);

export const saveProject = (project: Project) => put('proyecto', project);
export const saveBase = (base: BaseFile | null) => put('base', base);
export const saveTakes = (takes: Take[]) => put('tomas', takes);
/** La canción ya sin voz, para no tener que volver a quitársela. */
export const saveKaraoke = (file: BaseFile | null) => put('karaoke', file);

export async function loadSession(): Promise<{ project: Project; base: BaseFile | null; karaoke: BaseFile | null; takes: Take[] }> {
  const [project, base, takes, karaoke] = await Promise.all([get<Project>('proyecto'), get<BaseFile | null>('base'), get<Take[]>('tomas'), get<BaseFile | null>('karaoke')]);
  return {
    project: { ...EMPTY_PROJECT, ...project, mix: { ...DEFAULT_MIX, ...project?.mix } },
    base: base ?? null,
    karaoke: karaoke ?? null,
    takes: takes ?? [],
  };
}

export const clearSession = () => run('readwrite', (s) => s.clear());
