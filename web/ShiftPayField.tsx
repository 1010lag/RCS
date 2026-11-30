import type { PayType, ShiftType, User } from "../shared/types";
import { Field } from "./App";
import { currency, hours } from "./dates";

export function ShiftPayField({ employee, type, value, onChange, minutes, payType, fallbackRate, ready = true, adjustmentMinutes = 0, adjustmentAmount = 0 }: {
  employee?: User; type?: ShiftType; value: string; onChange: (value: string) => void;
  minutes: number; payType?: PayType; fallbackRate?: string; ready?: boolean; adjustmentMinutes?: number; adjustmentAmount?: number;
}) {
  if (!ready) return <p className="muted small">Настройка особой ставки появится после загрузки модели оплаты.</p>;
  const model = payType ?? (employee?.rate != null ? employee.pay_type : type?.pay_type ?? "hourly");
  const ordinaryRate = employee?.rate ?? fallbackRate ?? (type?.pay_type === "shift" ? type.rate : null);
  const rate = value || ordinaryRate;
  const totalMinutes = Math.max(0, minutes + adjustmentMinutes);
  const expected = rate && (Number(rate) > 0 || model === "shift" && Number(rate) === 0) && minutes > 0
    ? (model === "shift" ? Number(rate) : Math.round(totalMinutes * Math.round(Number(rate) * 100) / 60) / 100) + adjustmentAmount
    : null;
  return <>
    <Field label={`Особая ставка на эту смену, Br/${model === "hourly" ? "час" : "смену"}`}
      hint="Для тяжёлого дня укажите повышенную ставку. Она действует только на эту смену. Оставьте поле пустым, чтобы использовать обычную ставку сотрудника.">
      <input name="rate_override" type="number" inputMode="decimal" min={model === "hourly" ? "0.01" : "0"} step="0.01" value={value}
        onChange={event => onChange(event.target.value)} placeholder={ordinaryRate ? `Обычная: ${currency(ordinaryRate)}` : "Обычная ставка"} />
    </Field>
    {expected !== null && <p className="shift-pay-preview muted small" aria-live="polite">
      {model === "hourly" ? `${hours(totalMinutes)} ч × ${currency(rate!)} / час` : `${currency(rate!)} / смену`}
      <strong>Итого: {currency(String(expected))}</strong>
    </p>}
  </>;
}
