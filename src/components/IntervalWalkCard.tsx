import { useEffect, useRef, useState } from 'react';
import { Check, Footprints, Pause, Play, Square, Pencil } from 'lucide-react';
import { setResultSchema } from '@/types';
import type { ExercisePrescription, ExerciseResult, IntervalPlan, SetResult } from '@/types';
import { useAppData } from '@/state/AppDataProvider';
import { playTransitionAlert, primeAlertAudio, useWallClock } from '@/hooks/useTimers';
import { useScreenWakeLock } from '@/hooks/useScreenWakeLock';
import {
  cancelIntervalAlerts,
  notificationsSupported,
  requestRestNotificationPermission,
  restNotificationPermission,
  scheduleIntervalAlerts,
  showIntervalNotification,
} from '@/utils/restNotifications';
import {
  formatClock,
  intervalClock,
  intervalState,
  normalizeIntervalLog,
  pauseIntervals,
  resumeIntervals,
  rpeText,
  startIntervals,
  transitionMessage,
  upcomingTransitions,
} from '@/utils/intervalTimer';
import type { IntervalStep } from '@/utils/intervalTimer';
import { watchHeartRate } from '@/watch/transport';
import type { WatchHeartRate } from '@/watch/transport';

interface Props {
  prescription: ExercisePrescription;
  result: ExerciseResult;
  weightUnit: string;
  onChange: (next: ExerciseResult) => void;
  /** Called once the walk is logged as complete. */
  onFinished?: () => void;
}

const METERS_PER_MILE = 1609.344;

type FormKey =
  'minutes' | 'workSpeed' | 'recoverSpeed' | 'incline' | 'distance' | 'avgHr' | 'maxHr';
type Form = Record<FormKey, string>;

function num(value: string): number | null {
  if (value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function str(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '';
  return String(Number(value.toFixed(digits)));
}

function stepDetail(step: IntervalStep): string {
  const rpe = rpeText(step);
  return rpe ? `${step.label} · ${rpe}` : step.label;
}

/**
 * The watch streams a heart-rate sample every 5 s during a walk (protocol 3). Poll
 * it while the timer runs; outside the native app this stays null.
 */
function useWatchHeartRate(active: boolean, setId: string | undefined): WatchHeartRate | null {
  const [sample, setSample] = useState<WatchHeartRate | null>(null);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const read = () =>
      void watchHeartRate(undefined, setId).then((next) => {
        if (!cancelled) setSample(next);
      });
    read();
    const id = window.setInterval(read, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [active, setId]);
  return sample;
}

/**
 * Identifies the clock's run state. While running, runningSince − activeMs stays the same across
 * segment splits, so it changes only on a start, pause or resume (here or on the watch).
 */
function clockKeyOf(log: Parameters<typeof intervalClock>[0]): string {
  const clock = intervalClock(log);
  if (!clock) return 'idle';
  return clock.runningSinceWall != null
    ? `run:${clock.runningSinceWall - clock.activeMs}`
    : `stop:${clock.activeMs}`;
}

/** True when the prescription is an interval session this card can run. */
export function isIntervalWalk(
  prescription: ExercisePrescription,
): prescription is ExercisePrescription & { intervals: IntervalPlan } {
  return prescription.entryStyle === 'intervals' && prescription.intervals != null;
}

/**
 * Japanese interval walking (Tue/Thu): a wall-clock segment timer with alerts at
 * every transition, then a log of speeds, incline, distance and heart rate.
 * The session's own `intervalLog` is the timer state, so a reload resumes it.
 */
export function IntervalWalkCard(props: Props) {
  if (!isIntervalWalk(props.prescription)) return null;
  return <IntervalWalkTimer {...props} plan={props.prescription.intervals} />;
}

function IntervalWalkTimer({
  result,
  weightUnit,
  onChange,
  onFinished,
  plan,
}: Props & { plan: IntervalPlan }) {
  const { settings } = useAppData();
  const vibrate = settings?.vibrateOnRestEnd ?? true;
  const sound = settings?.soundOnRestEnd ?? false;
  const metric = weightUnit === 'kg';
  const speedUnit = metric ? 'km/h' : 'mph';
  const distanceUnit = metric ? 'km' : 'mi';
  const metersPerUnit = metric ? 1000 : METERS_PER_MILE;

  const setIndex = result.sets.findIndex((s) => !s.isWarmUp);
  const set: SetResult = result.sets[setIndex] ?? setResultSchema.parse({ setNumber: 1 });
  const log = set.intervalLog ?? [];
  const open = log.length > 0 && log[log.length - 1]!.endedAt == null;
  const now = useWallClock(open && !set.completed);
  const state = intervalState(plan, log, now);
  const running = state.status === 'running';
  const watchHr = useWatchHeartRate(open && !set.completed, set.id);

  const [keepOn, setKeepOn] = useState(settings?.keepScreenOn ?? true);
  const wake = useScreenWakeLock(keepOn && running);
  const [finishing, setFinishing] = useState(false);
  const [editing, setEditing] = useState(false);

  const writeSet = (patch: Partial<SetResult>, extra: Partial<ExerciseResult> = {}) => {
    const nextSet = { ...set, ...patch };
    const sets =
      setIndex === -1
        ? [...result.sets, nextSet]
        : result.sets.map((s, i) => (i === setIndex ? nextSet : s));
    const working = sets.filter((s) => !s.isWarmUp);
    onChange({
      ...result,
      ...extra,
      sets,
      completed: working.length > 0 && working.every((s) => s.completed),
    });
  };

  // Latest values for effects that must not re-run on every tick.
  const latest = useRef({ writeSet, log, plan, vibrate, sound });
  latest.current = { writeSet, log, plan, vibrate, sound };

  const schedule = (nextLog: typeof log) => {
    const at = Date.now();
    const alerts = upcomingTransitions(plan, nextLog, at).map((t) => ({
      at: t.at,
      ...transitionMessage(t),
    }));
    void scheduleIntervalAlerts(alerts, window.location.href);
  };

  // A reload mid-walk, or a start/pause/resume tapped on the watch: put the native alarms in
  // step with the clock (fixed ids, so scheduling again replaces them).
  const clockKey = clockKeyOf(log);
  const armedKey = useRef<string | null>(null);
  /** The clock key this card's own tap produced; that tap arms or cancels the alarms itself. */
  const localTap = useRef<string | null>(null);
  useEffect(() => {
    const first = armedKey.current == null;
    armedKey.current = clockKey;
    const own = localTap.current === clockKey;
    localTap.current = null;
    if (own) return;
    const { plan: p, log: l } = latest.current;
    if (intervalState(p, l, Date.now()).status === 'running') schedule(l);
    else if (!first) void cancelIntervalAlerts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clockKey]);

  // Segment changes: buzz/beep in the page, persist the split log, open the log form at the end.
  const stepKey = `${state.status}:${state.currentIndex}`;
  const lastKey = useRef(stepKey);
  useEffect(() => {
    const previous = lastKey.current;
    lastKey.current = stepKey;
    const { plan: p, log: l, writeSet: write, vibrate: v, sound: s } = latest.current;
    const at = Date.now();
    const current = intervalState(p, l, at);
    // Only a segment the clock moved past alerts; a pause or a fresh start does not.
    const advanced =
      previous !== stepKey &&
      previous.startsWith('running:') &&
      (stepKey.startsWith('running:') || stepKey.startsWith('done:'));
    if (advanced) {
      playTransitionAlert({ vibrate: v, sound: s });
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        const message = transitionMessage({ to: current.current });
        void showIntervalNotification(window.location.href, message.title, message.body);
      }
      if (current.status === 'done') setFinishing(true);
    }
    // Keep each log entry to one segment, and close it when the walk ends.
    const normalized = normalizeIntervalLog(p, l, at);
    const stale =
      normalized.length !== l.length ||
      normalized.some(
        (e, i) =>
          e.segment !== l[i]!.segment || e.index !== l[i]!.index || e.endedAt !== l[i]!.endedAt,
      );
    if (stale && l.length > 0) write({ intervalLog: normalized });
  }, [stepKey]);

  const start = async () => {
    primeAlertAudio();
    const at = Date.now();
    const nextLog =
      state.status === 'paused' ? resumeIntervals(plan, log, at) : startIntervals(plan, at);
    localTap.current = clockKeyOf(nextLog);
    writeSet({ intervalLog: nextLog });
    lastKey.current = `running:${intervalState(plan, nextLog, at).currentIndex}`;
    // Asked only from this tap, never by a timer.
    if (notificationsSupported() && (await restNotificationPermission()) === 'default')
      await requestRestNotificationPermission().catch(() => 'denied');
    schedule(nextLog);
  };

  const pause = () => {
    const nextLog = pauseIntervals(plan, log, Date.now());
    localTap.current = clockKeyOf(nextLog);
    writeSet({ intervalLog: nextLog });
    void cancelIntervalAlerts();
  };

  const endEarly = () => {
    if (running) pause();
    setFinishing(true);
  };

  const elapsedSeconds = Math.round(state.elapsedMs / 1000);
  const initialForm = (): Form => ({
    minutes: str(
      set.durationSeconds != null
        ? set.durationSeconds / 60
        : elapsedSeconds > 0
          ? elapsedSeconds / 60
          : state.totalSeconds / 60,
      1,
    ),
    workSpeed: str(set.workSpeed),
    recoverSpeed: str(set.recoverSpeed),
    incline: str(set.treadmillIncline),
    distance: str(set.distanceMeters != null ? set.distanceMeters / metersPerUnit : null),
    avgHr: str(set.avgHeartRate ?? watchHr?.avg, 0),
    maxHr: str(set.maxHeartRate ?? watchHr?.max, 0),
  });
  const [form, setForm] = useState<Form>(initialForm);
  const showForm = editing || (!set.completed && (finishing || state.status === 'done'));

  // Open the form with the latest numbers, e.g. heart rate the watch just wrote.
  const formOpen = useRef(false);
  useEffect(() => {
    if (showForm && !formOpen.current) setForm(initialForm());
    formOpen.current = showForm;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showForm]);

  const save = () => {
    const minutes = num(form.minutes);
    const distance = num(form.distance);
    const at = Date.now();
    const closed = state.status === 'running' ? pauseIntervals(plan, log, at) : log;
    if (state.status === 'running') void cancelIntervalAlerts();
    writeSet({
      completed: true,
      durationSeconds: minutes != null ? Math.round(minutes * 60) : null,
      workSpeed: num(form.workSpeed),
      recoverSpeed: num(form.recoverSpeed),
      treadmillIncline: num(form.incline),
      distanceMeters: distance != null ? Math.round(distance * metersPerUnit) : null,
      avgHeartRate: num(form.avgHr),
      maxHeartRate: num(form.maxHr),
      ...(closed.length > 0 ? { intervalLog: normalizeIntervalLog(plan, closed, at) } : {}),
    });
    setFinishing(false);
    setEditing(false);
    onFinished?.();
  };

  const field = (key: FormKey, label: string, step: number, inputMode: 'decimal' | 'numeric') => (
    <label className="field">
      {label}
      <input
        type="number"
        inputMode={inputMode}
        min={0}
        step={step}
        value={form[key]}
        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
      />
    </label>
  );

  const current = state.current;
  const progress =
    current && current.seconds > 0 ? 1 - state.segmentRemaining / current.seconds : 1;

  return (
    <div
      className={`interval-walk ${current ? `kind-${current.kind}` : 'kind-done'} status-${state.status}`}
    >
      {!set.completed && !showForm && (
        <>
          <div className="interval-segment" aria-live="polite">
            <div className="interval-title">{current ? current.title : 'Walk complete'}</div>
            {current && <div className="interval-detail">{stepDetail(current)}</div>}
            <div className="interval-clock" role="timer" aria-label="Segment time remaining">
              {formatClock(state.segmentRemaining)}
            </div>
            <div className="interval-progress" aria-hidden>
              <span style={{ width: `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%` }} />
            </div>
            <div className="interval-meta">
              <span>Total left {formatClock(state.totalRemaining)}</span>
              {state.next && (
                <span>
                  Next: {state.next.title} ({formatClock(state.next.seconds)})
                </span>
              )}
            </div>
            {watchHr?.live && watchHr.bpm != null && (
              <div className="interval-meta" aria-label="Heart rate from your watch">
                <span>♥ {Math.round(watchHr.bpm)} bpm</span>
                {watchHr.avg != null && <span>avg {Math.round(watchHr.avg)}</span>}
              </div>
            )}
            {state.status === 'paused' && <div className="interval-paused">Paused</div>}
          </div>

          <div className="interval-controls">
            {state.status === 'idle' && (
              <button className="btn primary" onClick={() => void start()}>
                <Play size={18} /> Start walk
              </button>
            )}
            {state.status === 'running' && (
              <button className="btn" onClick={pause}>
                <Pause size={18} /> Pause
              </button>
            )}
            {state.status === 'paused' && (
              <button className="btn primary" onClick={() => void start()}>
                <Play size={18} /> Resume
              </button>
            )}
            {(state.status === 'running' || state.status === 'paused') && (
              <button className="btn ghost" onClick={endEarly}>
                <Square size={16} /> End early
              </button>
            )}
            {state.status === 'idle' && (
              <button className="btn ghost" onClick={() => setFinishing(true)}>
                <Pencil size={16} /> Log without timer
              </button>
            )}
          </div>

          <label className="interval-keep-on muted tiny">
            <input type="checkbox" checked={keepOn} onChange={(e) => setKeepOn(e.target.checked)} />
            Keep screen on during the walk
            {keepOn && running && wake === 'unavailable' ? ' (not supported here)' : ''}
          </label>
          <p className="muted tiny interval-note">
            <Footprints size={13} /> Walk only — raise speed or incline for the fast segments, never
            run.
          </p>
        </>
      )}

      {showForm && (
        <form
          className="interval-form"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="interval-form-title">
            Log your walk
            {elapsedSeconds > 0 && (
              <span className="muted tiny"> · timer {formatClock(elapsedSeconds)}</span>
            )}
          </div>
          <div className="grid-2">
            {field('workSpeed', `Fast speed (${speedUnit})`, 0.1, 'decimal')}
            {field('recoverSpeed', `Recovery speed (${speedUnit})`, 0.1, 'decimal')}
            {field('incline', 'Incline %', 0.5, 'decimal')}
            {field('distance', `Distance (${distanceUnit})`, 0.01, 'decimal')}
            {field('avgHr', 'Avg HR (bpm)', 1, 'numeric')}
            {field('maxHr', 'Max HR (bpm)', 1, 'numeric')}
            {field('minutes', 'Minutes walked', 0.5, 'decimal')}
          </div>
          {(set.avgHeartRate != null || watchHr?.avg != null) && (
            <p className="muted tiny">Heart rate came from your watch; edit it if needed.</p>
          )}
          <div className="interval-controls">
            <button type="submit" className="btn primary">
              <Check size={16} /> {set.completed ? 'Save' : 'Complete walk'}
            </button>
            {(editing || (finishing && state.status !== 'done')) && (
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  setEditing(false);
                  setFinishing(false);
                }}
              >
                {editing ? 'Cancel' : 'Back to timer'}
              </button>
            )}
          </div>
        </form>
      )}

      {set.completed && !editing && (
        <div className="interval-summary">
          <div>
            <Check size={14} /> Walk logged
            {set.durationSeconds != null ? ` · ${formatClock(set.durationSeconds)}` : ''}
            {set.distanceMeters != null
              ? ` · ${str(set.distanceMeters / metersPerUnit)} ${distanceUnit}`
              : ''}
          </div>
          <div className="muted tiny">
            {[
              set.workSpeed != null ? `fast ${set.workSpeed} ${speedUnit}` : null,
              set.recoverSpeed != null ? `recovery ${set.recoverSpeed} ${speedUnit}` : null,
              set.treadmillIncline != null ? `incline ${set.treadmillIncline}%` : null,
              set.avgHeartRate != null
                ? `HR ${set.avgHeartRate}${set.maxHeartRate != null ? ` / ${set.maxHeartRate} max` : ''}`
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
          <button className="btn small ghost" onClick={() => setEditing(true)}>
            <Pencil size={14} /> Edit
          </button>
        </div>
      )}
    </div>
  );
}
