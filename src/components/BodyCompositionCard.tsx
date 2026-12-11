import { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ListOrdered, Plus } from 'lucide-react';
import { ChartCard, LineChart, type Point } from './Charts';
import { Sheet } from './Sheet';
import { BodyCompositionForm } from './BodyCompositionForm';
import {
  METRICS,
  METRIC_BY_FIELD,
  compareWeeks,
  findBaseline,
  formatDelta,
  formatMetric,
  shortDate,
  type WeekComparison,
} from './BodyCompositionMath';
import {
  addBodyComposition,
  deleteBodyComposition,
  inUnit,
  listBodyComposition,
  updateBodyComposition,
  weeklyAverages,
  type AveragedField,
  type BodyCompositionInput,
} from '@/db/bodyComposition';
import type { BodyComposition, BodyCompositionSource, WeightUnit } from '@/types';

const SOURCE_LABEL: Record<BodyCompositionSource, string> = {
  manual: 'Manual',
  healthConnect: 'Health Connect',
  baseline: 'Baseline',
};

const cell: React.CSSProperties = { padding: '5px 4px', textAlign: 'right', whiteSpace: 'nowrap' };
const headCell: React.CSSProperties = { ...cell, fontWeight: 600, color: 'var(--text-dim)' };

/** One week's every recorded metric against the baseline and the week before. */
function WeekTable({ week, unit }: { week: WeekComparison; unit: WeightUnit }) {
  const rows = METRICS.filter((m) => week.metrics[m.field].value != null);
  return (
    <table className="tiny" style={{ width: '100%', borderCollapse: 'collapse' }}>
      <thead>
        <tr>
          <th style={{ ...headCell, textAlign: 'left' }}>Metric</th>
          <th style={headCell}>Avg</th>
          <th style={headCell}>vs base</th>
          <th style={headCell}>vs prev wk</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((meta) => {
          const m = week.metrics[meta.field];
          return (
            <tr key={meta.field} style={{ borderTop: '1px solid var(--border)' }}>
              <td style={{ ...cell, textAlign: 'left', whiteSpace: 'normal' }}>{meta.short}</td>
              <td style={cell}>{formatMetric(m.value, meta, unit)}</td>
              <td style={cell}>{formatDelta(m.vsBaseline, meta)}</td>
              <td style={cell}>{formatDelta(m.vsPrevious, meta)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * Presentational body-composition card: weekly (Mon–Sun) averages vs the 10 Dec
 * baseline and the previous week, a trend chart, and the measurement list. Data
 * comes in as props so it renders in tests without a database.
 */
export function BodyCompositionSummary({
  entries,
  unit,
  onAdd,
  onEdit,
}: {
  entries: BodyComposition[];
  unit: WeightUnit;
  onAdd: () => void;
  onEdit: (entry: BodyComposition) => void;
}) {
  const baseline = useMemo(() => findBaseline(entries), [entries]);
  const weeks = useMemo(
    () => compareWeeks(weeklyAverages(entries, unit), baseline, unit),
    [entries, unit, baseline],
  );
  const charted = METRICS.filter((m) => weeks.some((w) => w.metrics[m.field].value != null));
  const [metric, setMetric] = useState<AveragedField>('weight');
  const [showList, setShowList] = useState(false);
  const active = charted.find((m) => m.field === metric) ?? charted[0];
  const latest = weeks.at(-1);
  const baselineInUnit = baseline ? inUnit(baseline, unit) : undefined;

  const points: Point[] = active
    ? weeks
        .filter((w) => w.metrics[active.field].value != null)
        .map((w) => ({ label: shortDate(w.weekStart), value: w.metrics[active.field].value! }))
    : [];

  return (
    <ChartCard
      id="body-composition"
      title="Body composition"
      subtitle={`Weekly averages (Mon–Sun) · ${unit}`}
    >
      {baselineInUnit && (
        <p className="muted tiny" style={{ marginTop: 0 }}>
          Baseline {shortDate(baselineInUnit.date)}
          {baselineInUnit.source !== 'baseline' && ' (first measurement)'}:{' '}
          {[
            formatMetric(baselineInUnit.weight, METRIC_BY_FIELD.weight, unit),
            formatMetric(baselineInUnit.bodyFatPercent, METRIC_BY_FIELD.bodyFatPercent, unit),
            formatMetric(baselineInUnit.waistCm, METRIC_BY_FIELD.waistCm, unit),
          ]
            .filter((t) => t !== '—')
            .join(' · ')}
        </p>
      )}

      {latest ? (
        <>
          <div className="card-title" style={{ marginBottom: 4 }}>
            <strong style={{ fontSize: '0.9rem' }}>
              Week {shortDate(latest.weekStart)}–{shortDate(latest.weekEnd)}
            </strong>
            <span className="pill">
              {latest.count} measurement{latest.count === 1 ? '' : 's'}
            </span>
          </div>
          <WeekTable week={latest} unit={unit} />
          {latest.previousWeekStart == null && (
            <p className="muted tiny" style={{ margin: '4px 0 0' }}>
              No measurement the week before, so no week-on-week change.
            </p>
          )}

          {active && (
            <>
              <div
                className="chips"
                style={{ marginTop: 12 }}
                role="group"
                aria-label="Chart metric"
              >
                {charted.map((m) => (
                  <button
                    key={m.field}
                    type="button"
                    className={`chip${m.field === active.field ? ' on' : ''}`}
                    aria-pressed={m.field === active.field}
                    onClick={() => setMetric(m.field)}
                  >
                    {m.short}
                  </button>
                ))}
              </div>
              <LineChart
                points={points}
                suffix={active.mass ? '' : active.suffix.trim()}
                emptyMessage="No weekly averages yet."
              />
              {weeks.length > 1 && (
                <table className="tiny" style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      <th style={{ ...headCell, textAlign: 'left' }}>Week</th>
                      <th style={headCell}>{active.short}</th>
                      <th style={headCell}>vs base</th>
                      <th style={headCell}>vs prev wk</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...weeks]
                      .reverse()
                      .filter((w) => w.metrics[active.field].value != null)
                      .map((w) => {
                        const m = w.metrics[active.field];
                        return (
                          <tr key={w.weekStart} style={{ borderTop: '1px solid var(--border)' }}>
                            <td style={{ ...cell, textAlign: 'left' }}>
                              {shortDate(w.weekStart)} ({w.count})
                            </td>
                            <td style={cell}>{formatMetric(m.value, active, unit)}</td>
                            <td style={cell}>{formatDelta(m.vsBaseline, active)}</td>
                            <td style={cell}>{formatDelta(m.vsPrevious, active)}</td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              )}
            </>
          )}
        </>
      ) : (
        <p className="muted tiny">Add a measurement to start your weekly averages.</p>
      )}

      <div className="row tight" style={{ marginTop: 12 }}>
        <button type="button" className="btn primary small" onClick={onAdd}>
          <Plus size={14} /> Add measurement
        </button>
        {entries.length > 0 && (
          <button
            type="button"
            className="btn ghost small"
            aria-expanded={showList}
            onClick={() => setShowList(!showList)}
          >
            <ListOrdered size={14} /> {showList ? 'Hide' : 'Show'} measurements ({entries.length})
          </button>
        )}
      </div>

      {showList && (
        <div className="card flush" style={{ marginTop: 10 }}>
          {[...entries].reverse().map((entry) => {
            const e = inUnit(entry, unit);
            const summary = METRICS.filter((m) => e[m.field] != null)
              .slice(0, 3)
              .map((m) => formatMetric(e[m.field], m, unit))
              .join(' · ');
            return (
              <button
                key={entry.id}
                type="button"
                className="list-item"
                aria-label={`Edit measurement of ${e.date}`}
                onClick={() => onEdit(entry)}
              >
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600 }}>{e.date}</div>
                  <div className="muted tiny">{summary || 'No metrics'}</div>
                </div>
                {entry.source !== 'manual' && (
                  <span className={`pill${entry.source === 'baseline' ? ' accent' : ''}`}>
                    {SOURCE_LABEL[entry.source]}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </ChartCard>
  );
}

type Editing = { mode: 'add' } | { mode: 'edit'; entry: BodyComposition } | null;

/** The Progress-screen card, wired to the body-composition table. */
export function BodyCompositionCard({ unit }: { unit: WeightUnit }) {
  const entries = useLiveQuery(listBodyComposition, []);
  const [editing, setEditing] = useState<Editing>(null);

  if (!entries) return null;

  const close = () => setEditing(null);
  const save = async (input: BodyCompositionInput) => {
    if (editing?.mode === 'edit') await updateBodyComposition(editing.entry.id, input);
    else await addBodyComposition(input);
    close();
  };

  return (
    <>
      <BodyCompositionSummary
        entries={entries}
        unit={unit}
        onAdd={() => setEditing({ mode: 'add' })}
        onEdit={(entry) => setEditing({ mode: 'edit', entry })}
      />
      <Sheet
        open={editing != null}
        title={editing?.mode === 'edit' ? 'Edit measurement' : 'Add measurement'}
        onClose={close}
      >
        {editing && (
          <BodyCompositionForm
            key={editing.mode === 'edit' ? editing.entry.id : 'new'}
            entry={editing.mode === 'edit' ? editing.entry : undefined}
            unit={unit}
            onSave={save}
            onDelete={
              editing.mode === 'edit'
                ? () => {
                    void deleteBodyComposition(editing.entry.id).then(close);
                  }
                : undefined
            }
          />
        )}
      </Sheet>
    </>
  );
}
