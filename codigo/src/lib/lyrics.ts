/** La letra por frases y, si se ha marcado, cuál toca en cada momento. */
export const lyricLines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);

/** La frase se ilumina un poco antes de que haya que cantarla. */
export const LEAD = 0.25;

/** Índice de la frase que toca en el segundo `time`; -1 antes de la primera. */
export function currentLine(marks: number[], time: number): number {
  let at = -1;
  for (let i = 0; i < marks.length; i++) if (marks[i] <= time + LEAD) at = i;
  return at;
}
