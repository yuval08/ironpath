import { z } from 'zod';
import {
  bandResistanceSchema,
  dayTypeSchema,
  entryStyleSchema,
  exerciseRoleSchema,
  progressionTypeSchema,
  weekPhaseSchema,
  weekdaySchema,
} from '@/types';

/**
 * The shape of a program written as data (`definitions/*.json`).
 *
 * A program file describes ONE canonical week of training days plus a schedule of
 * weeks that scale it. Nothing here is a week-by-week copy: a twelve-week block is
 * a single schedule entry with `repeat: 12`, so a change to an exercise is made in
 * exactly one place.
 *
 * Structural rules the compiler relies on are enforced here rather than trusted:
 * a superset's rest lives on the block, never on a member, which makes "rest only
 * after the last slot" impossible to get wrong by hand.
 */

const range = z
  .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
  .refine(([low, high]) => low <= high, 'range must be [low, high] with low <= high');

const rirRange = z
  .tuple([z.number().nonnegative(), z.number().nonnegative()])
  .refine(([low, high]) => low <= high, 'RIR must be [low, high] with low <= high');

/** Load steps are named, so a plan says "dumbbell" and each unit supplies a real jump. */
export const loadStepNameSchema = z.string().min(1);

/**
 * One warm-up set: reps at a % of the working weight. Omit `percent` for unloaded
 * ramps, and `reps` where the prescription gives none ("one light preparation set").
 */
export const programRampStepSchema = z
  .object({
    reps: z.number().int().positive().optional(),
    percent: z.number().positive().max(100).optional(),
    note: z.string().optional(),
  })
  .strict();

/**
 * A drop segment on one working set, in the listed weeks only. It extends the
 * working set rather than adding one: no rest before it, rest after it.
 */
export const programDropSetSchema = z
  .object({
    /** 1-based program weeks (after `repeat` expansion) in which the drop is performed. */
    weeks: z.array(z.number().int().positive()).min(1),
    setNumber: z.number().int().positive(),
    drops: z.number().int().positive().default(1),
    reductionPercent: z.number().positive().max(100),
    reps: range,
    /** Must be 0: the brief forbids rest between a working set and its drop. */
    restBeforeDropSeconds: z
      .number()
      .int()
      .default(0)
      .refine((v) => v === 0, 'a drop set starts immediately: restBeforeDropSeconds must be 0'),
    rir: rirRange,
  })
  .strict();

const intervalSegmentJson = z
  .object({
    seconds: z.number().int().positive(),
    label: z.string().min(1),
    rpe: rirRange,
  })
  .strict();

/** Warm-up, `cycles` x (work + recover), cool-down. Requires `entryStyle: "intervals"`. */
export const programIntervalsSchema = z
  .object({
    warmUpSeconds: z.number().int().nonnegative(),
    cycles: z.number().int().positive(),
    work: intervalSegmentJson,
    recover: intervalSegmentJson,
    coolDownSeconds: z.number().int().nonnegative(),
  })
  .strict();

export const programExerciseSchema = z
  .object({
    exercise: z.string().min(1),
    role: exerciseRoleSchema.default('accessory'),
    progression: progressionTypeSchema.default('fixed'),
    sets: z.number().int().positive(),
    reps: range.optional(),
    seconds: range.optional(),
    /** Target reps in reserve during full-volume weeks; a phase may override it. */
    rir: rirRange.nullable().default(null),
    loadStep: loadStepNameSchema.nullable().default(null),
    /** Non-working ramp sets offered before the working sets (count only; older programs). */
    rampSets: z.number().int().nonnegative().default(0),
    /** Prescribed ramp sets with reps and % of working weight; the count is its length. */
    ramp: z.array(programRampStepSchema).min(1).max(20).optional(),
    /** Rest timer after the last ramp set. No timer runs between ramp sets. */
    rampRestSeconds: z.number().int().nonnegative().optional(),
    dropSet: programDropSetSchema.optional(),
    intervals: programIntervalsSchema.optional(),
    entryStyle: entryStyleSchema.default('reps'),
    perSide: z.boolean().default(false),
    optional: z.boolean().default(false),
    band: bandResistanceSchema.optional(),
    /** Only for exercises outside a superset, or blocks of straight sets. */
    restSeconds: z.number().int().nonnegative().optional(),
    notes: z.string().optional(),
    /** Plan-specific "A OR B" choices, offered on top of the library's substitutions. */
    alternatives: z.array(z.string().min(1)).default([]),
  })
  .strict()
  .refine(
    (e) => e.reps != null || e.seconds != null || e.intervals != null,
    'an exercise needs `reps`, `seconds` or `intervals`',
  )
  .superRefine((e, ctx) => {
    if (e.ramp != null && e.rampSets !== 0 && e.rampSets !== e.ramp.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['rampSets'],
        message: '`rampSets` must be omitted (or equal ramp.length) when `ramp` is given',
      });
    }
    if (e.rampRestSeconds != null && e.ramp == null && e.rampSets === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['rampRestSeconds'],
        message: '`rampRestSeconds` needs `ramp` or `rampSets`',
      });
    }
    if (e.dropSet != null && e.dropSet.setNumber > e.sets) {
      ctx.addIssue({
        code: 'custom',
        path: ['dropSet', 'setNumber'],
        message: `dropSet.setNumber ${e.dropSet.setNumber} exceeds the ${e.sets} working sets`,
      });
    }
    if ((e.intervals != null) !== (e.entryStyle === 'intervals')) {
      ctx.addIssue({
        code: 'custom',
        path: ['intervals'],
        message: '`intervals` and `entryStyle: "intervals"` must be used together',
      });
    }
  });

export const programBlockSchema = z
  .object({
    /** Short key: 'A', 'B', 'prep', 'finisher'. Superset slots become `${key}1`, `${key}2`. */
    key: z.string().min(1),
    label: z.string().min(1),
    superset: z.boolean().default(false),
    /** For a superset: rest after the whole round. Otherwise: rest after each set. */
    restSeconds: z.number().int().nonnegative().optional(),
    exercises: z.array(programExerciseSchema).min(1),
  })
  .strict()
  .superRefine((block, ctx) => {
    if (!block.superset) return;
    if (block.exercises.length < 2) {
      ctx.addIssue({ code: 'custom', message: 'a superset needs at least two exercises' });
    }
    if (block.restSeconds == null) {
      ctx.addIssue({ code: 'custom', message: 'a superset needs `restSeconds` on the block' });
    }
    block.exercises.forEach((exercise, index) => {
      if (exercise.restSeconds != null) {
        ctx.addIssue({
          code: 'custom',
          path: ['exercises', index, 'restSeconds'],
          message: 'superset members take no rest of their own — put it on the block',
        });
      }
    });
  });

export const programDaySchema = z
  .object({
    weekday: weekdaySchema,
    dayType: dayTypeSchema,
    title: z.string().min(1),
    focus: z.string(),
    blocks: z.array(programBlockSchema).min(1),
  })
  .strict();

export const programWeekSchema = z
  .object({
    phase: weekPhaseSchema,
    /** Consecutive weeks sharing this entry; `{n}` in the title becomes 1..repeat. */
    repeat: z.number().int().positive().optional(),
    title: z.string().min(1),
    focus: z.string(),
    guidance: z.array(z.string()).default([]),
    /** Caps on working sets. null = as prescribed. */
    setCap: z
      .object({
        main: z.number().int().positive().nullable().default(null),
        other: z.number().int().positive().nullable().default(null),
      })
      .strict()
      .default({}),
    /** Replaces every exercise's RIR target that week; null keeps each exercise's own. */
    rir: rirRange.nullable().default(null),
    /** Whether ramp sets are offered that week. */
    rampSets: z.boolean().default(true),
  })
  .strict();

export const programDefinitionSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    shortName: z.string().min(1),
    description: z.string(),
    /**
     * Prefixed onto every day and prescription id. Required: stored sessions find
     * their day by id, so two programs minting the same `w1-upperA` would read each
     * other's history.
     */
    idPrefix: z.string().min(1),
    /** Optional fixed start (yyyy-MM-dd) used when a plan is created, if it is not in the past. */
    startDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be yyyy-MM-dd')
      .optional(),
    timing: z
      .object({
        secondsPerRep: z.number().positive().optional(),
        transitionSeconds: z.number().nonnegative().optional(),
        intraSupersetSeconds: z.number().nonnegative().optional(),
      })
      .strict()
      .default({}),
    /** Named load jumps per unit — real plate and stack steps, never a conversion. */
    loadSteps: z
      .object({
        kg: z.record(loadStepNameSchema, z.number().positive()),
        lb: z.record(loadStepNameSchema, z.number().positive()),
      })
      .strict(),
    /** In-app warm-up checklist. Empty when the general warm-up happens before the gym. */
    warmUp: z
      .array(
        z
          .object({
            id: z.string().min(1),
            label: z.string().min(1),
            exerciseId: z.string().min(1).optional(),
          })
          .strict(),
      )
      .default([]),
    /** Exercises summarised at the top of the Progress screen, in this order. */
    keyLifts: z.array(z.string().min(1)).default([]),
    days: z.array(programDaySchema).min(1),
    weeks: z.array(programWeekSchema).min(1),
  })
  .strict()
  .superRefine((program, ctx) => {
    for (const unit of ['kg', 'lb'] as const) {
      program.days.forEach((day, d) =>
        day.blocks.forEach((block, b) =>
          block.exercises.forEach((exercise, e) => {
            if (exercise.loadStep != null && program.loadSteps[unit][exercise.loadStep] == null) {
              ctx.addIssue({
                code: 'custom',
                path: ['days', d, 'blocks', b, 'exercises', e, 'loadStep'],
                message: `load step "${exercise.loadStep}" has no ${unit} value in loadSteps`,
              });
            }
          }),
        ),
      );
    }
    const weekCount = program.weeks.reduce((sum, week) => sum + (week.repeat ?? 1), 0);
    program.days.forEach((day, d) =>
      day.blocks.forEach((block, b) =>
        block.exercises.forEach((exercise, e) => {
          const late = exercise.dropSet?.weeks.filter((w) => w > weekCount) ?? [];
          if (late.length > 0) {
            ctx.addIssue({
              code: 'custom',
              path: ['days', d, 'blocks', b, 'exercises', e, 'dropSet', 'weeks'],
              message: `drop-set weeks ${late.join(', ')} are beyond the ${weekCount}-week schedule`,
            });
          }
        }),
      ),
    );
    const dayTypes = program.days.map((d) => d.dayType);
    if (new Set(dayTypes).size !== dayTypes.length) {
      ctx.addIssue({ code: 'custom', path: ['days'], message: 'each dayType may appear once' });
    }
  });

export type ProgramDefinitionJson = z.infer<typeof programDefinitionSchema>;
export type ProgramBlockJson = z.infer<typeof programBlockSchema>;
export type ProgramExerciseJson = z.infer<typeof programExerciseSchema>;
export type ProgramWeekJson = z.infer<typeof programWeekSchema>;
export type ProgramDropSetJson = z.infer<typeof programDropSetSchema>;
export type ProgramIntervalsJson = z.infer<typeof programIntervalsSchema>;
