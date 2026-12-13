import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatTime, peaks } from './lib/dsp';
import { DOWNLOAD_MB } from './lib/karaoke';
import { currentLine, lyricLines } from './lib/lyrics';
import { EFFECTS, takeDelay, takeWindow, type Take } from './lib/mix';
import { FORMATS } from './lib/song';
import { useStudio, type Studio } from './useStudio';

const VIDEOCLIP_URL = 'https://vadid67.github.io/conversor-audio/';

const PATHS: Record<string, string> = {
  play: 'M8 5v14l11-7z',
  pause: 'M7 5h4v14H7zM13 5h4v14h-4z',
  back: 'M6 5h2.4v14H6zM20 5v14L9.5 12z',
  mic: 'M12 15a3.5 3.5 0 0 0 3.5-3.5v-6a3.5 3.5 0 0 0-7 0v6A3.5 3.5 0 0 0 12 15zm6-3.5a6 6 0 0 1-12 0H4a8 8 0 0 0 7 7.9V22h2v-2.6a8 8 0 0 0 7-7.9z',
  trash: 'M9 3h6l1 2h4v2H4V5h4zM6 9h12l-1 12H7z',
  volume: 'M4 6h9v2H4zm13 0h3v2h-3zm-3-2h2v6h-2zM4 16h3v2H4zm7 0h9v2h-9zm-3-2h2v6H8z',
  help: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 16h-2v-2h2zm1.6-6.6-.9.9c-.7.7-.9 1.2-.9 2.2h-1.8v-.5c0-1 .3-1.8 1-2.5l1.2-1.2c.4-.3.6-.8.6-1.3a1.8 1.8 0 0 0-3.6 0H8.4a3.6 3.6 0 0 1 7.2 0c0 .9-.4 1.8-1 2.4z',
};

function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={PATHS[name]} fill="currentColor" />
    </svg>
  );
}

/** La onda de la canción: por dónde va y, al tocar, desde dónde se escucha o se canta. */
function Timeline({ studio }: { studio: Studio }) {
  const { base, takes, project, position, length, phase, seek } = studio;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(600);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const bars = Math.max(40, Math.floor(width / 4));
  const baseBars = useMemo(() => {
    if (!base) return null;
    return peaks(base.buffer.getChannelData(0), Math.max(1, Math.round((bars * base.buffer.duration) / (length || 1))));
  }, [base, bars, length]);

  const voiceBars = useMemo(() => {
    const out = new Array<number>(bars).fill(0);
    if (!length) return out;
    for (const take of takes) {
      if (!take.on) continue;
      const w = takeWindow(take, takeDelay(take, project.calibrated, project.nudgeMs));
      const first = Math.floor((w.from / length) * bars);
      const n = Math.max(1, Math.round((w.duration / length) * bars));
      const from = Math.round(w.offset * take.sampleRate);
      const values = peaks(take.samples.subarray(from, from + Math.round(w.duration * take.sampleRate)), n);
      values.forEach((v, i) => {
        if (first + i < bars) out[first + i] = Math.max(out[first + i], Math.min(1, v * take.gain));
      });
    }
    return out;
  }, [takes, project.calibrated, project.nudgeMs, bars, length]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ratio = window.devicePixelRatio || 1;
    const height = el.clientHeight;
    el.width = width * ratio;
    el.height = height * ratio;
    const g = el.getContext('2d')!;
    g.scale(ratio, ratio);
    g.clearRect(0, 0, width, height);
    const step = width / bars;
    const at = length ? (position / length) * bars : 0;
    for (let i = 0; i < bars; i++) {
      const played = i < at;
      const b = baseBars?.[i] ?? 0;
      const v = voiceBars[i];
      g.fillStyle = played ? '#ffb547' : '#5c4f49';
      const hb = Math.max(2, b * (height - 6));
      g.fillRect(i * step, (height - hb) / 2, Math.max(1, step - 1.5), hb);
      if (v > 0.01) {
        g.fillStyle = played ? '#ff5a4e' : 'rgba(255, 90, 78, 0.65)';
        const hv = v * (height - 6);
        g.fillRect(i * step, (height - hv) / 2, Math.max(1, step - 1.5), hv);
      }
    }
    if (length) {
      g.fillStyle = '#fff';
      g.fillRect(Math.min(width - 2, (position / length) * width), 0, 2, height);
    }
  }, [width, bars, baseBars, voiceBars, position, length]);

  const busy = phase !== 'idle' && phase !== 'playing';
  const touch = (e: React.PointerEvent) => {
    if (busy || !length) return;
    const box = e.currentTarget.getBoundingClientRect();
    seek(((e.clientX - box.left) / box.width) * length);
  };

  return (
    <canvas
      ref={canvas}
      className="timeline"
      role="slider"
      tabIndex={0}
      aria-label="Punto de la canción"
      aria-valuemin={0}
      aria-valuemax={Math.round(length)}
      aria-valuenow={Math.round(position)}
      aria-valuetext={formatTime(position)}
      onPointerDown={touch}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') seek(position - 5);
        if (e.key === 'ArrowRight') seek(position + 5);
      }}
    />
  );
}

/** Pantalla de grabación: cuenta atrás, letra, nivel del micro y parar. */
function Booth({ studio }: { studio: Studio }) {
  const { phase, count, level, position, base, project, stopRecording } = studio;
  const lyrics = useRef<HTMLDivElement>(null);
  const total = base?.buffer.duration ?? 0;
  const lines = lyricLines(project.lyrics);
  const marked = project.marks.length > 0 && lines.length > 0;
  const line = marked ? currentLine(project.marks, position) : -1;

  useEffect(() => {
    const el = lyrics.current;
    if (!el || !total || marked || phase !== 'recording') return;
    // La letra avanza al ritmo de la canción, con la línea que toca hacia el centro.
    el.scrollTop = (position / total) * el.scrollHeight - el.clientHeight * 0.45;
  }, [position, total, phase, marked]);

  // Con la letra marcada, la frase que toca queda en el centro.
  useEffect(() => {
    if (marked) lyrics.current?.children[Math.max(0, line)]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [marked, line]);

  return (
    <div className="booth" role="dialog" aria-modal="true" aria-label="Grabando">
      <div className="booth-top">
        <span className={phase === 'recording' ? 'dot on' : 'dot'} />
        {phase === 'recording' ? 'Grabando' : 'Prepárate'}
        <span className="booth-time">
          {formatTime(position)}
          {total ? ` / ${formatTime(total)}` : ''}
        </span>
      </div>
      <div className="meter" aria-hidden="true">
        <i style={{ width: `${Math.min(100, Math.sqrt(level) * 100)}%` }} className={level > 0.95 ? 'hot' : ''} />
      </div>
      {phase === 'countdown' && <div className="count">{count}</div>}
      <div className={marked ? 'booth-lyrics marked' : 'booth-lyrics'} ref={lyrics}>
        {marked
          ? lines.map((text, i) => (
              <p key={i} className={i === line ? 'now' : i < line ? 'sung' : ''}>
                {text}
              </p>
            ))
          : project.lyrics.trim()
            ? project.lyrics
            : phase === 'recording'
              ? '¡Canta!'
              : ''}
      </div>
      {level > 0.95 && <p className="booth-warn">Demasiado fuerte: aléjate un poco del micrófono.</p>}
      <button className="stop" onClick={() => void stopRecording()}>
        <span /> {phase === 'recording' ? 'Parar' : 'Cancelar'}
      </button>
    </div>
  );
}

/** Suena la canción y se toca «¡Ahora!» cada vez que empieza una frase. */
function Marker({ studio }: { studio: Studio }) {
  const { project, marking, position, base, mark, stopMarking } = studio;
  const lines = lyricLines(project.lyrics);
  const next = marking.length;
  return (
    <div className="booth" role="dialog" aria-modal="true" aria-label="Marcar la letra">
      <div className="booth-top">
        Marca cuándo entra cada frase
        <span className="booth-time">
          {formatTime(position)} / {formatTime(base?.buffer.duration ?? 0)}
        </span>
      </div>
      <div className="marker-lines">
        <p className="sung">{lines[next - 1] ?? ' '}</p>
        <p className="now">{lines[next] ?? ''}</p>
        <p>{lines[next + 1] ?? ' '}</p>
      </div>
      <button className="primary tap" onClick={mark}>
        ¡Ahora!
        <small>
          {next + 1} de {lines.length}
        </small>
      </button>
      <button className="stop" onClick={stopMarking}>
        Terminar
      </button>
    </div>
  );
}

function Slider({ label, value, min, max, step, onChange, show, disabled }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; show: string; disabled?: boolean }) {
  return (
    <label className="slider">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} />
      <output>{show}</output>
    </label>
  );
}

/** Los dos volúmenes: cuánto se oye tu voz y cuánto la música. */
function Volumes({ studio }: { studio: Studio }) {
  const { project, setProject } = studio;
  const set = (patch: Partial<typeof project.mix>) => setProject((p) => ({ ...p, mix: { ...p.mix, ...patch } }));
  return (
    <>
      <Slider label="Volumen de tu voz" min={0} max={3} step={0.05} value={project.mix.voice} show={`${Math.round(project.mix.voice * 100)} %`} onChange={(voice) => set({ voice })} />
      <Slider label="Volumen de la música" min={0} max={1.5} step={0.05} value={project.mix.base} show={`${Math.round(project.mix.base * 100)} %`} onChange={(base) => set({ base })} />
    </>
  );
}

function TakeRow({ take, studio }: { take: Take; studio: Studio }) {
  const seconds = (take.samples.length - take.zero) / take.sampleRate;
  return (
    <li className={take.on ? 'take on' : 'take'}>
      <label>
        <input type="checkbox" checked={take.on} onChange={() => studio.toggleTake(take.id)} />
        <b>{take.name}</b>
        <small>
          {formatTime(seconds)}
          {take.startAt > 1 ? ` · desde ${formatTime(take.startAt)}` : ''}
        </small>
      </label>
      <button
        className="icon"
        aria-label={`Borrar ${take.name}`}
        onClick={() => {
          if (window.confirm(`¿Borrar «${take.name}»? No se puede recuperar.`)) studio.removeTake(take.id);
        }}
      >
        <Icon name="trash" />
      </button>
    </li>
  );
}

function Help({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === ref.current && ref.current?.close()}>
      <h2>Cómo se usa</h2>
      <ol>
        <li>
          <b>Elige la base</b>: la música sobre la que vas a cantar (MP3, M4A, WAV… o un vídeo). Si no tienes, puedes grabar solo tu voz.
        </li>
        <li>
          ¿La canción lleva cantante? Pulsa <b>Quitar la voz</b>. Y si marcas la letra, se ilumina sola mientras cantas.
        </li>
        <li>
          <b>Ponte auriculares</b> y pulsa el botón rojo. Cuenta tres y canta. Mejor con cable: con Bluetooth la voz llega tarde y algunos móviles bajan la calidad.
        </li>
        <li>
          <b>Escucha y mezcla</b>: el botón de los mandos, junto a «Escuchar», sube tu voz o baja la música. Luego elige el efecto que te guste.
        </li>
        <li>
          Si la voz suena <b>adelantada o atrasada</b>, pulsa «Cuadrar solo» (sin auriculares, o con uno pegado al micrófono) o mueve «Ajuste de la voz».
        </li>
        <li>
          <b>Crea tu canción</b> y descárgala o compártela.
        </li>
      </ol>
      <p>Todo se queda en tu aparato: ni tu voz ni tus canciones se envían a ningún sitio. Lo que grabas se guarda solo, aunque cierres la página.</p>
      <button className="primary" onClick={() => ref.current?.close()}>
        Entendido
      </button>
    </dialog>
  );
}

export function App() {
  const [toast, setToast] = useState('');
  const toastTimer = useRef(0);
  const notify = useCallback((text: string) => {
    window.clearTimeout(toastTimer.current);
    setToast(text);
    toastTimer.current = window.setTimeout(() => setToast(''), Math.max(4000, text.length * 70));
  }, []);

  const studio = useStudio(notify);
  const { base, takes, project, setProject, phase, position, length, format, setFormat, song, step, monitorTakes, setMonitorTakes, versions, progress } = studio;
  const lines = lyricLines(project.lyrics);
  const [help, setHelp] = useState(false);
  const [mixer, setMixer] = useState(false);
  // Al terminar de grabar, los volúmenes salen solos junto al botón de escuchar.
  useEffect(() => {
    if (studio.newTake) setMixer(true);
  }, [studio.newTake]);
  const [over, setOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const inBooth = phase === 'countdown' || phase === 'recording';
  const busy = phase !== 'idle' && phase !== 'playing';
  const setMix = (patch: Partial<typeof project.mix>) => setProject((p) => ({ ...p, mix: { ...p.mix, ...patch } }));

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select, button, dialog')) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (phase === 'marking') studio.mark();
        else if (inBooth) void studio.stopRecording();
        else if (phase === 'playing') studio.stop();
        else if (phase === 'idle') void studio.play();
      }
      if (e.key === 'Escape' && inBooth) void studio.stopRecording();
      if (e.key === 'Escape' && phase === 'marking') studio.stopMarking();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  useEffect(() => {
    if (!inBooth && phase !== 'karaoke') return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [inBooth, phase]);

  const canShare = useMemo(() => {
    if (!song) return false;
    const file = new File([song.blob], song.name, { type: song.blob.type });
    return Boolean(navigator.canShare?.({ files: [file] }));
  }, [song]);

  return (
    <div
      className={over ? 'app over' : 'app'}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const file = e.dataTransfer.files[0];
        if (file) void studio.chooseBase(file);
      }}
    >
      <header>
        <h1>
          <span className="logo">
            <Icon name="mic" />
          </span>
          Estudio de Bolsillo
        </h1>
        <button className="icon" onClick={() => setHelp(true)} aria-label="Ayuda">
          <Icon name="help" />
        </button>
      </header>

      <main>
        <div className="column">
          <section className="card">
            <h2>
              <em>1</em> La base
            </h2>
            <input
              ref={fileInput}
              type="file"
              accept="audio/*,video/*,.mp3,.m4a,.wav,.flac,.ogg,.opus,.aac,.wma,.aiff"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void studio.chooseBase(file);
                e.target.value = '';
              }}
            />
            {base && (
              <div className="file">
                <div>
                  <b>{base.name}</b>
                  <small>{formatTime(base.buffer.duration)}</small>
                </div>
                <button onClick={() => fileInput.current?.click()} disabled={busy}>
                  Cambiar
                </button>
                <button onClick={studio.removeBase} disabled={busy}>
                  Quitar
                </button>
              </div>
            )}
            {base && phase === 'karaoke' ? (
              <div className="progress" role="status">
                <span>
                  {progress?.step === 'separate' ? 'Quitando la voz' : 'Descargando el separador de voz'}… {Math.round((progress?.fraction ?? 0) * 100)} %
                </span>
                <progress max={1} value={progress?.fraction ?? 0} />
                <button onClick={studio.cancelVoice}>Cancelar</button>
              </div>
            ) : base && versions ? (
              <div className="chips" role="radiogroup" aria-label="Versión de la canción">
                <button role="radio" aria-checked={project.voiceless} className={project.voiceless ? 'chip on' : 'chip'} disabled={busy} onClick={() => studio.showVoiceless(true)}>
                  <b>Sin voz</b>
                  <small>Para cantar tú</small>
                </button>
                <button role="radio" aria-checked={!project.voiceless} className={project.voiceless ? 'chip' : 'chip on'} disabled={busy} onClick={() => studio.showVoiceless(false)}>
                  <b>Original</b>
                  <small>Con su cantante</small>
                </button>
              </div>
            ) : base ? (
              <>
                <button className="primary" onClick={() => void studio.removeVoice()} disabled={busy}>
                  <Icon name="mic" /> Quitar la voz (karaoke)
                </button>
                <p className="hint">La primera vez descarga {DOWNLOAD_MB} MB, mejor con wifi. Tu canción no sale del aparato.</p>
              </>
            ) : (
              <>
                <button className="pick" onClick={() => fileInput.current?.click()} disabled={busy}>
                  {phase === 'loading' ? 'Abriendo…' : 'Elegir la música'}
                </button>
                <p className="hint">La música sobre la que vas a cantar. Sin base también puedes grabar solo tu voz.</p>
              </>
            )}
          </section>

          <section className="card">
            <h2>
              <em>2</em> Canta
            </h2>
            <p className="hint">
              Ponte <b>auriculares</b> y pulsa el botón rojo de abajo. Para empezar por la mitad, toca antes la onda en ese punto.
            </p>
            <label className="field">
              <span>Tu letra (la verás mientras grabas)</span>
              <textarea rows={5} value={project.lyrics} placeholder="Pega o escribe aquí la letra, una frase por línea" onChange={(e) => setProject((p) => ({ ...p, lyrics: e.target.value }))} />
            </label>
            {base && lines.length > 0 && (
              <>
                <div className="pair">
                  <button onClick={() => void studio.startMarking()} disabled={busy}>
                    {project.marks.length ? 'Volver a marcar' : 'Marcar la letra (karaoke)'}
                  </button>
                  {project.marks.length > 0 && (
                    <button onClick={studio.clearMarks} disabled={busy}>
                      Borrar las marcas
                    </button>
                  )}
                </div>
                <p className="hint">
                  {project.marks.length
                    ? `Marcadas ${Math.min(project.marks.length, lines.length)} de ${lines.length} frases: se iluminarán mientras cantas.`
                    : 'Suena la canción y tocas «¡Ahora!» al empezar cada frase. Luego la letra se ilumina sola mientras cantas.'}
                </p>
              </>
            )}
          </section>

          {takes.length > 0 && (
            <section className="card">
              <h2>Tus tomas</h2>
              <ul className="takes">
                {takes.map((take) => (
                  <TakeRow key={take.id} take={take} studio={studio} />
                ))}
              </ul>
              <label className="check">
                <input type="checkbox" checked={monitorTakes} onChange={(e) => setMonitorTakes(e.target.checked)} />
                Oír las marcadas mientras grabo (para hacer coros)
              </label>
            </section>
          )}
        </div>

        <div className="column">
          <section className="card">
            <h2>
              <em>3</em> La mezcla
            </h2>
            <Volumes studio={studio} />
            <div className="chips" role="radiogroup" aria-label="Efecto de la voz">
              {EFFECTS.map((e) => (
                <button key={e.id} role="radio" aria-checked={project.mix.effect === e.id} className={project.mix.effect === e.id ? 'chip on' : 'chip'} onClick={() => setMix({ effect: e.id })}>
                  <b>{e.name}</b>
                  <small>{e.hint}</small>
                </button>
              ))}
            </div>
            {project.mix.effect !== 'natural' && (
              <Slider label="Cuánto efecto" min={0} max={1} step={0.05} value={project.mix.amount} show={`${Math.round(project.mix.amount * 100)} %`} onChange={(amount) => setMix({ amount })} />
            )}
            <details>
              <summary>¿La voz va a destiempo?</summary>
              <Slider
                label="Ajuste de la voz"
                min={-300}
                max={300}
                step={5}
                value={project.nudgeMs}
                show={project.nudgeMs === 0 ? '0' : `${Math.abs(project.nudgeMs)} ms ${project.nudgeMs > 0 ? 'antes' : 'después'}`}
                onChange={(nudgeMs) => setProject((p) => ({ ...p, nudgeMs }))}
              />
              <p className="hint">Si tu voz llega tarde, muévelo a la derecha. O deja que se mida solo:</p>
              <button onClick={() => void studio.calibrate()} disabled={busy}>
                {phase === 'calibrating' ? 'Escuchando los chasquidos…' : 'Cuadrar solo'}
              </button>
              <p className="hint">
                Sube el volumen y quítate los auriculares (o acerca uno al micrófono): sonarán seis chasquidos.
                {project.calibrated !== null && ` Medido en este aparato: ${Math.round(project.calibrated * 1000)} ms.`}
              </p>
            </details>
          </section>

          <section className="card">
            <h2>
              <em>4</em> Tu canción
            </h2>
            <div className="pair">
              <label className="field">
                <span>Título</span>
                <input type="text" value={project.title} placeholder="Mi canción" onChange={(e) => setProject((p) => ({ ...p, title: e.target.value }))} />
              </label>
              <label className="field">
                <span>Artista</span>
                <input type="text" value={project.artist} placeholder="Tu nombre artístico" onChange={(e) => setProject((p) => ({ ...p, artist: e.target.value }))} />
              </label>
            </div>
            <div className="chips three" role="radiogroup" aria-label="Formato">
              {FORMATS.map((f) => (
                <button key={f.id} role="radio" aria-checked={format === f.id} className={format === f.id ? 'chip on' : 'chip'} onClick={() => setFormat(f.id)}>
                  <b>{f.name}</b>
                  <small>{f.hint}</small>
                </button>
              ))}
            </div>
            <button className="primary" onClick={() => void studio.create()} disabled={busy || !length}>
              {phase === 'rendering' ? step || 'Preparando…' : 'Crear mi canción'}
            </button>
            {song && (
              <div className="result">
                <b>{song.name}</b>
                <audio controls src={song.url} onPlay={() => studio.stop()} />
                <div className="pair">
                  <a className="button primary" href={song.url} download={song.name}>
                    Descargar
                  </a>
                  {canShare && (
                    <button
                      onClick={() => {
                        const file = new File([song.blob], song.name, { type: song.blob.type });
                        void navigator.share({ files: [file], title: song.name }).catch(() => undefined);
                      }}
                    >
                      Compartir
                    </button>
                  )}
                </div>
                <p className="hint">
                  ¿Le pones un videoclip?{' '}
                  <a href={VIDEOCLIP_URL} target="_blank" rel="noreferrer">
                    Ábrela en el Conversor de Audio
                  </a>
                  .
                </p>
              </div>
            )}
          </section>

          {(base || takes.length > 0) && (
            <button
              className="link"
              disabled={busy}
              onClick={() => {
                if (window.confirm('¿Empezar una canción nueva? Se borran la base, las tomas y la letra de aquí.')) void studio.reset();
              }}
            >
              Empezar otra canción
            </button>
          )}
        </div>
      </main>

      <footer className="transport">
        {mixer && (
          <div className="mixer">
            <Volumes studio={studio} />
            <button onClick={() => setMixer(false)}>Listo</button>
          </div>
        )}
        <Timeline studio={studio} />
        <div className="controls">
          <span className="time">{formatTime(position)}</span>
          <button className="round" onClick={() => studio.seek(0)} disabled={busy} aria-label="Al principio">
            <Icon name="back" />
          </button>
          <button className="round big" onClick={() => void studio.record()} disabled={busy} aria-label="Grabar">
            <span className="rec" />
          </button>
          <button className="round" onClick={() => (phase === 'playing' ? studio.stop() : void studio.play())} disabled={busy || !length} aria-label={phase === 'playing' ? 'Pausa' : 'Escuchar'}>
            <Icon name={phase === 'playing' ? 'pause' : 'play'} />
          </button>
          <button className={mixer ? 'round on' : 'round'} onClick={() => setMixer((v) => !v)} aria-label="Volumen de la voz y de la música" aria-expanded={mixer}>
            <Icon name="volume" />
          </button>
          <span className="time">{formatTime(length)}</span>
        </div>
      </footer>

      {inBooth && <Booth studio={studio} />}
      {phase === 'marking' && <Marker studio={studio} />}
      {help && <Help onClose={() => setHelp(false)} />}
      <div className={toast ? 'toast show' : 'toast'} role="status">
        {toast}
      </div>
    </div>
  );
}
