/** El estudio por dentro: la sesión, grabar, escuchar, cuadrar y sacar la canción. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { autoGain, clickSignal, encodeWav, findDelay, musicLevel, peakOf } from './lib/dsp';
import { Cancelled, karaoke, type Progress, type Task } from './lib/karaoke';
import { lyricLines } from './lib/lyrics';
import { createMix, GRAPH_DELAY, playFrom, songLength, type Mix, type Playback, type Take } from './lib/mix';
import { inputLatency, openMic, startCapture, type Capture } from './lib/recorder';
import { decodeBase, renderSong, safeName, type Format } from './lib/song';
import { clearSession, EMPTY_PROJECT, loadSession, saveBase, saveKaraoke, saveProject, saveTakes, type Project } from './lib/store';

export type Phase = 'idle' | 'playing' | 'countdown' | 'recording' | 'calibrating' | 'rendering' | 'loading' | 'karaoke' | 'marking';

/** La canción tal como se eligió y la misma sin voz. */
export interface Versions {
  original: Base;
  voiceless: Base;
}

export interface Base {
  name: string;
  buffer: AudioBuffer;
  /** Ajuste automático de volumen para que no tape la voz. */
  level: number;
}

export interface Song {
  url: string;
  blob: Blob;
  name: string;
}

const COUNTDOWN = 3;
const MAX_SECONDS = 15 * 60;

/** Deja el iPhone en modo «grabar y oír a la vez» (si no, baja el volumen o saca el sonido por el auricular). */
function audioSession(type: 'play-and-record' | 'playback') {
  const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
  if (session) session.type = type;
}

function beep(ctx: AudioContext, when: number, frequency: number) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = frequency;
  gain.gain.setValueAtTime(0.18, when);
  gain.gain.exponentialRampToValueAtTime(0.001, when + 0.12);
  osc.connect(gain).connect(ctx.destination);
  osc.start(when);
  osc.stop(when + 0.13);
}

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
const openBase = (name: string, buffer: AudioBuffer): Base => ({ name, buffer, level: musicLevel(buffer.getChannelData(0), buffer.sampleRate) });

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useStudio(notify: (text: string) => void) {
  const [base, setBase] = useState<Base | null>(null);
  const [takes, setTakes] = useState<Take[]>([]);
  const [project, setProject] = useState<Project>(EMPTY_PROJECT);
  const [phase, setPhase] = useState<Phase>('idle');
  const [position, setPosition] = useState(0);
  const [count, setCount] = useState(0);
  const [level, setLevel] = useState(0);
  const [monitorTakes, setMonitorTakes] = useState(false);
  const [format, setFormat] = useState<Format>('mp3');
  const [step, setStep] = useState('');
  const [song, setSong] = useState<Song | null>(null);
  const [restored, setRestored] = useState(false);
  /** La última toma grabada ahora mismo (no las recuperadas). */
  const [newTake, setNewTake] = useState('');
  const [versions, setVersions] = useState<Versions | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [marking, setMarking] = useState<number[]>([]);
  const taskRef = useRef<Task | null>(null);
  const markingRef = useRef<{ marks: number[]; time: () => number } | null>(null);

  const ctxRef = useRef<AudioContext | null>(null);
  const playRef = useRef<{ mix: Mix; playback: Playback } | null>(null);
  const recRef = useRef<{ capture: Capture; stream: MediaStream; t0: number; startAt: number; outLatency: number } | null>(null);
  const timerRef = useRef(0);
  const lockRef = useRef<{ release(): Promise<void> } | null>(null);
  const phaseRef = useRef<Phase>('idle');
  const stateRef = useRef({ base, takes, project, position, monitorTakes });
  stateRef.current = { base, takes, project, position, monitorTakes };

  const go = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const audio = async () => {
    const ctx = (ctxRef.current ??= new AudioContext({ latencyHint: 'interactive' }));
    if (ctx.state !== 'running') await ctx.resume();
    return ctx;
  };

  const awake = (on: boolean) => {
    const api = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (on) api?.request('screen').then((l) => (lockRef.current = l), () => undefined);
    else {
      void lockRef.current?.release().catch(() => undefined);
      lockRef.current = null;
    }
  };

  const clearTimer = () => {
    window.clearInterval(timerRef.current);
    timerRef.current = 0;
  };

  const stopSound = () => {
    playRef.current?.playback.stop();
    playRef.current?.mix.dispose();
    playRef.current = null;
  };

  // ───────── Sesión guardada ─────────
  useEffect(() => {
    let alive = true;
    loadSession()
      .then(async (saved) => {
        if (!alive) return;
        setProject(saved.project);
        // Se recalcula el volumen: las tomas grabadas antes también se benefician.
        setTakes(saved.takes.map((t) => ({ ...t, gain: autoGain(t.samples, t.sampleRate) })));
        if (saved.base) {
          const open = async (file: { name: string; data: Blob }) => openBase(file.name, await decodeBase(new OfflineAudioContext(2, 1, 48000), file.data, file.name));
          const original = await open(saved.base);
          const voiceless = saved.karaoke ? await open({ ...saved.karaoke, name: saved.karaoke.name }).catch(() => null) : null;
          if (alive) {
            const both = voiceless ? { original, voiceless: { ...voiceless, name: original.name } } : null;
            setVersions(both);
            setBase(both && saved.project.voiceless ? both.voiceless : original);
          }
        }
        if (alive && (saved.base || saved.takes.length)) notify('He recuperado lo que tenías a medias.');
      })
      .catch(() => undefined)
      .finally(() => alive && setRestored(true));
    return () => {
      alive = false;
    };
  }, [notify]);

  const warnedRef = useRef(false);
  const saveFailed = useCallback(() => {
    if (warnedRef.current) return;
    warnedRef.current = true;
    notify('No puedo guardar la sesión en este navegador: descarga tu canción antes de cerrar.');
  }, [notify]);

  useEffect(() => {
    if (!restored) return;
    const id = window.setTimeout(() => saveProject(project).catch(saveFailed), 400);
    return () => window.clearTimeout(id);
  }, [project, restored, saveFailed]);

  useEffect(() => {
    if (restored) saveTakes(takes).catch(saveFailed);
  }, [takes, restored, saveFailed]);

  // La canción creada deja de valer en cuanto se cambia algo.
  useEffect(() => {
    setSong((s) => {
      if (s) URL.revokeObjectURL(s.url);
      return null;
    });
  }, [base, takes, project.mix, project.nudgeMs, project.calibrated, project.title, project.artist, format]);

  // Los volúmenes y el efecto se oyen cambiar mientras suena.
  useEffect(() => {
    playRef.current?.mix.apply(project.mix);
  }, [project.mix]);

  const length = songLength(base?.buffer.duration ?? 0, takes, project.calibrated, project.nudgeMs);

  // ───────── Escuchar ─────────
  const stopPlaying = useCallback(() => {
    clearTimer();
    stopSound();
    awake(false);
    go('idle');
  }, [go]);

  const play = async (from = stateRef.current.position) => {
    if (phaseRef.current !== 'idle' && phaseRef.current !== 'playing') return;
    const s = stateRef.current;
    const total = songLength(s.base?.buffer.duration ?? 0, s.takes, s.project.calibrated, s.project.nudgeMs);
    if (!total) return notify('Primero elige una base o graba tu voz.');
    clearTimer();
    stopSound();
    audioSession('playback');
    const ctx = await audio();
    const start = from >= total - 0.3 ? 0 : from;
    const mix = createMix(ctx, s.project.mix);
    const when = ctx.currentTime + 0.08;
    const playback = playFrom(ctx, mix, { base: s.base?.buffer ?? null, baseLevel: s.base?.level ?? 1, takes: s.takes, calibrated: s.project.calibrated, nudgeMs: s.project.nudgeMs, position: start, when });
    playRef.current = { mix, playback };
    setPosition(start);
    go('playing');
    awake(true);
    timerRef.current = window.setInterval(() => {
      const at = start + Math.max(0, ctx.currentTime - when - GRAPH_DELAY);
      if (at >= total) {
        stopPlaying();
        setPosition(0);
      } else setPosition(at);
    }, 50);
  };

  const seek = (to: number) => {
    const at = Math.max(0, Math.min(to, length));
    setPosition(at);
    if (phaseRef.current === 'playing') void play(at);
  };

  // Al encender o apagar una toma, o al mover el ajuste, se oye al momento.
  useEffect(() => {
    if (phaseRef.current === 'playing') void play(stateRef.current.position);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takes, project.nudgeMs, project.calibrated, base]);

  // ───────── Grabar ─────────
  const stopRecording = useCallback(async () => {
    const rec = recRef.current;
    if (!rec) return;
    recRef.current = null;
    clearTimer();
    const early = phaseRef.current === 'countdown';
    go('loading');
    const ctx = ctxRef.current!;
    const latency = rec.outLatency + inputLatency(rec.stream);
    const recording = await rec.capture.stop();
    rec.stream.getTracks().forEach((t) => t.stop());
    stopSound();
    awake(false);
    audioSession('playback');
    setLevel(0);
    setPosition(rec.startAt);
    go('idle');
    if (early) return;

    let zero = Math.round(rec.t0 * ctx.sampleRate) - recording.firstFrame;
    // Sobra casi toda la cuenta atrás: se guarda solo medio segundo antes de empezar.
    const cut = Math.max(0, zero - Math.round(ctx.sampleRate / 2));
    const samples = recording.samples.slice(cut);
    zero -= cut;
    if (samples.length - zero < ctx.sampleRate / 2) return notify('La toma era demasiado corta y no la he guardado.');
    if (peakOf([samples]) < 0.004) return notify('No ha entrado sonido por el micrófono: revisa que sea el bueno y que no esté silenciado.');

    const heard = stateRef.current.monitorTakes;
    const id = `${Date.now()}`;
    setNewTake(id);
    setTakes((list) => {
      const number = list.reduce((m, t) => Math.max(m, Number(/\d+/.exec(t.name)?.[0] ?? 0)), 0) + 1;
      const take: Take = {
        id: `${id}-${number}`,
        name: `Toma ${number}`,
        samples,
        sampleRate: ctx.sampleRate,
        zero,
        startAt: rec.startAt,
        latency,
        gain: autoGain(samples, ctx.sampleRate),
        on: true,
      };
      // Si estaba oyendo las otras mientras cantaba (coros), siguen sonando; si no, manda la nueva.
      return [...list.map((t) => (heard ? t : { ...t, on: false })), take];
    });
    notify('Toma guardada. Escúchala y ajusta el volumen de tu voz y de la música.');
  }, [go, notify]);

  const record = async () => {
    if (phaseRef.current === 'recording' || phaseRef.current === 'countdown') return stopRecording();
    if (phaseRef.current === 'playing') stopPlaying();
    if (phaseRef.current !== 'idle') return;
    go('loading');
    let stream: MediaStream | null = null;
    try {
      audioSession('play-and-record');
      // El altavoz se pide primero, con el dedo aún en el botón: el iPhone no lo deja encender después.
      const speaker = audio();
      stream = await openMic();
      const ctx = await speaker;
      const capture = await startCapture(ctx, stream);
      const s = stateRef.current;
      const baseSeconds = s.base?.buffer.duration ?? 0;
      const startAt = baseSeconds && s.position >= baseSeconds - 1 ? 0 : s.position;
      const t0 = ctx.currentTime + COUNTDOWN + 0.2;
      for (let i = COUNTDOWN; i > 0; i--) beep(ctx, t0 - i, 660);
      const mix = createMix(ctx, s.project.mix);
      const playback = playFrom(ctx, mix, {
        base: s.base?.buffer ?? null,
        baseLevel: s.base?.level ?? 1,
        takes: s.monitorTakes ? s.takes : [],
        calibrated: s.project.calibrated,
        nudgeMs: s.project.nudgeMs,
        position: startAt,
        when: t0 - GRAPH_DELAY,
      });
      playRef.current = { mix, playback };
      recRef.current = { capture, stream, t0, startAt, outLatency: ctx.outputLatency || ctx.baseLatency || 0.03 };
      setCount(COUNTDOWN);
      setPosition(startAt);
      go('countdown');
      awake(true);
      timerRef.current = window.setInterval(() => {
        const rec = recRef.current;
        if (!rec) return;
        const now = ctx.currentTime;
        setLevel(capture.level());
        if (now < t0) {
          setCount(Math.min(COUNTDOWN, Math.ceil(t0 - now)));
          return;
        }
        if (phaseRef.current === 'countdown') go('recording');
        // El retraso de salida solo se conoce bien cuando ya está sonando.
        if (ctx.outputLatency) rec.outLatency = ctx.outputLatency;
        const at = startAt + (now - t0);
        setPosition(at);
        if ((baseSeconds && at >= baseSeconds + 1) || at - startAt >= MAX_SECONDS) void stopRecording();
      }, 50);
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop());
      audioSession('playback');
      go('idle');
      notify(message(e));
    }
  };

  // ───────── Cuadrar la voz (medir el retraso del aparato) ─────────
  const calibrate = async () => {
    if (phaseRef.current === 'playing') stopPlaying();
    if (phaseRef.current !== 'idle') return;
    go('calibrating');
    let stream: MediaStream | null = null;
    try {
      audioSession('play-and-record');
      // El altavoz se pide primero, con el dedo aún en el botón: el iPhone no lo deja encender después.
      const speaker = audio();
      stream = await openMic();
      const ctx = await speaker;
      const capture = await startCapture(ctx, stream);
      const click = clickSignal(ctx.sampleRate);
      const buffer = ctx.createBuffer(1, click.length, ctx.sampleRate);
      buffer.copyToChannel(click, 0);
      const times = [0.4, 1.3, 2.1, 3, 3.8, 4.7];
      const t0 = ctx.currentTime + 0.3;
      for (const t of times) {
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(ctx.destination);
        src.start(t0 + t);
      }
      await wait((times[times.length - 1] + 1.3) * 1000);
      const rec = await capture.stop();
      const from = Math.max(0, Math.round(t0 * ctx.sampleRate) - rec.firstFrame);
      const delay = findDelay(rec.samples.subarray(from), ctx.sampleRate, times);
      if (delay === null) {
        notify('No he oído los chasquidos. Sube el volumen, quita los auriculares (o acerca uno al micrófono) y prueba otra vez.');
      } else {
        setProject((p) => ({ ...p, calibrated: delay, nudgeMs: 0 }));
        notify(`Voz cuadrada: tu aparato tarda ${Math.round(delay * 1000)} milisegundos.`);
      }
    } catch (e) {
      notify(message(e));
    } finally {
      stream?.getTracks().forEach((t) => t.stop());
      audioSession('playback');
      go('idle');
    }
  };

  // ───────── Base, tomas y canción ─────────
  const chooseBase = async (file: File) => {
    if (phaseRef.current === 'playing') stopPlaying();
    if (phaseRef.current !== 'idle') return;
    go('loading');
    try {
      const buffer = await decodeBase(new OfflineAudioContext(2, 1, 48000), file, file.name);
      setBase(openBase(file.name, buffer));
      forgetKaraoke();
      setPosition(0);
      if (stateRef.current.takes.some((t) => t.on)) {
        setTakes((list) => list.map((t) => ({ ...t, on: false })));
        notify('He apagado las tomas que grabaste con la otra base.');
      }
      if (!stateRef.current.project.title) setProject((p) => ({ ...p, title: file.name.replace(/\.[^.]+$/, '') }));
      // Sin esperar: guardar un archivo grande tarda y no hay por qué tener los botones parados.
      void saveBase({ name: file.name, data: file }).catch(saveFailed);
    } catch (e) {
      notify(message(e));
    } finally {
      go('idle');
    }
  };

  /** La versión sin voz y las marcas de la letra son de una canción concreta. */
  const forgetKaraoke = () => {
    setVersions(null);
    setProject((p) => ({ ...p, voiceless: false, marks: [] }));
    void saveKaraoke(null).catch(saveFailed);
  };

  // ───────── Karaoke: quitar la voz ─────────
  const removeVoice = async () => {
    if (phaseRef.current === 'playing') stopPlaying();
    const current = stateRef.current.base;
    if (phaseRef.current !== 'idle' || !current) return;
    go('karaoke');
    awake(true);
    try {
      const task = karaoke(current.buffer, setProgress);
      taskRef.current = task;
      const buffer = await task.result;
      const voiceless = openBase(current.name, buffer);
      setVersions({ original: current, voiceless });
      setBase(voiceless);
      setProject((p) => ({ ...p, voiceless: true }));
      notify('Listo: ya puedes cantar tú. Con «Original» vuelves a oír al cantante.');
      const wav = encodeWav([buffer.getChannelData(0), buffer.getChannelData(1)], buffer.sampleRate);
      void saveKaraoke({ name: 'sin-voz.wav', data: new Blob([wav], { type: 'audio/wav' }) }).catch(saveFailed);
    } catch (e) {
      if (!(e instanceof Cancelled)) notify(message(e));
    } finally {
      taskRef.current = null;
      setProgress(null);
      awake(false);
      go('idle');
    }
  };

  const cancelVoice = () => taskRef.current?.cancel();

  const showVoiceless = (on: boolean) => {
    if (!versions || (phaseRef.current !== 'idle' && phaseRef.current !== 'playing')) return;
    setBase(on ? versions.voiceless : versions.original);
    setProject((p) => ({ ...p, voiceless: on }));
  };

  // ───────── Marcar la letra ─────────
  const stopMarking = useCallback(() => {
    const current = markingRef.current;
    if (!current) return;
    markingRef.current = null;
    clearTimer();
    stopSound();
    awake(false);
    if (current.marks.length) setProject((p) => ({ ...p, marks: current.marks }));
    setPosition(0);
    go('idle');
  }, [go]);

  const startMarking = async () => {
    if (phaseRef.current === 'playing') stopPlaying();
    const s = stateRef.current;
    if (phaseRef.current !== 'idle' || !s.base || !lyricLines(s.project.lyrics).length) return;
    go('marking');
    audioSession('playback');
    const ctx = await audio();
    const mix = createMix(ctx, s.project.mix);
    const when = ctx.currentTime + 0.4;
    const playback = playFrom(ctx, mix, { base: s.base.buffer, baseLevel: s.base.level, takes: [], calibrated: null, nudgeMs: 0, position: 0, when });
    playRef.current = { mix, playback };
    // Lo que se está oyendo ahora mismo (el altavoz va un poco por detrás del reloj).
    const time = () => Math.max(0, ctx.currentTime - when - GRAPH_DELAY - (ctx.outputLatency || 0));
    markingRef.current = { marks: [], time };
    setMarking([]);
    setPosition(0);
    awake(true);
    const total = s.base.buffer.duration;
    timerRef.current = window.setInterval(() => {
      setPosition(time());
      if (time() >= total) stopMarking();
    }, 50);
  };

  const mark = () => {
    const current = markingRef.current;
    if (!current) return;
    // Se descuenta lo que tarda el dedo en reaccionar.
    current.marks.push(Math.max(0, current.time() - 0.12));
    setMarking([...current.marks]);
    if (current.marks.length >= lyricLines(stateRef.current.project.lyrics).length) stopMarking();
  };

  const clearMarks = () => setProject((p) => ({ ...p, marks: [] }));

  const removeBase = () => {
    if (phaseRef.current === 'playing') stopPlaying();
    setBase(null);
    forgetKaraoke();
    setPosition(0);
    void saveBase(null).catch(saveFailed);
  };

  const toggleTake = (id: string) => setTakes((list) => list.map((t) => (t.id === id ? { ...t, on: !t.on } : t)));
  const removeTake = (id: string) => setTakes((list) => list.filter((t) => t.id !== id));

  const create = async () => {
    if (phaseRef.current === 'playing') stopPlaying();
    if (phaseRef.current !== 'idle') return;
    go('rendering');
    try {
      const s = stateRef.current;
      const blob = await renderSong(
        {
          base: s.base?.buffer ?? null,
          baseLevel: s.base?.level ?? 1,
          takes: s.takes,
          mix: s.project.mix,
          calibrated: s.project.calibrated,
          nudgeMs: s.project.nudgeMs,
          format,
          title: s.project.title,
          artist: s.project.artist,
          sampleRate: s.base?.buffer.sampleRate ?? s.takes[0]?.sampleRate ?? 48000,
        },
        setStep,
      );
      const name = `${safeName(s.project.title)}.${format}`;
      setSong({ url: URL.createObjectURL(blob), blob, name });
    } catch (e) {
      notify(message(e));
    } finally {
      setStep('');
      go('idle');
    }
  };

  const reset = async () => {
    if (phaseRef.current === 'playing') stopPlaying();
    if (phaseRef.current !== 'idle') return;
    setBase(null);
    setVersions(null);
    setTakes([]);
    setProject((p) => ({ ...EMPTY_PROJECT, artist: p.artist, calibrated: p.calibrated, mix: p.mix }));
    setPosition(0);
    await clearSession().catch(saveFailed);
  };

  return {
    base,
    takes,
    project,
    setProject,
    phase,
    position,
    length,
    count,
    level,
    monitorTakes,
    setMonitorTakes,
    format,
    setFormat,
    step,
    song,
    restored,
    newTake,
    versions,
    progress,
    marking,
    removeVoice,
    cancelVoice,
    showVoiceless,
    startMarking,
    mark,
    stopMarking,
    clearMarks,
    play,
    stop: stopPlaying,
    seek,
    record,
    stopRecording,
    calibrate,
    chooseBase,
    removeBase,
    toggleTake,
    removeTake,
    create,
    reset,
  };
}

export type Studio = ReturnType<typeof useStudio>;
