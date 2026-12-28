import { DAYS, day, exercise } from './exercises';
import { catchUpPause, HealthData, shortNightStreak } from './health';
import { daysFor, goalFor, programFor, withGoalReps } from './programs';
import { suggest, Suggestion } from './progression';
import { estimateMinutes } from './rest';
import { DAY_MS, addCredit, creditFor, rollingVolume, targetFor } from './volume';
import { DayTemplate, Goal, Muscle, Session, Settings } from './types';
import { AFTER_BUILD_UP_WHY, BUILD_UP_REPS, BUILD_UP_SETS, BUILD_UP_WHY, buildUpStart, canBuildUp } from './buildup';
import { LIGHT_WEEK, PlannedSet, planWave, VOLUME_PERCENT, WAVE } from './wave';

// ------------------------------------------------------------------
// Builds the next workout.
//
// 1. Pick the next day in the rotation (no calendar).
// 2. For each muscle that day trains, compare the last 7 days of hard sets
//    with the weekly target. A normal session gives the target divided by
//    how often that muscle comes up in a week: how many of the program's
//    days train it, times the days a week you plan to lift. Plan 6 and
//    lift 4, and the muscles that fell behind get catch-up sets.
//    Fixed programs (5x5, Strength + Size, Strength Waves) keep their own sets and
//    skip catch-up. Strength + Size and Strength Waves main lifts follow a 4-week
//    wave (wave.ts).
// 3. If a muscle is behind (missed days), add catch-up sets: at most 3 per
//    muscle per session, and never more than 10 for one muscle in a
//    session. The rest carries to the next time that muscle comes up.
//    A session never drops below the normal dose: sets from a few days
//    ago leave the 7-day window before the next session, so trimming
//    to "what's left" made the week settle under target.
//    Each muscle also gets at least 3 direct sets, so presses and rows
//    can't crowd out curls and pushdowns.
// 4. After a break of 3+ days the first session back is normal volume,
//    and catch-up starts the session after.
// 5. Apple Health can pause catch-up: losing weight too fast, or 3 short
//    nights in a row (see health.ts).
// ------------------------------------------------------------------

export const MAX_CATCH_UP = 3;
export const MAX_SETS_PER_MUSCLE_SESSION = 10;
export const MIN_DIRECT_SETS = 3;
export const COMEBACK_GAP_DAYS = 3;
export const DELOAD_DAYS = 7;
export const ROTATION = DAYS.map((d) => d.id); // the original Push / Pull / Legs order

// How many times a muscle comes up in 7 days at the planned days a week
export function hitsPerWeek(m: Muscle, settings: Settings) {
  const days = programFor(settings).days.map(day);
  const hits = days.filter((d) => d.exercises.some((x) => exercise(settings.swaps[x.exerciseId] ?? x.exerciseId).primary === m)).length;
  return Math.max(1, (hits / days.length) * daysFor(settings));
}

export type PlannedExercise = {
  exerciseId: string;
  templateExerciseId: string; // the slot in the day, for swaps
  sets: number;
  catchUpSets: number;
  repMin?: number; // this goal's range (older saved plans don't have it)
  repMax?: number;
  rirTarget: string;
  suggestion: Suggestion;
  setPlan?: PlannedSet[]; // weight and reps for each set, when they differ (Strength + Size, Strength Waves)
  trainingMax?: number; // lb, Strength + Size main lifts
  waveWeek?: number;
  buildUp?: boolean; // no max yet: sets of 5 going up to a top set (buildup.ts). sets is a guess
  fromMax?: number; // the share of the lift's training max these sets use, filled in after building up
};

export type Plan = {
  day: DayTemplate;
  exercises: PlannedExercise[];
  blockWeek: number; // 0-based
  deload: boolean;
  comeback: boolean;
  notes: string[];
};

function sortedSessions(sessions: Session[]) {
  return [...sessions].sort((a, b) => a.finishedAt.localeCompare(b.finishedAt));
}

// Your own order if you set one, as long as it still has every day once
export function rotationFor(settings: Settings): string[] {
  const days = programFor(settings).days;
  const r = settings.rotation;
  const valid = r && r.length === days.length && days.every((id) => r.includes(id));
  return valid ? r : days;
}

export function nextDayId(sessions: Session[], settings: Settings): string {
  const rotation = rotationFor(settings);
  if (settings.nextDayOverride && rotation.includes(settings.nextDayOverride)) return settings.nextDayOverride;
  const last = sortedSessions(sessions).at(-1);
  if (!last) return rotation[0];
  const i = rotation.indexOf(last.dayId);
  return rotation[(i + 1) % rotation.length];
}

export function blockWeek(settings: Settings, now: Date) {
  return Math.max(0, Math.floor((now.getTime() - new Date(settings.blockStart).getTime()) / (7 * DAY_MS)));
}

export function isDeload(settings: Settings, now: Date) {
  if (!settings.deloadStart) return false;
  return now.getTime() - new Date(settings.deloadStart).getTime() < DELOAD_DAYS * DAY_MS;
}

// Reps in reserve: start the block further from failure and get closer
// as it goes on. Isolation work can go a bit closer than big presses.
// For strength, heavy sets stay further away: failure adds little strength.
export function rirTarget(kind: 'compound' | 'isolation', week: number, deload: boolean, goal: Goal = 'hypertrophy') {
  if (deload) return '3-4';
  const compound = goal === 'strength' ? ['2-3', '2-3', '2', '2', '1-2'] : ['2-3', '2', '1-2', '1-2', '1'];
  const steps = kind === 'compound' ? compound : ['1-2', '1', '0-1', '0-1', '0-1'];
  return steps[Math.min(week, steps.length - 1)];
}

// Split a muscle's sets across its exercises in proportion to base sets.
// Compounds get at least 3 working sets and isolation work at least 2, so
// no exercise is a token 1-2 sets (1 on a deload).
function distribute(total: number, weights: number[], minSets: number[]) {
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map((r) => Math.floor(r));
  let left = Math.round(total) - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0 && order.length; k++, left--) out[order[k % order.length][1]]++;
  return out.map((n, i) => Math.max(minSets[i], Math.min(5, n)));
}

// Lifts whose latest session in the last 7 days counts as stalled
// (3 sessions at one weight without more reps, see progression.ts).
// Each lift counts once, however many times it came up this week.
export function stalledLifts(sessions: Session[], settings: Settings, now: Date): string[] {
  const all = sortedSessions(sessions);
  const latest = new Map<string, string>(); // exercise id -> finishedAt of its latest session this week
  for (const s of all) {
    if (now.getTime() - new Date(s.finishedAt).getTime() >= 7 * DAY_MS) continue;
    for (const ex of s.exercises) latest.set(ex.exerciseId, s.finishedAt);
  }
  const out: string[] = [];
  for (const [id, at] of latest) {
    const r = suggest(id, all.filter((x) => x.finishedAt <= at), { comeback: false, deload: false, goal: goalFor(settings) });
    if (r.stalled) out.push(id);
  }
  return out;
}

export const STALLED_LIFTS_FOR_NOTE = 3;
// A deload for stalls only from the 5th week of a block: most coaches
// deload every 4-6 weeks, and earlier stalls are usually short-term fatigue
export const STALL_DELOAD_FROM_WEEK = 4; // 0-based, so the 5th week
export const LONG_BLOCK_WEEK = 6; // 0-based, so the 7th week

export type StallCheck = { kind: 'deload' | 'recovery'; title: string; text: string; lifts: string[] };

// What to say when lifts stall. Early in a block, or at any point in a
// cut, a stall gets a recovery note (more rest on those lifts, sleep,
// protein) instead of a lighter week. See science.ts.
export function stallCheck(sessions: Session[], settings: Settings, now: Date, health: HealthData | null = null): StallCheck | null {
  if (isDeload(settings, now)) return null;
  // Strength + Size has its own light week every 4th time through
  if (programFor(settings).days.some((id) => day(id).exercises.some((x) => x.wave))) return null;
  const week = blockWeek(settings, now);
  const lifts = stalledLifts(sessions, settings, now);
  if (week >= LONG_BLOCK_WEEK) {
    return {
      kind: 'deload',
      title: 'Time for a lighter week?',
      text: `You're in week ${week + 1} of this block. A lighter week will help you recover and set up the next block.`,
      lifts,
    };
  }
  if (lifts.length < STALLED_LIFTS_FOR_NOTE) return null;
  const names = lifts.map((id) => exercise(id).name);
  const list = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  const cut = settings.mode === 'cut';
  if (!cut && week >= STALL_DELOAD_FROM_WEEK) {
    return {
      kind: 'deload',
      title: 'Time for a lighter week?',
      text: `${lifts.length} lifts have stalled (${list}) in week ${week + 1} of this block. That points to built-up fatigue, so a lighter week is worth considering.`,
      lifts,
    };
  }
  const short = health ? shortNightStreak(health.sleep, now) : 0;
  const sleep =
    short >= 2
      ? `You've had ${short} short nights in a row, and sleep loss lowers strength, so sleep is the first thing to fix. `
      : 'Aim for 7 or more hours of sleep. ';
  const why = cut
    ? "In a cut that's expected: eating less slows progress, and holding your weights is a win."
    : `In week ${week + 1}, that's usually short-term fatigue, not a sign you need a lighter week.`;
  return {
    kind: 'recovery',
    title: 'A few lifts have stalled',
    text: `${lifts.length} lifts haven't moved in 3 sessions (${list}). ${why} For the next week, the rest timer adds a minute on those lifts. ${sleep}Keep protein up.`,
    lifts,
  };
}

export function planNext(sessions: Session[], settings: Settings, now = new Date(), health: HealthData | null = null): Plan {
  const all = sortedSessions(sessions);
  const template = day(nextDayId(all, settings));
  const week = blockWeek(settings, now);
  const deload = isDeload(settings, now);
  const last = all.at(-1);
  const gapDays = last ? (now.getTime() - new Date(last.finishedAt).getTime()) / DAY_MS : 0;
  const comeback = !!last && gapDays >= COMEBACK_GAP_DAYS;

  // Catch-up only makes sense once there is a full week of history to
  // compare against, counted from the start, the last deload, or a break.
  const windowStart = Math.max(
    all[0] ? new Date(all[0].startedAt).getTime() : now.getTime(),
    settings.lastDeloadEnd ? new Date(settings.lastDeloadEnd).getTime() : 0,
  );
  const fullWindow = now.getTime() - windowStart >= 7 * DAY_MS;
  const done = rollingVolume(all, now);
  const pause = catchUpPause(health, now);
  const goal = goalFor(settings);
  const fixed = !!programFor(settings).fixedSets && programFor(settings).days.includes(template.id);

  const slots = template.exercises.map((x) => {
    const exerciseId = settings.swaps[x.exerciseId] ?? x.exerciseId;
    // A slot's own reps stay with its exercise, not a replacement for another muscle
    return { templateExerciseId: x.exerciseId, exerciseId, baseSets: x.baseSets, reps: x.reps, wave: x.wave };
  });
  const primaries = [...new Set(slots.map((s) => exercise(s.exerciseId).primary))];

  // How many sets each muscle should get today, and how many are catch-up
  const plannedFor: Partial<Record<Muscle, { total: number; catchUp: number }>> = {};
  for (const m of fixed ? [] : primaries) {
    const target = targetFor(m, settings, week, deload);
    if (target === 0) continue;
    const dose = target / hitsPerWeek(m, settings);
    let total = dose;
    if (!comeback && !deload && fullWindow && !pause) {
      const need = target - (done[m] ?? 0);
      total = Math.min(Math.max(need, dose), dose + MAX_CATCH_UP, MAX_SETS_PER_MUSCLE_SESSION);
    }
    plannedFor[m] = { total, catchUp: Math.max(0, Math.round(total - dose)) };
  }

  // First pass with base sets, to estimate the half credit muscles get
  // from other exercises today (presses count toward triceps, rows toward biceps)
  const setsFor = (credit: Partial<Record<Muscle, number>>, sizes: number[]) => {
    const out = new Map<string, number>();
    for (const m of primaries) {
      const idx = slots.map((s, i) => (exercise(s.exerciseId).primary === m ? i : -1)).filter((i) => i >= 0);
      const p = plannedFor[m];
      if (!p) {
        idx.forEach((i) => out.set(String(i), sizes[i]));
        continue;
      }
      const direct = Math.max(deload ? 0 : MIN_DIRECT_SETS, Math.round(p.total - (credit[m] ?? 0)));
      distribute(
        direct,
        idx.map((i) => slots[i].baseSets),
        idx.map((i) => (deload ? 1 : exercise(slots[i].exerciseId).kind === 'compound' ? 3 : 2))
      ).forEach((n, k) => out.set(String(idx[k]), n));
    }
    return slots.map((_, i) => out.get(String(i)) ?? slots[i].baseSets);
  };
  const secondaryCredit = (sizes: number[]) => {
    const total: Partial<Record<Muscle, number>> = {};
    slots.forEach((s, i) => {
      const c = creditFor(s.exerciseId, sizes[i]);
      delete c[exercise(s.exerciseId).primary];
      addCredit(total, c);
    });
    return total;
  };
  const firstPass = setsFor({}, slots.map((s) => s.baseSets));
  const sizes = fixed
    ? slots.map((s) => (deload ? Math.max(1, Math.ceil(s.baseSets / 2)) : s.baseSets))
    : setsFor(secondaryCredit(firstPass), firstPass);

  // Hand each muscle's catch-up sets to its exercises, first ones first
  const catchUpLeft: Partial<Record<Muscle, number>> = {};
  for (const m of primaries) catchUpLeft[m] = plannedFor[m]?.catchUp ?? 0;

  const planned: PlannedExercise[] = slots.map((s, i) => {
    if (s.wave) {
      const w = planWave(s.wave, s.exerciseId, template.id, all, settings, deload);
      const reps = w.sets.map((x) => x.reps);
      const building = w.trainingMax == null && w.week !== LIGHT_WEEK && s.wave !== 'paired' && canBuildUp(s.exerciseId);
      if (building && s.wave === 'main') {
        return {
          exerciseId: s.exerciseId,
          templateExerciseId: s.templateExerciseId,
          sets: BUILD_UP_SETS,
          catchUpSets: 0,
          repMin: BUILD_UP_REPS,
          repMax: BUILD_UP_REPS,
          rirTarget: '1-2',
          suggestion: { weight: buildUpStart(s.exerciseId), targetReps: BUILD_UP_REPS, why: BUILD_UP_WHY, swapSuggested: false, stalled: false },
          waveWeek: w.week,
          buildUp: true,
        };
      }
      return {
        exerciseId: s.exerciseId,
        templateExerciseId: s.templateExerciseId,
        sets: w.sets.length,
        catchUpSets: 0,
        repMin: Math.min(...reps, 99),
        repMax: Math.max(...reps, 0),
        rirTarget: w.week === LIGHT_WEEK ? '3-4' : s.wave === 'main' ? '1-2' : '2-3',
        suggestion: { weight: w.sets[0]?.weight ?? null, targetReps: reps[0] ?? 0, why: building ? AFTER_BUILD_UP_WHY : w.why, swapSuggested: false, stalled: false },
        setPlan: w.sets,
        ...(s.wave === 'main' ? { trainingMax: w.trainingMax ?? undefined, waveWeek: w.week } : {}),
        ...(building ? { fromMax: s.wave === 'fsl' ? WAVE[w.week][0].percent : VOLUME_PERCENT[w.week] } : {}),
      };
    }
    const e = withGoalReps(s.exerciseId, goal, s.reps);
    const left = catchUpLeft[e.primary] ?? 0;
    const catchUpSets = Math.min(left, Math.max(0, sizes[i] - 1));
    catchUpLeft[e.primary] = left - catchUpSets;
    return {
      exerciseId: s.exerciseId,
      templateExerciseId: s.templateExerciseId,
      sets: deload ? Math.max(1, sizes[i]) : sizes[i],
      catchUpSets,
      repMin: e.repMin,
      repMax: e.repMax,
      rirTarget: rirTarget(e.kind, week, deload, goal),
      suggestion: suggest(s.exerciseId, all, { comeback, deload, goal, reps: s.reps }),
    };
  });
  // The 5 sets of 10 (or 5 sets of 5) drop out in the light week
  const exercises = planned.filter((e) => e.sets > 0);

  const notes: string[] = [];
  if (deload) notes.push('Deload week: about half the sets, same weights, 3-4 reps in reserve.');
  if (comeback) notes.push(`${Math.floor(gapDays)} days since your last workout. Today is normal volume. Catch-up sets start next session.`);
  if (!fullWindow && !comeback && !deload && !fixed) notes.push('Building your first week of history. Catch-up starts once there are 7 days to compare.');
  if (pause && !comeback && !deload) notes.push(pause);
  const caught = exercises.reduce((t, e) => t + e.catchUpSets, 0);
  if (caught > 0) notes.push(`${caught} catch-up ${caught === 1 ? 'set' : 'sets'} added for muscles that fell behind this week.`);

  return { day: template, exercises, blockWeek: week, deload, comeback, notes };
}

// About how long today's workout takes, rest included (see rest.ts)
export function planMinutes(plan: Plan, settings: Settings) {
  const items = plan.exercises.map((p) => ({ exercise: exercise(p.exerciseId), sets: p.sets, repMin: p.repMin }));
  return estimateMinutes(items, plan.deload, goalFor(settings), settings.rest);
}
