import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BodyCompositionForm } from './BodyCompositionForm';
import { BodyCompositionCard, BodyCompositionSummary } from './BodyCompositionCard';
import { db } from '@/db/db';
import {
  BODY_COMPOSITION_BASELINE_ID,
  addBodyComposition,
  ensureBodyCompositionBaseline,
  listBodyComposition,
  type BodyCompositionInput,
} from '@/db/bodyComposition';
import type { BodyComposition } from '@/types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

/** Sets a controlled input's value the way React listens for it. */
function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = Object.getPrototypeOf(input) as object;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const field = (name: string, scope: ParentNode = host) =>
  scope.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

const settle = () => act(async () => new Promise((r) => setTimeout(r, 30)));

describe('BodyCompositionForm', () => {
  it('auto-fills derived fields, keeps typed overrides, and saves in the settings unit', async () => {
    const onSave = vi.fn<(input: BodyCompositionInput) => void>();
    await act(async () => root.render(<BodyCompositionForm unit="lb" onSave={onSave} />));

    expect(host.textContent).toContain('Abdominal circumference (at the belly button)');
    expect(field('heightCm').value).toBe('200');

    await act(async () => type(field('date'), '2026-12-17'));
    await act(async () => type(field('weight'), '200.4'));
    await act(async () => type(field('bodyFatPercent'), '16.1'));
    await act(async () => type(field('waistCm'), '93'));
    expect(field('fatMass').value).toBe('32.3');
    expect(field('fatFreeMass').value).toBe('168.1');
    expect(field('bmi').value).toBe('22.7');
    expect(field('waistToHeight').value).toBe('0.465');

    // A scale's own fat mass wins and flows into fat-free weight.
    await act(async () => type(field('fatMass'), '32.2'));
    await act(async () => type(field('weight'), '200.5'));
    expect(field('fatMass').value).toBe('32.2');
    expect(field('fatFreeMass').value).toBe('168.3');
    // Clearing it hands it back to the calculation.
    await act(async () => type(field('fatMass'), ''));
    expect(field('fatMass').value).toBe('32.3');

    await act(async () => host.querySelector('form')!.requestSubmit());
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      date: '2026-12-17',
      unit: 'lb',
      weight: 200.5,
      bodyFatPercent: 16.1,
      fatMass: 32.3,
      waistCm: 93,
      heightCm: 200,
      source: 'manual',
    });
  });

  it('refuses an entry without any measurement', async () => {
    const onSave = vi.fn();
    await act(async () => root.render(<BodyCompositionForm unit="kg" onSave={onSave} />));
    await act(async () => host.querySelector('form')!.requestSubmit());
    expect(onSave).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('at least one');
  });

  it('edits an lb entry in kg, keeps its source and its stored scale readings', async () => {
    const entry = {
      id: 'x',
      date: '2026-12-18',
      unit: 'lb',
      weight: 200.4,
      bodyFatPercent: 16.1,
      fatMass: 32.2, // scale's reading, not 32.3
      source: 'healthConnect',
      healthConnectId: 'hc-1',
    } as BodyComposition;
    const onSave = vi.fn<(input: BodyCompositionInput) => void>();
    await act(async () =>
      root.render(<BodyCompositionForm entry={entry} unit="kg" onSave={onSave} />),
    );
    expect(host.textContent).toContain('Health Connect');
    expect(field('weight').value).toBe('90.9');
    expect(field('fatMass').value).toBe('14.6');
    await act(async () => host.querySelector('form')!.requestSubmit());
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      unit: 'kg',
      weight: 90.9,
      fatMass: 14.6,
      source: 'healthConnect',
      healthConnectId: 'hc-1',
    });
  });
});

describe('BodyCompositionSummary', () => {
  it('shows an empty state with no entries', async () => {
    await act(async () =>
      root.render(
        <BodyCompositionSummary entries={[]} unit="lb" onAdd={vi.fn()} onEdit={vi.fn()} />,
      ),
    );
    expect(host.textContent).toContain('Add a measurement to start');
  });
});

describe('BodyCompositionCard', () => {
  beforeEach(async () => {
    await Promise.all([db.bodyComposition.clear(), db.meta.clear()]);
  });

  it('shows the baseline, weekly averages with deltas, and adds/edits/deletes entries', async () => {
    await ensureBodyCompositionBaseline('lb');
    await addBodyComposition({ date: '2026-12-14', unit: 'lb', weight: 200, waistCm: 92 });
    await addBodyComposition({ date: '2026-12-16', unit: 'lb', weight: 199 });

    await act(async () => root.render(<BodyCompositionCard unit="lb" />));
    await settle();

    expect(host.textContent).toContain('Baseline 10/12: 200.4 lb · 16.1% · 93.0 cm');
    expect(host.textContent).toContain('Week 14/12–20/12');
    expect(host.textContent).toContain('2 measurements');
    // weight 199.5 avg: −0.9 vs baseline and vs the baseline's week
    expect(host.textContent).toContain('199.5 lb');
    expect(host.textContent).toContain('−0.9');
    // waist 92 vs 93
    expect(host.textContent).toContain('−1.0');
    expect(host.querySelector('svg.chart')).not.toBeNull();

    // Add through the sheet.
    const addButton = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Add measurement'),
    )!;
    await act(async () => addButton.click());
    const sheet = document.querySelector<HTMLElement>('.sheet')!;
    await act(async () => type(field('date', sheet), '2026-12-21'));
    await act(async () => type(field('weight', sheet), '198'));
    await act(async () => sheet.querySelector('form')!.requestSubmit());
    await settle();
    expect(document.querySelector('.sheet')).toBeNull();
    expect((await listBodyComposition()).map((e) => e.date)).toEqual([
      '2026-12-10',
      '2026-12-14',
      '2026-12-16',
      '2026-12-21',
    ]);
    expect(host.textContent).toContain('Week 21/12–27/12');

    // Open the list, edit the baseline row, then delete it.
    const listToggle = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show measurements'),
    )!;
    await act(async () => listToggle.click());
    expect(host.textContent).toContain('Baseline');
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="Edit measurement of 2026-12-10"]')!
        .click(),
    );
    const editSheet = document.querySelector<HTMLElement>('.sheet')!;
    expect(field('weight', editSheet).value).toBe('200.4');
    // The baseline's stored fat mass (32.2) differs from 200.4 × 16.1% — kept as entered.
    expect(field('fatMass', editSheet).value).toBe('32.2');
    await act(async () => type(field('notes', editSheet), 'checked'));
    await act(async () => editSheet.querySelector('form')!.requestSubmit());
    await settle();
    const edited = (await listBodyComposition())[0]!;
    expect(edited.id).toBe(BODY_COMPOSITION_BASELINE_ID);
    expect(edited.notes).toBe('checked');
    expect(edited.source).toBe('baseline');

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="Edit measurement of 2026-12-21"]')!
        .click(),
    );
    const deleteButton = [...document.querySelectorAll<HTMLButtonElement>('.sheet button')].find(
      (b) => b.textContent?.includes('Delete'),
    )!;
    await act(async () => deleteButton.click());
    await settle();
    expect((await listBodyComposition()).map((e) => e.date)).not.toContain('2026-12-21');
    vi.restoreAllMocks();
  });

  it('displays lb entries in kg when the settings unit is kg', async () => {
    await ensureBodyCompositionBaseline('lb');
    await act(async () => root.render(<BodyCompositionCard unit="kg" />));
    await settle();
    expect(host.textContent).toContain('90.9 kg');
  });
});
