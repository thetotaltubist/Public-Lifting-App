import { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { router, Stack } from 'expo-router';
import { useKeepAwake } from 'expo-keep-awake';
import * as Haptics from 'expo-haptics';
import FocusWorkout from '../components/FocusWorkout';
import RestTimer, { Rest } from '../components/RestTimer';
import WarmUps from '../components/WarmUps';
import { Badge, Button, Card, Chip, Muted, styles } from '../components/ui';
import { alternativesFor, exercise, painAreasFor } from '../engine/exercises';
import { goalFor, withGoalReps } from '../engine/programs';
import { BUILD_UP_REPS, buildUpFinished, buildUpStart, canBuildUp, isTopSet, updateBuildUp } from '../engine/buildup';
import { PlannedExercise } from '../engine/plan';
import { suggest } from '../engine/progression';
import { estimateMinutes, restReason, restSeconds } from '../engine/rest';
import { cancelRestAlert, scheduleRestAlert } from '../restAlert';
import { warmUpsForDay } from '../engine/warmup';
import { LoggedExercise, LoggedSet, Session, Settings } from '../engine/types';
import {
  ActiveWorkout,
  clearActive,
  fromDisplay,
  loadActive,
  loadSessions,
  loadSettings,
  saveActive,
  saveSession,
  toDisplay,
  updateSettings,
} from '../storage';
import { colors } from '../theme';

const RIR_CHOICES = [0, 1, 2, 3, 4];
const EASY_REST = 90; // seconds, after an easy build-up set

// The reps to aim for on one set: its own when the plan has one per set
function repHint(planned: PlannedExercise | undefined, set: number) {
  const own = planned?.setPlan?.[set];
  if (own) return `${own.reps}${own.asMany ? '+' : ''}`;
  return planned?.suggestion.targetReps ? String(planned.suggestion.targetReps) : '—';
}

// Keeps the typed text (like "27.") while the number is still being entered,
// so the decimal point doesn't vanish before the next digit.
function WeightInput({
  value,
  unit,
  onChange,
  editable,
}: {
  value: number | null;
  unit: Settings['unit'];
  onChange: (weight: number | null) => void;
  editable: boolean;
}) {
  const [text, setText] = useState(() => toDisplay(value, unit));
  const [seen, setSeen] = useState({ value, unit });

  // Follow changes made elsewhere, like the weight carried from the last set
  if (seen.value !== value || seen.unit !== unit) {
    setSeen({ value, unit });
    if (seen.unit !== unit || fromDisplay(text, unit) !== value) setText(toDisplay(value, unit));
  }

  function change(t: string) {
    // Digits and a single decimal point (a comma counts as one)
    const clean = t.replace(',', '.').replace(/[^0-9.]/g, '');
    const [whole, ...rest] = clean.split('.');
    const next = rest.length ? `${whole}.${rest.join('')}` : whole;
    setText(next);
    onChange(fromDisplay(next, unit));
  }

  return (
    <TextInput
      style={[field, { width: 64, marginRight: 6 }]}
      keyboardType="decimal-pad"
      value={text}
      placeholder="—"
      placeholderTextColor={colors.placeholder}
      onChangeText={change}
      editable={editable}
    />
  );
}

export default function WorkoutScreen() {
  useKeepAwake();
  const [active, setActive] = useState<ActiveWorkout | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [rest, setRest] = useState<Rest | null>(null);
  const loaded = useRef(false);

  useEffect(() => {
    Promise.all([loadActive(), loadSettings(), loadSessions()]).then(([a, s, all]) => {
      if (!a) {
        router.back();
        return;
      }
      setActive(a);
      setSettings(s);
      setSessions(all);
      loaded.current = true;
    });
  }, []);

  // Save every change, so closing the app never loses a set
  useEffect(() => {
    if (loaded.current && active) saveActive(active).catch(() => {});
  }, [active]);

  if (!active || !settings) return null;
  const unit = settings.unit;
  const goal = goalFor(settings);

  // Reps for this block's goal. The plan's own range wins while it's the
  // same exercise (5x5 keeps 5 reps); a swap mid-workout uses the goal's.
  function liftFor(i: number, id: string) {
    if (active!.exercises[i]?.buildUp) return { ...exercise(id), repMin: BUILD_UP_REPS, repMax: BUILD_UP_REPS };
    const p = active!.plan.exercises[i];
    if (p && p.exerciseId === id && p.repMin != null && p.repMax != null) return { ...exercise(id), repMin: p.repMin, repMax: p.repMax };
    return withGoalReps(id, goal);
  }

  // Stuck lifts get an extra minute of rest (see stallCheck in plan.ts)
  function isStalled(i: number, id: string) {
    const p = active!.plan.exercises[i];
    return !!p && p.exerciseId === id && !!p.suggestion.stalled;
  }

  function changeExercise(i: number, change: (ex: LoggedExercise) => LoggedExercise) {
    setActive((a) => (a ? { ...a, exercises: a.exercises.map((ex, k) => (k === i ? change(ex) : ex)) } : a));
  }

  // Warm-up sets aren't logged, just checked off (see warmup.ts)
  function toggleWarmUp(i: number, k: number) {
    changeExercise(i, (ex) => {
      const done = ex.warmUpsDone ?? [];
      return { ...ex, warmUpsDone: done.includes(k) ? done.filter((x) => x !== k) : [...done, k] };
    });
  }

  function changeSet(i: number, j: number, change: Partial<LoggedSet>) {
    setActive((a) => {
      if (!a) return a;
      const exercises = a.exercises.map((ex, k) => (k === i ? { ...ex, sets: ex.sets.map((s, n) => (n === j ? { ...s, ...change } : s)) } : ex));
      // Changing the reps left on a finished build-up set changes what comes next
      const redo = exercises[i].buildUp && exercises[i].sets[j]?.done;
      return { ...a, exercises: redo ? updateBuildUp(exercises, a.plan.exercises, i) : exercises };
    });
  }

  // Easy build-up sets are light, so they don't need a heavy lift's rest
  function restAfter(i: number, rir: number | null): Rest {
    const ex = active!.exercises[i];
    const e = liftFor(i, ex.exerciseId);
    const stuck = isStalled(i, ex.exerciseId);
    const full = restSeconds(e, rir, active!.deload, goal, stuck, settings!.rest);
    const easy = !!ex.buildUp && (rir ?? 0) >= 4;
    const seconds = easy ? Math.min(full, EASY_REST) : full;
    return {
      endAt: Date.now() + seconds * 1000,
      total: seconds,
      reason: easy ? 'Easy set on the way up: short rest' : restReason(e, rir, active!.deload, goal, stuck, settings!.rest),
    };
  }

  // fill: values to save with the set as it's checked off (Focus mode
  // passes the reps shown on screen)
  function toggleDone(i: number, j: number, fill: Partial<LoggedSet> = {}) {
    const ex = active!.exercises[i];
    const set = { ...ex.sets[j], ...fill };
    if (!set.done && (set.reps == null || set.weight == null)) {
      Alert.alert('Add weight and reps', 'Fill in the weight and reps before checking off the set.');
      return;
    }
    if (!set.done && ex.buildUp && set.rir == null) {
      Alert.alert('How many reps were left?', 'Tap how many more you could have done. The app picks your next weight from it.');
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const check = (e: LoggedExercise): LoggedExercise => ({
      ...e,
      sets: e.sets.map((s, k) => {
        if (k === j) return { ...s, ...fill, done: !s.done };
        // Carry the weight to the next empty set
        if (k === j + 1 && !s.done && !set.done && s.weight == null) return { ...s, weight: set.weight };
        return s;
      }),
    });
    setActive((a) => (a ? { ...a, exercises: updateBuildUp(a.exercises.map((x, k) => (k === i ? check(x) : x)), a.plan.exercises, i) } : a));
    if (set.done) return;

    // Start the rest timer for whatever comes next
    const e = liftFor(i, ex.exerciseId);
    const open = ex.sets.findIndex((s, k) => k !== j && !s.done);
    // Building up adds the next set as this one is checked off
    const nextSet = open < 0 && ex.buildUp && !isTopSet(set) ? ex.sets.length : open;
    const nextExercise = active!.exercises.find((x, k) => k > i && x.sets.some((s) => !s.done));
    const next =
      nextSet >= 0 ? `${e.name}, set ${nextSet + 1}` : nextExercise ? `Next up: ${exercise(nextExercise.exerciseId).name}` : null;
    if (!next) {
      stopRest();
      return;
    }
    const r = restAfter(i, set.rir);
    setRest(r);
    scheduleRestAlert(r.total, next);
  }

  function stopRest() {
    setRest(null);
    cancelRestAlert();
  }

  function changeRest(r: Rest) {
    setRest(r);
    scheduleRestAlert((r.endAt - Date.now()) / 1000, 'Time for your next set');
  }

  function addSet(i: number) {
    const ex = active!.exercises[i];
    const last = ex.sets.at(-1);
    changeExercise(i, (x) => ({ ...x, sets: [...x.sets, { weight: last?.weight ?? null, reps: null, rir: null, done: false }] }));

    // Adding a set after checking off the last one means you're resting for it
    if (!last?.done) return;
    const next = `${exercise(ex.exerciseId).name}, set ${ex.sets.length + 1}`;
    if (rest) {
      scheduleRestAlert((rest.endAt - Date.now()) / 1000, next);
      return;
    }
    const r = restAfter(i, last.rir);
    setRest(r);
    scheduleRestAlert(r.total, next);
  }

  function removeSet(i: number) {
    changeExercise(i, (ex) => (ex.sets.length > 1 ? { ...ex, sets: ex.sets.slice(0, -1) } : ex));
  }

  function swap(i: number) {
    const ex = active!.exercises[i];
    const slot = active!.plan.exercises[i]?.templateExerciseId ?? ex.exerciseId;
    const options = alternativesFor(ex.exerciseId).slice(0, 6);
    Alert.alert('Swap exercise', 'Same main muscle, so your volume stays on track.', [
      ...options.map((o) => ({
        text: o.name,
        onPress: () => {
          const s = suggest(o.id, sessions, { comeback: active!.plan.comeback, deload: active!.deload, goal });
          const apply = () =>
            changeExercise(i, (e) => {
              // Still building up if the new lift is new to you too
              const buildUp = !!e.buildUp && s.weight == null && canBuildUp(o.id);
              const count = e.buildUp && !buildUp ? 3 : e.sets.length;
              const blank = { reps: null, rir: null, done: false };
              return {
                ...e,
                exerciseId: o.id,
                // A training max belongs to the lift it was set on
                trainingMax: undefined,
                waveWeek: buildUp ? e.waveWeek : undefined,
                buildUp: buildUp || undefined,
                pain: null,
                painArea: null,
                sets: buildUp
                  ? [{ weight: buildUpStart(o.id), ...blank }]
                  : Array.from({ length: count }, () => ({ weight: s.weight, ...blank })),
              };
            });
          Alert.alert(`Use ${o.name}`, 'Just for today, or every time this slot comes up?', [
            { text: 'Just today', onPress: apply },
            {
              text: 'From now on',
              onPress: async () => {
                apply();
                setSettings(await updateSettings({ swaps: { ...settings!.swaps, [slot]: o.id } }));
              },
            },
            { text: 'Cancel', style: 'cancel' },
          ]);
        },
      })),
      { text: 'Cancel', style: 'cancel' },
    ]);
  }

  async function finish() {
    const done = active!.exercises.filter((e) => e.sets.some((s) => s.done));
    if (done.length === 0) {
      Alert.alert('Nothing logged yet', 'Check off at least one set, or discard the workout.');
      return;
    }
    const session: Session = {
      id: `${Date.now()}`,
      dayId: active!.dayId,
      startedAt: active!.startedAt,
      finishedAt: new Date().toISOString(),
      deload: active!.deload,
      // A skipped pain rating means no pain
      exercises: done.map((e) => ({
        ...e,
        warmUpsDone: undefined,
        sets: e.sets.filter((s) => s.done),
        pain: e.pain ?? 0,
        painArea: e.pain ? (e.painArea ?? null) : null,
      })),
    };
    stopRest();
    await saveSession(session);
    await updateSettings({ nextDayOverride: null });
    await clearActive();
    router.replace('/week-summary');
  }

  function discard() {
    Alert.alert('Discard this workout?', 'Nothing from it will be saved.', [
      { text: 'Keep going', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: async () => {
          stopRest();
          await clearActive();
          router.back();
        },
      },
    ]);
  }

  // About how long is left, from the sets not yet ticked off (see rest.ts)
  function timeLeft() {
    const items = active!.exercises.map((ex, i) => ({ exercise: liftFor(i, ex.exerciseId), sets: ex.sets.filter((x) => !x.done).length }));
    if (items.every((x) => x.sets === 0)) return 'All sets done';
    const minutes = estimateMinutes(items, active!.deload, goal, settings!.rest);
    const started = active!.exercises.some((ex) => ex.sets.some((x) => x.done));
    return started ? `About ${minutes} min left` : `About ${minutes} min, rest included`;
  }

  async function setView(workoutView: 'list' | 'focus') {
    setSettings(await updateSettings({ workoutView }));
  }

  function leave() {
    Alert.alert('Leave the workout?', 'Finish saves what you logged. Your sets are kept if you just close the app.', [
      { text: 'Finish workout', onPress: finish },
      { text: 'Discard workout', style: 'destructive', onPress: discard },
      { text: 'Keep going', style: 'cancel' },
    ]);
  }

  // Built from the first working weight as it stands, so a swap or a new
  // weight updates them
  const warmUps = settings.warmUps
    ? warmUpsForDay(
        active.exercises.map((ex) => ({
          exerciseId: ex.exerciseId,
          // Building up is its own warm-up
          firstWeight: ex.buildUp ? null : (ex.sets[0]?.weight ?? null),
          trainingMax: ex.trainingMax,
          waveWeek: ex.waveWeek,
        }))
      )
    : [];

  if (settings.workoutView === 'focus') {
    return (
      <>
        <Stack.Screen options={{ headerShown: false }} />
        <FocusWorkout
          dayName={active.plan.day.name}
          exercises={active.exercises}
          planned={active.exercises.map((_, i) => active.plan.exercises[i])}
          sessions={sessions}
          settings={settings}
          rest={rest}
          timeLeft={timeLeft()}
          liftFor={liftFor}
          changeSet={changeSet}
          completeSet={(i, j, fill) => toggleDone(i, j, fill)}
          changeExercise={changeExercise}
          warmUps={warmUps}
          toggleWarmUp={toggleWarmUp}
          painAreas={painAreasFor(active.dayId)}
          changeRest={changeRest}
          stopRest={stopRest}
          swap={swap}
          finish={finish}
          leave={leave}
          showList={() => setView('list')}
        />
      </>
    );
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={90}>
      <ScrollView contentContainerStyle={styles.screen} keyboardShouldPersistTaps="handled">
        <Stack.Screen options={{ headerShown: true }} />
        <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.h2, { fontSize: 24 }]}>{active.plan.day.name}</Text>
            <Muted style={{ marginBottom: 12 }}>{timeLeft()}</Muted>
          </View>
          <Pressable onPress={() => setView('focus')} hitSlop={8} style={{ paddingTop: 6 }}>
            <Text style={{ color: colors.accent, fontWeight: '700' }}>Focus mode ›</Text>
          </Pressable>
        </View>
        {active.exercises.map((ex, i) => {
          const e = liftFor(i, ex.exerciseId);
          const planned = active.plan.exercises[i];
          return (
            <Card key={i}>
              <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                <Text style={[styles.h2, { flex: 1 }]}>{e.name}</Text>
                <Pressable onPress={() => swap(i)} hitSlop={8}>
                  <Text style={{ color: colors.accent, fontWeight: '600' }}>Swap</Text>
                </Pressable>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 4, marginBottom: 10 }}>
                <Muted>
                  {e.repMin === e.repMax ? e.repMin : `${e.repMin}-${e.repMax}`} reps · {planned?.rirTarget ?? '1-2'} in reserve
                  {ex.buildUp
                    ? ' at the top'
                    : planned?.setPlan?.some((x) => x.asMany)
                    ? ' · last set: as many as you can'
                    : planned?.suggestion.targetReps
                      ? ` · aim ${planned.suggestion.targetReps}+`
                      : ''}
                </Muted>
                {(ex.catchUpSets ?? 0) > 0 && (
                  <View style={{ marginLeft: 8 }}>
                    <Badge tone="gold" label={`+${ex.catchUpSets} catch-up`} />
                  </View>
                )}
              </View>
              {ex.buildUp && (
                <Text style={[styles.body, { marginBottom: 10 }]}>
                  {buildUpFinished(ex) && ex.trainingMax != null
                    ? `That's your top set. Your training max is ${toDisplay(ex.trainingMax, unit)} ${unit}, and the app works out the rest from it.`
                    : ex.sets[0]?.weight == null
                      ? 'Start light and do 5. Tap how many reps you had left, and the app picks the next weight. Stop when you have 1 or 2 left.'
                      : 'Do 5, then tap how many reps you had left. The app picks the next weight. Stop when you have 1 or 2 left. If you know this is too light, start heavier.'}
                </Text>
              )}
              {e.tip && <Muted style={{ marginBottom: 10, fontStyle: 'italic' }}>{e.tip}</Muted>}
              <WarmUps sets={warmUps[i] ?? []} done={ex.warmUpsDone ?? []} unit={unit} onToggle={(k) => toggleWarmUp(i, k)} />

              <View style={{ flexDirection: 'row', marginBottom: 6 }}>
                <Text style={[headerText, { width: 26 }]}>Set</Text>
                <Text style={[headerText, { width: 70, textAlign: 'center' }]}>{unit}</Text>
                <Text style={[headerText, { width: 52, textAlign: 'center' }]}>Reps</Text>
                <Text style={[headerText, { flex: 1 }]}>Reps left</Text>
              </View>
              {ex.sets.map((s, j) => (
                <View key={j} style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8, opacity: s.done ? 0.55 : 1 }}>
                  {/* Catch-up sets are the last ones planned, shown in gold */}
                  <Text
                    style={{
                      width: 26,
                      fontWeight: '700',
                      color:
                        planned && j >= planned.sets - (ex.catchUpSets ?? 0) && j < planned.sets ? colors.gold : colors.muted,
                    }}>
                    {j + 1}
                  </Text>
                  <WeightInput
                    value={s.weight}
                    unit={unit}
                    onChange={(weight) => changeSet(i, j, { weight })}
                    editable={!s.done}
                  />
                  <TextInput
                    style={[field, { width: 46, marginRight: 6 }]}
                    keyboardType="number-pad"
                    value={s.reps == null ? '' : String(s.reps)}
                    placeholder={repHint(planned, j)}
                    placeholderTextColor={colors.placeholder}
                    onChangeText={(t) => changeSet(i, j, { reps: t ? parseInt(t, 10) || 0 : null })}
                    editable={!s.done}
                  />
                  <View style={{ flex: 1, flexDirection: 'row' }}>
                    {RIR_CHOICES.map((r) => (
                      <Pressable
                        key={r}
                        onPress={() => changeSet(i, j, { rir: s.rir === r ? null : r })}
                        style={[rirChip, { backgroundColor: s.rir === r ? colors.accent : colors.chip }]}>
                        <Text style={{ color: s.rir === r ? colors.onAccent : colors.text, fontWeight: '600', fontSize: 13 }}>
                          {r === 4 ? '4+' : r}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                  <Pressable
                    onPress={() => toggleDone(i, j)}
                    style={[checkBox, { backgroundColor: s.done ? colors.good : colors.chip }]}
                    hitSlop={6}>
                    <Text style={{ color: s.done ? colors.onAccent : colors.muted, fontWeight: '800' }}>✓</Text>
                  </Pressable>
                </View>
              ))}
              <View style={{ flexDirection: 'row', marginTop: 2 }}>
                {(!ex.buildUp || buildUpFinished(ex)) && (
                  <Pressable onPress={() => addSet(i)} hitSlop={6} style={{ marginRight: 20 }}>
                    <Text style={{ color: colors.accent, fontWeight: '600' }}>+ Add set</Text>
                  </Pressable>
                )}
                {ex.sets.length > 1 && !ex.buildUp && (
                  <Pressable onPress={() => removeSet(i)} hitSlop={6}>
                    <Text style={{ color: colors.muted, fontWeight: '600' }}>Remove set</Text>
                  </Pressable>
                )}
              </View>

              {settings.painCheck !== false && ex.sets.some((s) => s.done) && (
                <View style={{ marginTop: 14 }}>
                  <Muted style={{ marginBottom: 6 }}>Any joint or muscle pain? Optional. Skip it if none (10 = worst).</Muted>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
                    {Array.from({ length: 11 }, (_, n) => (
                      <Pressable
                        key={n}
                        onPress={() => changeExercise(i, (x) => ({ ...x, pain: n, painArea: n > 0 ? x.painArea : null }))}
                        style={[
                          painChip,
                          {
                            backgroundColor:
                              ex.pain === n ? (n >= 5 ? colors.danger : n >= 3 ? colors.warn : colors.good) : colors.chip,
                          },
                        ]}>
                        <Text style={{ color: ex.pain === n ? (n >= 3 ? '#FFFFFF' : colors.onAccent) : colors.text, fontWeight: '600' }}>{n}</Text>
                      </Pressable>
                    ))}
                  </View>
                  {!!ex.pain && (
                    <>
                      <Muted style={{ marginTop: 10, marginBottom: 6 }}>Where?</Muted>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
                        {painAreasFor(active.dayId).map((a) => (
                          <Chip
                            key={a}
                            label={a}
                            selected={ex.painArea === a}
                            onPress={() => changeExercise(i, (x) => ({ ...x, painArea: x.painArea === a ? null : a }))}
                          />
                        ))}
                      </View>
                    </>
                  )}
                </View>
              )}
            </Card>
          );
        })}

        <View style={{ marginTop: 8, gap: 10 }}>
          <Button title="Finish workout" onPress={finish} />
          <Button title="Discard workout" kind="danger" onPress={discard} />
        </View>
      </ScrollView>
      {rest && <RestTimer rest={rest} onChange={changeRest} onDone={stopRest} />}
    </KeyboardAvoidingView>
  );
}

const headerText = { color: colors.muted, fontSize: 12, fontWeight: '700' as const };
const field = {
  backgroundColor: colors.field,
  color: colors.text,
  borderRadius: 10,
  paddingVertical: 8,
  paddingHorizontal: 4,
  fontSize: 16,
  fontWeight: '600' as const,
  textAlign: 'center' as const,
};
const rirChip = { width: 24, height: 30, borderRadius: 7, alignItems: 'center' as const, justifyContent: 'center' as const, marginRight: 2 };
const checkBox = { width: 32, height: 32, borderRadius: 16, alignItems: 'center' as const, justifyContent: 'center' as const };
const painChip = { width: 34, height: 32, borderRadius: 8, alignItems: 'center' as const, justifyContent: 'center' as const, marginRight: 6, marginBottom: 6 };
