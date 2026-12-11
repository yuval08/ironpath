import type { DayType, ProgramId, WeightUnit, WeekPlan, WorkoutPlan } from '@/types';
import type { WarmUpItem } from './timing';
import { movementResilienceProgram } from './movementResilience';
import { compileProgram } from './compile';
import hypertrophy14Json from './definitions/hypertrophy-14wk.json';
import coreSpecialization9Json from './definitions/core-specialization-9wk.json';

/**
 * The registry every screen, the repository and the exporter read from.
 * A plan stores only its `programId`, so anything that needs the shape of a
 * program — its warm-up, its day labels, how many weeks it has — resolves it
 * here rather than importing one program's module directly.
 */
export interface BuildOptions {
  weightUnit?: WeightUnit;
}

export interface ProgramDefinition {
  id: ProgramId;
  name: string;
  shortName: string;
  description: string;
  weekCount: number;
  daysPerWeek: number;
  /** Empty when the general warm-up is done outside the app. */
  warmUp: WarmUpItem[];
  dayLabels: Record<DayType, string>;
  /**
   * Weight steps are baked into the plan at creation, so the unit the user trains
   * in has to be known here — nothing converts stored weights later.
   */
  buildWeeks: (options?: BuildOptions) => WeekPlan[];
  /**
   * Whether plans already stored on a device follow edits to this program. True for
   * programs maintained as data; the TypeScript resilience block opts out.
   */
  syncStoredPlans?: boolean;
  /** Exercises summarised at the top of the Progress screen. */
  keyLifts?: string[];
  /** Fixed start date (yyyy-MM-dd) for new plans, honoured while it is not in the past. */
  startDate?: string;
}

/**
 * Programs written as data live in `definitions/*.json` and are compiled here.
 * To change what a program trains, edit its JSON — no code changes. To add one,
 * drop in a JSON file, add its id to `programIdSchema`, and register it below.
 * The Movement Resilience block predates this and stays in TypeScript: its stored
 * sessions reference ids minted by that code, and it is finished work.
 */
const hypertrophy14Program = compileProgram(hypertrophy14Json, 'hypertrophy-14wk');
const coreSpecialization9Program = compileProgram(
  coreSpecialization9Json,
  'core-specialization-9wk',
);

export const PROGRAMS: Record<Exclude<ProgramId, 'custom'>, ProgramDefinition> = {
  'movement-resilience': movementResilienceProgram,
  'hypertrophy-14wk': hypertrophy14Program,
  'core-specialization-9wk': coreSpecialization9Program,
};

/**
 * Falls back to movement-resilience rather than throwing: a v1 row that somehow
 * reaches here without a `programId` is real user history, and refusing to render
 * it would be worse than rendering it as the block it was actually written for.
 */
export function programFor(source: ProgramId | WorkoutPlan): ProgramDefinition {
  const id = typeof source === 'string' ? source : source.programId;
  if (id === 'custom') {
    if (typeof source === 'string')
      throw new Error('Imported programs must be resolved from their plan.');
    const labels = { ...movementResilienceProgram.dayLabels };
    for (const day of source.weeks[0]?.days ?? []) labels[day.dayType] = day.title;
    return {
      id,
      name: source.name,
      shortName: source.importedProgram?.shortName ?? source.name,
      description: source.importedProgram?.description ?? '',
      weekCount: source.weeks.length,
      daysPerWeek: source.weeks[0]?.days.length ?? 0,
      warmUp: source.importedProgram?.warmUp ?? [],
      keyLifts: source.importedProgram?.keyLifts ?? [],
      dayLabels: labels,
      buildWeeks: () => source.weeks,
      syncStoredPlans: false,
    };
  }
  return PROGRAMS[id] ?? PROGRAMS['movement-resilience'];
}

/** New plans are created from this unless the user picks another program. */
export const DEFAULT_PROGRAM_ID: ProgramId = 'hypertrophy-14wk';

export {
  estimateSessionMinutes,
  intervalTotalSeconds,
  supersetGroups,
  type WarmUpItem,
} from './timing';
export {
  WARM_UP,
  DAY_LABELS,
  WEEKDAY_LABELS,
  PUSH_UP_EXERCISE_IDS,
  buildWeeks,
} from './movementResilience';
