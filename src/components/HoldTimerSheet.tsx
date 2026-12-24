import { useCallback, useEffect, useRef, useState } from 'react';
import { primeAlertAudio, playHoldCue, useWallClock } from '@/hooks/useTimers';
import { useScreenWakeLock } from '@/hooks/useScreenWakeLock';
import { formatClock } from '@/utils/intervalTimer';
import {
  advanceHold,
  holdCue,
  holdElapsedMs,
  holdRemainingMs,
  holdSide,
  pastLow,
  startHold,
  tapHold,
} from '@/utils/holdTimer';
import type { HoldTimer } from '@/utils/holdTimer';
import { useAppData } from '@/state/AppDataProvider';
import { Sheet } from './Sheet';

/** Times one set of a hold; finishing hands the seconds per side to the caller. */
export function HoldTimerSheet({
  title,
  target,
  sides,
  onDone,
  onClose,
}: {
  title: string;
  target: { low?: number | null; high?: number | null };
  sides: 1 | 2;
  onDone: (held: number[]) => void;
  onClose: () => void;
}) {
  const { settings } = useAppData();
  const [timer, setTimer] = useState(() => startHold(target, sides, Date.now()));
  const now = useWallClock(true, 100);
  useScreenWakeLock(true);

  // The timer and when it was last looked at, outside render so each cue plays once.
  const live = useRef(timer);
  const seen = useRef(timer.phaseStarted);
  const finish = useRef(onDone);
  finish.current = onDone;
  const vibrate = settings?.vibrateOnRestEnd ?? true;
  const sound = settings?.soundOnRestEnd ?? false;

  const move = useCallback(
    (step: (timer: HoldTimer, now: number) => HoldTimer) => {
      const before = live.current;
      if (before.phase === 'done') return;
      const at = Date.now();
      const next = step(before, at);
      const cue = holdCue(before, seen.current, next, at);
      seen.current = at;
      live.current = next;
      if (cue) playHoldCue(cue, { vibrate, sound });
      if (next !== before) setTimer(next);
      if (next.phase === 'done') finish.current(next.held);
    },
    [vibrate, sound],
  );
  useEffect(() => move(advanceHold), [now, move]);

  const holding = timer.phase === 'hold';
  const side = holdSide(timer);
  const remaining = holdRemainingMs(timer, now);
  const seconds =
    remaining == null ? Math.floor(holdElapsedMs(timer, now) / 1000) : Math.ceil(remaining / 1000);
  const heading =
    timer.phase === 'switch'
      ? `Switch sides · ${side} next`
      : holding
        ? (side ?? 'Hold')
        : ['Get ready', side].filter(Boolean).join(' · ');
  const range = [...new Set([target.low, target.high].filter((v) => v != null))].join('–');
  const note = pastLow(timer, now)
    ? 'Target reached — keep going'
    : timer.held.length > 0
      ? `Left ${timer.held[0]} s`
      : range
        ? `Target ${range} s`
        : 'Stop when you are done';

  return (
    <Sheet open title={title} onClose={onClose}>
      <div className={`hold-timer ${holding ? 'holding' : ''}`}>
        <strong className="hold-heading" aria-live="assertive">
          {heading}
        </strong>
        <div className="hold-clock" role="timer">
          {formatClock(seconds)}
        </div>
        <span className="muted tiny">{note}</span>
        <button
          className="btn primary block"
          onClick={() => {
            primeAlertAudio();
            move(tapHold);
          }}
        >
          {holding ? 'Stop' : 'Start now'}
        </button>
        <button className="btn ghost block" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Sheet>
  );
}
