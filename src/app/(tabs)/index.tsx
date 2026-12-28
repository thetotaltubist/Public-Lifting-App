import { useCallback, useState } from 'react';
import { Alert, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect } from 'expo-router';
import { Badge, Button, Card, Chip, Muted, styles, Title } from '../../components/ui';
import { day, exercise } from '../../engine/exercises';
import { Plan, StallCheck, stallCheck, planMinutes, planNext, rotationFor } from '../../engine/plan';
import { programFor } from '../../engine/programs';
import { Session, Settings } from '../../engine/types';
import { PlannedSet, planWave, waveLifts } from '../../engine/wave';
import { warmUpsForDay } from '../../engine/warmup';
import { loadActive, loadSessions, loadSettings, saveActive, toDisplay, updateSettings } from '../../storage';
import { loadHealth, refreshHealth } from '../../health';
import { colors } from '../../theme';

// "5" rather than "5-5" for a fixed rep count
const reps = (lo: number, hi: number) => (lo === hi ? String(lo) : `${lo}-${hi}`);

// Sets that each have their own weight, like "5 @ 135, 5 @ 155, 5+ @ 175 lb"
function setList(sets: PlannedSet[], unit: Settings['unit']) {
  const list = sets.map((x) => `${x.reps}${x.asMany ? '+' : ''}${x.weight != null ? ` @ ${toDisplay(x.weight, unit)}` : ''}`).join(', ');
  return sets.some((x) => x.weight != null) ? `${list} ${unit}` : list;
}

export default function NextScreen() {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [hasActive, setHasActive] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [stall, setStall] = useState<StallCheck | null>(null);

  const refresh = useCallback(async () => {
    const [s, all, active, health] = await Promise.all([loadSettings(), loadSessions(), loadActive(), loadHealth()]);
    setSettings(s);
    setSessions(all);
    setPlan(planNext(all, s, new Date(), health));
    setStall(stallCheck(all, s, new Date(), health));
    setHasActive(!!active);
  }, []);

  useFocusEffect(
    useCallback(() => {
      // Plan right away from saved Health data, then again once it's fresh
      refresh().then(() => refreshHealth().then(refresh));
    }, [refresh])
  );

  if (!plan || !settings) return null;

  function startPressed() {
    if (!hasActive) return start();
    Alert.alert('Start over?', 'This clears the sets you logged in the unfinished workout.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Start over', style: 'destructive', onPress: start },
    ]);
  }

  async function start() {
    if (!plan) return;
    await saveActive({
      dayId: plan.day.id,
      startedAt: new Date().toISOString(),
      deload: plan.deload,
      plan,
      exercises: plan.exercises.map((e) => ({
        exerciseId: e.exerciseId,
        catchUpSets: e.catchUpSets,
        pain: null,
        painArea: null,
        ...(e.waveWeek != null ? { trainingMax: e.trainingMax, waveWeek: e.waveWeek } : {}),
        ...(e.buildUp ? { buildUp: true } : {}),
        // Building up starts with one set; the rest are added as you go
        sets: Array.from({ length: e.buildUp ? 1 : e.sets }, (_, k) => ({ weight: e.setPlan?.[k]?.weight ?? e.suggestion.weight, reps: null, rir: null, done: false })),
      })),
    });
    router.push('/workout');
  }

  async function chooseDay(id: string | null) {
    await updateSettings({ nextDayOverride: id });
    setChoosing(false);
    refresh();
  }

  async function buildUp() {
    setSettings(await updateSettings({ buildUp: true }));
  }

  async function startDeload() {
    Alert.alert('Start a deload week?', 'For 7 days you do about half the sets at the same weights. A new block starts after.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Start deload',
        onPress: async () => {
          await updateSettings({ deloadStart: new Date().toISOString() });
          refresh();
        },
      },
    ]);
  }

  // Nothing logged yet in this block
  const blockJustStarted = !plan.deload && !hasActive && !sessions.some((s) => s.finishedAt >= settings.blockStart);
  const totalSets = plan.exercises.reduce((t, e) => t + e.sets, 0);

  // Strength Waves and Strength + Size: ask for training maxes until every main lift has one
  const lifts = waveLifts(settings);
  const missingMax = lifts.some((l) => planWave('main', l.exerciseId, l.dayId, sessions, settings, false).trainingMax == null);
  const warmUps = settings.warmUps
    ? warmUpsForDay(
        plan.exercises.map((e) => ({
          exerciseId: e.exerciseId,
          firstWeight: e.setPlan?.[0]?.weight ?? e.suggestion.weight,
          trainingMax: e.trainingMax,
          waveWeek: e.waveWeek,
        }))
      )
    : [];

  return (
    <SafeAreaView style={{ flex: 1 }} edges={['top']}>
      <ScrollView contentContainerStyle={styles.screen}>
        <Muted>{plan.deload ? 'Deload week' : `Block week ${plan.blockWeek + 1}`} · {programFor(settings).name} · {settings.mode === 'cut' ? 'Cut' : 'Build'}</Muted>
        <Title>Today: {plan.day.name}</Title>
        <Muted style={{ marginBottom: 14 }}>
          {plan.exercises.length} exercises · {totalSets} sets · about {planMinutes(plan, settings)} min
        </Muted>

        {hasActive && (
          <Card style={{ borderWidth: 2, borderColor: colors.accent }}>
            <Text style={styles.h2}>Workout in progress</Text>
            <Muted style={{ marginVertical: 8 }}>You have an unfinished workout.</Muted>
            <Button title="Continue workout" onPress={() => router.push('/workout')} />
          </Card>
        )}

        {lifts.length > 0 &&
          (missingMax && !settings.buildUp ? (
            <Card style={{ borderWidth: 2, borderColor: colors.gold }}>
              <Text style={styles.h2}>Set your training maxes</Text>
              <Muted style={{ marginVertical: 8 }}>
                Enter a 1 rep max or a training max for each main lift, and the app works out every set of the 4-week cycle. Don&apos;t
                know them? Your first workout for each lift builds you up to a starting weight.
              </Muted>
              <View style={{ gap: 8 }}>
                <Button title="Enter training maxes" onPress={() => router.push('/training-max')} />
                <Button title="I don't know my max" kind="plain" onPress={buildUp} />
              </View>
            </Card>
          ) : (
            <Text style={{ color: colors.accent, fontWeight: '700', marginBottom: 14 }} onPress={() => router.push('/training-max')}>
              {missingMax ? 'Building up to your maxes. Enter one instead ›' : 'Training maxes and full cycle ›'}
            </Text>
          ))}

        {blockJustStarted && (
          <Card>
            <Text style={styles.h2}>New block</Text>
            <Muted style={{ marginVertical: 8 }}>
              Good time to change any exercises or machines, before you start building on new numbers.
            </Muted>
            <View style={{ gap: 8 }}>
              <Button title="Review exercises" kind="plain" onPress={() => router.push('/program')} />
              <Button title="About this program" kind="plain" onPress={() => router.push('/science')} />
            </View>
          </Card>
        )}

        {plan.notes.map((n) => (
          <Card key={n} style={{ backgroundColor: colors.accentSoft, borderColor: colors.accentSoft }}>
            <Text style={styles.body}>
              {n}
              {/catch-up|short nights/i.test(n) && (
                <Text style={{ color: colors.goldText, fontWeight: '700' }} onPress={() => router.push('/science')}>
                  {'  Why? ›'}
                </Text>
              )}
            </Text>
          </Card>
        ))}

        {stall && (
          <Card>
            <Text style={styles.h2}>{stall.title}</Text>
            <Muted style={{ marginVertical: 8 }}>
              {stall.text}{' '}
              <Text style={{ color: colors.goldText, fontWeight: '700' }} onPress={() => router.push('/science')}>
                Why? ›
              </Text>
            </Muted>
            {stall.kind === 'deload' && <Button title="Start deload week" kind="plain" onPress={startDeload} />}
          </Card>
        )}

        {plan.exercises.map((e, i) => {
          const ex = exercise(e.exerciseId);
          const w = e.suggestion.weight;
          return (
            <Card key={`${i}-${e.templateExerciseId}`}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <Text style={[styles.h2, { flex: 1, marginRight: 8 }]}>{ex.name}</Text>
                {e.catchUpSets > 0 && <Badge tone="gold" label={`+${e.catchUpSets} catch-up`} />}
              </View>
              <Text style={[styles.body, { marginTop: 4 }]}>
                {e.buildUp
                  ? `Sets of ${e.repMin}, adding weight each time`
                  : e.setPlan && e.setPlan.some((x) => x.weight !== w || x.reps !== e.setPlan![0].reps || x.asMany)
                  ? setList(e.setPlan, settings.unit)
                  : `${e.sets} × ${reps(e.repMin ?? ex.repMin, e.repMax ?? ex.repMax)}${w != null ? ` @ ${toDisplay(w, settings.unit)} ${settings.unit}` : ''}`}{' '}
                · {e.buildUp ? `stop at ${e.rirTarget}` : e.rirTarget} RIR
              </Text>
              {(warmUps[i]?.length ?? 0) > 0 && (
                <Muted style={{ marginTop: 4 }}>
                  Warm-up: {warmUps[i].map((x) => `${toDisplay(x.weight, settings.unit)} × ${x.reps}`).join(', ')} {settings.unit}
                </Muted>
              )}
              <Muted style={{ marginTop: 4 }}>{e.suggestion.why}</Muted>
            </Card>
          );
        })}

        <View style={{ marginTop: 8 }}>
          <Button title={hasActive ? 'Start over with this plan' : 'Start workout'} onPress={startPressed} />
        </View>

        <View style={{ marginTop: 20 }}>
          {choosing || sessions.length === 0 ? (
            <>
              <Muted style={{ marginBottom: 8 }}>
                {sessions.length === 0
                  ? 'Start with any day you like. The rotation carries on from there.'
                  : 'Do a different day instead. The rotation carries on from whatever you do.'}
              </Muted>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                {rotationFor(settings).map((id) => day(id)).map((d) => (
                  <Chip key={d.id} fill label={d.name} selected={d.id === plan.day.id} onPress={() => chooseDay(d.id)} />
                ))}
              </View>
              {settings.nextDayOverride && (
                <View style={{ flexDirection: 'row' }}>
                  <Chip label="Back to the rotation" onPress={() => chooseDay(null)} />
                </View>
              )}
            </>
          ) : (
            <Button title="Do a different day" kind="plain" onPress={() => setChoosing(true)} />
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
