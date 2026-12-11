import { useState } from 'react';
import { format } from 'date-fns';
import { Save, Trash2 } from 'lucide-react';
import { AVERAGED_FIELDS, inUnit, type BodyCompositionInput } from '@/db/bodyComposition';
import {
  DEFAULT_HEIGHT_CM,
  DERIVED_FIELDS,
  METRICS,
  deriveMetrics,
  unitSuffix,
  type DerivedField,
} from './BodyCompositionMath';
import type { BodyComposition, WeightUnit } from '@/types';

type NumericField = (typeof AVERAGED_FIELDS)[number] | 'heightCm';

type Draft = Record<NumericField, string> & { date: string; notes: string };

const isDerived = (field: string): field is DerivedField =>
  (DERIVED_FIELDS as readonly string[]).includes(field);

export function parseNumber(text: string): number | null {
  const trimmed = text.trim().replace(',', '.');
  if (trimmed === '') return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

const toText = (value: number | null | undefined) => (value == null ? '' : String(value));

/** Fills every derived field the user has not typed into from the current inputs. */
export function applyDerived(draft: Draft, manual: ReadonlySet<DerivedField>, unit: WeightUnit) {
  const derived = deriveMetrics({
    unit,
    weight: parseNumber(draft.weight),
    bodyFatPercent: parseNumber(draft.bodyFatPercent),
    fatMass: manual.has('fatMass') ? parseNumber(draft.fatMass) : null,
    waistCm: parseNumber(draft.waistCm),
    heightCm: parseNumber(draft.heightCm),
  });
  const next = { ...draft };
  for (const field of DERIVED_FIELDS) {
    if (!manual.has(field)) next[field] = toText(derived[field]);
  }
  return next;
}

function initialState(entry: BodyComposition | undefined, unit: WeightUnit) {
  const source = entry ? inUnit(entry, unit) : undefined;
  const draft = {
    date: source?.date ?? format(new Date(), 'yyyy-MM-dd'),
    notes: source?.notes ?? '',
    heightCm: toText(source?.heightCm ?? DEFAULT_HEIGHT_CM),
  } as Draft;
  for (const field of AVERAGED_FIELDS) draft[field] = toText(source?.[field]);
  // A stored derived value that differs from what the inputs give was typed by
  // hand (or came from a scale) — keep it rather than silently recomputing.
  const auto = applyDerived(draft, new Set(), unit);
  const manual = new Set<DerivedField>(
    DERIVED_FIELDS.filter((f) => draft[f] !== '' && draft[f] !== auto[f]),
  );
  return { draft: applyDerived(draft, manual, unit), manual };
}

/** Add or edit one measurement. Values are entered in the settings unit. */
export function BodyCompositionForm({
  entry,
  unit,
  onSave,
  onDelete,
}: {
  /** The measurement being edited; omitted to add a new one. */
  entry?: BodyComposition;
  unit: WeightUnit;
  onSave: (input: BodyCompositionInput) => void | Promise<void>;
  onDelete?: () => void;
}) {
  const [state, setState] = useState(() => initialState(entry, unit));
  const [error, setError] = useState<string | null>(null);
  const { draft, manual } = state;

  const setField = (field: NumericField, text: string) => {
    const nextManual = new Set(manual);
    if (isDerived(field)) {
      // Clearing a derived field hands it back to the calculation.
      if (text.trim() === '') nextManual.delete(field);
      else nextManual.add(field);
    }
    setState({
      draft: applyDerived({ ...draft, [field]: text }, nextManual, unit),
      manual: nextManual,
    });
  };

  const submit = async () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) {
      setError('Pick a date.');
      return;
    }
    const input: BodyCompositionInput = {
      date: draft.date,
      unit,
      notes: draft.notes.trim(),
      heightCm: parseNumber(draft.heightCm),
      source: entry?.source ?? 'manual',
      healthConnectId: entry?.healthConnectId ?? null,
    };
    for (const field of AVERAGED_FIELDS) input[field] = parseNumber(draft[field]);
    if (AVERAGED_FIELDS.every((f) => input[f] == null)) {
      setError('Enter at least one measurement.');
      return;
    }
    setError(null);
    await onSave(input);
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {entry?.source === 'healthConnect' && (
        <p className="muted tiny">
          Read from Health Connect. A later Health Connect read of the same record replaces these
          values.
        </p>
      )}
      <div className="grid-2">
        <label className="field">
          Date
          <input
            type="date"
            name="date"
            value={draft.date}
            onChange={(e) => setState({ ...state, draft: { ...draft, date: e.target.value } })}
          />
        </label>
        <label className="field">
          Height (cm)
          <input
            type="number"
            inputMode="decimal"
            step="any"
            name="heightCm"
            value={draft.heightCm}
            onChange={(e) => setField('heightCm', e.target.value)}
          />
        </label>
        {METRICS.map((meta) => (
          <label
            key={meta.field}
            className="field"
            style={meta.field === 'waistCm' ? { gridColumn: '1 / -1' } : undefined}
          >
            <span>
              {meta.label}
              {unitSuffix(meta, unit) && ` (${unitSuffix(meta, unit).trim()})`}
              {isDerived(meta.field) && (
                <span className="muted tiny" style={{ fontWeight: 400 }}>
                  {' '}
                  · {manual.has(meta.field) ? 'entered' : 'auto'}
                </span>
              )}
            </span>
            <input
              type="number"
              inputMode="decimal"
              step="any"
              name={meta.field}
              value={draft[meta.field]}
              onChange={(e) => setField(meta.field, e.target.value)}
            />
          </label>
        ))}
        <label className="field" style={{ gridColumn: '1 / -1' }}>
          Notes
          <textarea
            name="notes"
            value={draft.notes}
            onChange={(e) => setState({ ...state, draft: { ...draft, notes: e.target.value } })}
          />
        </label>
      </div>
      <p className="muted tiny" style={{ margin: '8px 0' }}>
        Fat mass, fat-free weight, BMI and waist-to-height fill in from weight, body fat, waist and
        height. Type over any of them to keep a scale&apos;s own reading; clear it to recalculate.
      </p>
      {error && (
        <p className="tiny" role="alert" style={{ color: 'var(--red)' }}>
          {error}
        </p>
      )}
      <button type="submit" className="btn primary block">
        <Save size={16} /> Save measurement
      </button>
      {onDelete && (
        <button
          type="button"
          className="btn danger block"
          style={{ marginTop: 8 }}
          onClick={() => {
            if (window.confirm('Delete this measurement?')) onDelete();
          }}
        >
          <Trash2 size={16} /> Delete
        </button>
      )}
    </form>
  );
}
