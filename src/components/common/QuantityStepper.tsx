import React, { useEffect, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';

export interface QuantityStepperProps {
  value: number;
  onChange: (nextValue: number) => void;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  ariaLabel?: string;
  unit?: string;
  disabled?: boolean;
  minChars?: number;
  size?: 'sm' | 'md';
  id?: string;
}

/**
 * Pure clamping helper for direct numeric entry and blur validation.
 */
export function clampStepperValue(raw: number, fallback: number, min: number, max: number): number {
  const num = Number.isFinite(raw) ? raw : fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Pure single-step increment/decrement helper preventing out-of-range values and double steps.
 */
export function stepStepperValue(current: number, direction: -1 | 1, min: number, max: number, step = 1): number {
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  return clampStepperValue(current + direction * safeStep, current, min, max);
}

/**
 * Accessible, non-overlapping numeric stepper:  [ − ]  12  [ + ]
 *
 * Root-cause fix for hidden/obscured numbers inside narrow `<input type="number">` controls:
 * - Never relies on native browser spin buttons (which collide with 1rem global input padding).
 * - Uses `flex-shrink: 0` buttons flanking an isolated centered `tabular-nums` input with guaranteed `min-width`.
 * - Works identically across desktop and mobile viewports with zero layout shift.
 */
export const QuantityStepper: React.FC<QuantityStepperProps> = ({
  value,
  onChange,
  min = 0,
  max = 100000,
  step = 1,
  label,
  ariaLabel,
  unit,
  disabled = false,
  minChars,
  size = 'sm',
  id,
}) => {
  const safeValue = clampStepperValue(value, min, min, max);
  const [draft, setDraft] = useState<string>(String(safeValue));
  const lastStepTimestampRef = useRef<number>(0);

  useEffect(() => {
    setDraft(String(safeValue));
  }, [safeValue]);

  const computedMinChars = Math.max(
    3,
    minChars ?? Math.max(String(max).length, String(safeValue).length) + 1
  );
  const atMin = disabled || safeValue <= min;
  const atMax = disabled || safeValue >= max;

  const triggerStep = (direction: -1 | 1) => {
    if (disabled) return;
    const now = Date.now();
    // Guard against accidental double-fire from rapid touch/click synthesis within 40ms
    if (now - lastStepTimestampRef.current < 40) return;
    lastStepTimestampRef.current = now;
    const next = stepStepperValue(safeValue, direction, min, max, step);
    if (next !== safeValue) {
      setDraft(String(next));
      onChange(next);
    }
  };

  const commitDraft = (rawText: string) => {
    const cleaned = rawText.trim();
    if (!cleaned || cleaned === '-') {
      setDraft(String(safeValue));
      return;
    }
    const parsed = Number(cleaned);
    const clamped = clampStepperValue(parsed, safeValue, min, max);
    setDraft(String(clamped));
    if (clamped !== safeValue) {
      onChange(clamped);
    }
  };

  const accessibleName = ariaLabel || label || 'Quantity';

  return (
    <div className={`viyaan-qty-stepper-wrap ${size === 'md' ? 'viyaan-qty-stepper-md' : 'viyaan-qty-stepper-sm'}`}>
      {label && (
        <label htmlFor={id} className="viyaan-qty-stepper-label">
          {label}
        </label>
      )}
      <div className="viyaan-qty-stepper" role="group" aria-label={accessibleName}>
        <button
          type="button"
          className="viyaan-qty-stepper-btn"
          onClick={() => triggerStep(-1)}
          disabled={atMin}
          aria-label={`Decrease ${accessibleName}`}
          title={`Decrease ${accessibleName}`}
        >
          <Minus size={size === 'md' ? 15 : 13} />
        </button>

        <input
          id={id}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          className="viyaan-qty-stepper-input"
          aria-label={accessibleName}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={safeValue}
          role="spinbutton"
          disabled={disabled}
          value={draft}
          style={{ minWidth: `calc(${computedMinChars}ch + 0.9rem)` }}
          onChange={e => {
            const raw = e.target.value;
            if (!/^-?\d*$/.test(raw)) return;
            setDraft(raw);
            if (raw !== '' && raw !== '-') {
              const parsed = Number(raw);
              if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
                onChange(Math.round(parsed));
              }
            }
          }}
          onBlur={e => commitDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              triggerStep(1);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              triggerStep(-1);
            } else if (e.key === 'Enter') {
              commitDraft(draft);
            }
          }}
        />

        {unit && <span className="viyaan-qty-stepper-unit">{unit}</span>}

        <button
          type="button"
          className="viyaan-qty-stepper-btn"
          onClick={() => triggerStep(1)}
          disabled={atMax}
          aria-label={`Increase ${accessibleName}`}
          title={`Increase ${accessibleName}`}
        >
          <Plus size={size === 'md' ? 15 : 13} />
        </button>
      </div>
    </div>
  );
};
