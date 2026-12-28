import { exercise } from './exercises';
import { estimate1RM } from './oneRm';
import { roundTo } from './progression';
import { LoggedExercise, LoggedSet } from './types';
import { BAR, usesBar } from './warmup';
import { trainingMaxFrom1RM, trainingMaxStep } from './wave';

// ------------------------------------------------------------------
// Building up on day one: how to start Strength + Size or Strength
// Waves without knowing a 1 rep max.
//
// The first time you do a main lift, the heavy sets are sets of 5 that
// start light. After each one you say how many more reps you had left:
//
// - 4 or more left: a big jump (40 lb for lower body lifts, 20 lb for upper)
// - 3 left: half of that
// - 2 or fewer left: that's your top set, and you stop there
//
// Your estimated 1 rep max comes from the reps you did plus the reps you
// had left, and 90% of it is your training max, the same as if you had
// typed one in. The lighter sets that follow are filled in from it.
// ------------------------------------------------------------------

export const BUILD_UP_REPS = 5;
export const BUILD_UP_SETS = 4; // a guess at how many it takes, for the workout's length
export const TOP_SET_RIR = 2; // stop at a set with this many reps left, or fewer
const MAX_REPS = 10; // the 1 rep max estimate gets loose past this

export const BUILD_UP_WHY =
  "First time: do sets of 5, starting light. After each set, tap how many more reps you had left and the app picks the next weight. When you're down to 1 or 2 left, stop. The app works out the rest of the program from that set.";
export const AFTER_BUILD_UP_WHY = 'The app fills in this weight once you finish building up.';

// Assisted lifts count down instead of up, so they can't build up this way
export function canBuildUp(exerciseId: string) {
  return exercise(exerciseId).increment > 0;
}

// The empty bar, or your own pick on a machine
export function buildUpStart(exerciseId: string): number | null {
  return usesBar(exerciseId) ? BAR : null;
}

export function isTopSet(set: LoggedSet) {
  return (set.rir ?? 0) <= TOP_SET_RIR;
}

export function nextBuildUpWeight(exerciseId: string, set: LoggedSet): number | null {
  if (set.weight == null) return null;
  const small = trainingMaxStep(exerciseId) * 2;
  return roundTo(set.weight + ((set.rir ?? 0) >= 4 ? small * 2 : small), 5);
}

export function buildUpTrainingMax(sets: LoggedSet[]): number | undefined {
  let best = 0;
  for (const s of sets) {
    if (!s.done || !s.weight || !s.reps) continue;
    best = Math.max(best, estimate1RM(s.weight, Math.min(MAX_REPS, s.reps + (s.rir ?? 0))));
  }
  return best ? trainingMaxFrom1RM(best) : undefined;
}

// Built up to a top set, with nothing left to do
export function buildUpFinished(ex: LoggedExercise) {
  const last = ex.sets.at(-1);
  return !!ex.buildUp && !!last?.done && isTopSet(last);
}

// Call after a build-up set is checked off, unchecked or changed. Adds
// the next set (or stops at a top set), works out the training max, and
// fills in the later sets of the same lift that are based on it.
// planned: the plan's exercises, in the same order.
export function updateBuildUp(
  exercises: LoggedExercise[],
  planned: ({ exerciseId: string; fromMax?: number } | undefined)[],
  i: number
): LoggedExercise[] {
  const ex = exercises[i];
  if (!ex?.buildUp) return exercises;
  let last = ex.sets.length - 1;
  while (last >= 0 && !ex.sets[last].done) last--;

  const sets = ex.sets.slice(0, Math.max(1, last + 1));
  if (last >= 0 && !isTopSet(sets[last])) {
    // A set you just unchecked stays as you typed it
    sets.push(ex.sets[last + 1] ?? { weight: nextBuildUpWeight(ex.exerciseId, sets[last]), reps: null, rir: null, done: false });
  }
  const trainingMax = buildUpTrainingMax(sets);

  return exercises.map((x, k) => {
    if (k === i) return { ...x, sets, trainingMax };
    const p = planned[k];
    if (k < i || x.exerciseId !== ex.exerciseId || p?.exerciseId !== x.exerciseId || p.fromMax == null) return x;
    const weight = trainingMax == null ? null : roundTo(trainingMax * p.fromMax, 5);
    return { ...x, sets: x.sets.map((s) => (s.done ? s : { ...s, weight })) };
  });
}
