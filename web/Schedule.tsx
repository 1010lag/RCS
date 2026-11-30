import { useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Plus,
  CalendarDays,
  Search,
  Check,
  X,
} from "lucide-react";
import type { Shift, ShiftType } from "../shared/types";
import { statusLabels } from "../shared/types";
import { GRINDER_CLEANING_LABEL, isGrinderCleaningDay } from "../shared/grinder-cleaning";
import { Empty } from "./App";
import { api } from "./api";
import "./schedule-fill.css";
import {
  addDays,
  weekStart,
  monthGridRange,
  moveMonth,
  label,
  plural,
} from "./dates";
type Props = {
  shifts: Shift[];
  mine: Shift[];
  team: { id: string; name: string; avatar_url?: string | null }[];
  anchor: string;
  setAnchor: (s: string) => void;
  today: string;
  admin: boolean;
  types: ShiftType[];
  offline: boolean;
  onChanged: () => Promise<void>;
  report: (message: string) => void;
  open: (s: Shift) => void;
  create: (date: string, userId?: string) => void;
  compact?: boolean;
};
type PendingAssignment = {
  date: string; user_id: string; user_name: string;
  type_id: string; type_version: number; type_name: string;
  start_time: string; end_time: string;
};
export function Schedule({
  shifts,
  mine,
  team,
  anchor,
  setAnchor,
  today,
  admin,
  types,
  offline,
  onChanged,
  report,
  open,
  create,
  compact,
}: Props) {
  const [mode, setMode] = useState<"day" | "week" | "month">(() =>
      window.innerWidth <= 680 ? "day" : "week",
    ),
    [onlyMine, setOnlyMine] = useState(false),
    [search, setSearch] = useState(""),
    [filling, setFilling] = useState(false),
    [typeId, setTypeId] = useState(""),
    [pending, setPending] = useState<PendingAssignment[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const submitting = useRef(false), attempt = useRef<{ payload: string; key: string } | null>(null);
  const activeTypes = types.filter(type => type.active);
  const selectedType = activeTypes.find(type => type.id === typeId) ?? activeTypes[0];
  const occupied = (date: string, userId: string) => shifts.some(shift => shift.date === date && shift.user_id === userId && shift.status !== "cancelled");
  const conflicting = pending.filter(item => occupied(item.date, item.user_id));
  function toggleAssignment(date: string, person: { id: string; name: string }) {
    if (submitting.current || offline) return;
    const selected = pending.some(item => item.date === date && item.user_id === person.id);
    if (selected) {
      setPending(items => items.filter(item => item.date !== date || item.user_id !== person.id));
      setError("");
      return;
    }
    if (!selectedType || pending.length >= 50 || occupied(date, person.id)) return;
    setPending(items => [...items, {
      date, user_id: person.id, user_name: person.name,
      type_id: selectedType.id, type_version: selectedType.version, type_name: selectedType.name,
      start_time: selectedType.start_time.slice(0, 5), end_time: selectedType.end_time.slice(0, 5),
    }]);
    setError("");
  }
  function clearSelection() {
    if (submitting.current) return;
    setPending([]); setError(""); attempt.current = null;
  }
  async function saveAssignments() {
    if (submitting.current || offline || !pending.length || conflicting.length) return;
    const assignments = [...pending]
      .sort((a, b) => `${a.date}:${a.user_id}`.localeCompare(`${b.date}:${b.user_id}`))
      .map(({ date, user_id, type_id, type_version }) => ({ date, user_id, type_id, type_version }));
    const payload = { date: assignments[0].date, assignments, status: "confirmed" };
    const serialized = JSON.stringify(payload);
    if (attempt.current?.payload !== serialized) attempt.current = { payload: serialized, key: crypto.randomUUID() };
    submitting.current = true; setBusy(true); setError("");
    let saved = false;
    try {
      await api("/shifts/batch", "POST", payload, attempt.current.key);
      saved = true; setPending([]); attempt.current = null; report("Смены назначены");
      await onChanged();
    } catch (e: any) {
      setError(saved ? "Смены сохранены, но график не обновился. Обновите страницу." : e.message ?? "Не удалось назначить смены. Выбор сохранён, повторите попытку.");
    } finally { submitting.current = false; setBusy(false); }
  }
  const start = weekStart(anchor),
    days = Array.from({ length: 7 }, (_, i) => addDays(start, i)),
    mineIds = new Set(mine.map((s) => s.id));
  const source = (
    onlyMine ? shifts.filter((s) => mineIds.has(s.id)) : shifts
  ).filter((s) => s.status !== "cancelled" && (!s.user_id || team.some((u) => u.id === s.user_id)));
  const staff = team.filter(
    (u) =>
      (!onlyMine || source.some((s) => s.user_id === u.id)) &&
      u.name.toLowerCase().includes(search.toLowerCase()),
  );
  const visibleDays = mode === "day" ? [anchor] : days;
  const [monthFrom, monthTo] = monthGridRange(anchor),
    monthDays = Array.from({ length: Math.round((Date.parse(monthTo) - Date.parse(monthFrom)) / 86400000) + 1 }, (_, index) => addDays(monthFrom, index));
  const dateTitle =
    mode === "month"
      ? label(anchor, { month: "long", year: "numeric" })
      : mode === "day"
        ? label(anchor, { day: "numeric", month: "long", year: "numeric" })
        : `${label(start)} — ${label(days[6], { day: "numeric", month: "long", year: "numeric" })}`;
  function move(n: number) {
    setAnchor(
      mode === "month"
        ? moveMonth(anchor, n)
        : addDays(anchor, n * (mode === "week" ? 7 : 1)),
    );
  }
  function chip(s: Shift) {
    const owner = s.user_name ?? "Не назначена";
    const shortTime = (time: string) => (time.endsWith(":00") ? time.slice(0, -3) : time).replace(/^0/, "");
    return (
      <button
        key={s.id}
        aria-label={`${s.user_name ?? "Не назначена"}, ${s.start_time}–${s.end_time}, ${s.type_name}, ${statusLabels[s.status]}`}
        onClick={() => open(s)}
        className={`shift-chip ${s.exchange_id ? "exchange" : s.type_name.toLowerCase().includes("закрыт") ? "closing" : ""}`}
      >
        <span className="chip-time">
          <span className="chip-time-full">{s.start_time}–{s.end_time}</span>
          {mode === "month" && <span className="chip-time-compact" aria-hidden="true">{shortTime(s.start_time)}–<wbr />{shortTime(s.end_time)}</span>}
        </span>
        <span className="chip-type">
          {s.type_name}
          {s.exchange_id && <i />}
        </span>
        {!s.user_id && <span className="chip-status">Не назначена</span>}
        {mode === "month" && <span className="chip-owner" title={owner}>{owner}</span>}
      </button>
    );
  }
  return (
    <section className="panel schedule-panel">
      <div className="schedule-heading">
        <div className="section-title">
          <h2>
            {compact ? "График команды" : "Расписание"}
            {compact && <span className="count-label">Неделя</span>}
          </h2>
          <div className="segmented">
            {(["day", "week", "month"] as const).map((m) => (
              <button
                key={m}
                className={mode === m ? "active" : ""}
                disabled={busy}
                onClick={() => setMode(m)}
              >
                {m === "day" ? "День" : m === "week" ? "Неделя" : "Месяц"}
              </button>
            ))}
          </div>
        </div>
        <div className="schedule-toolbar">
          <div className="calendar-controls">
            <button
              className="icon-btn"
              aria-label="Предыдущий период"
              disabled={busy}
              onClick={() => move(-1)}
            >
              <ChevronLeft size={18} />
            </button>
            <strong>{dateTitle}</strong>
            <button
              className="icon-btn"
              aria-label="Следующий период"
              disabled={busy}
              onClick={() => move(1)}
            >
              <ChevronRight size={18} />
            </button>
            <button className="btn tiny" disabled={busy} onClick={() => setAnchor(today)}>
              Сегодня
            </button>
          </div>
          <div className="inline-actions">
            {admin && <button type="button" className={`btn tiny schedule-fill-toggle ${filling ? "selected" : ""}`}
              disabled={busy || (!filling && (offline || !activeTypes.length))} aria-pressed={filling}
              title={!activeTypes.length ? "Сначала создайте активный тип смены" : undefined}
              onClick={() => {
                if (filling) { clearSelection(); setFilling(false); }
                else { setFilling(true); setError(""); if (mode === "month") setMode("week"); }
              }}>{filling ? "Выйти из заполнения" : "Заполнить график"}</button>}
            {!admin && (
              <button
                className={`btn tiny ${onlyMine ? "selected" : ""}`}
                onClick={() => setOnlyMine(!onlyMine)}
              >
                {onlyMine ? "Мои смены" : "Вся команда"}
              </button>
            )}
            <label className="search-input">
              <Search size={15} />
              <input
                aria-label="Поиск сотрудника"
                placeholder="Сотрудник"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          </div>
        </div>
      </div>
      {admin && filling && <div className="schedule-fill-panel" role="region" aria-label="Заполнение графика">
        <div className="schedule-fill-controls">
          <label className="schedule-fill-type">Тип для новых ячеек
            <select aria-label="Тип смены для заполнения" value={selectedType?.id ?? ""} disabled={busy || offline || !activeTypes.length}
              onChange={event => setTypeId(event.target.value)}>
              {!activeTypes.length && <option value="">Нет активных типов</option>}
              {activeTypes.map(type => <option key={type.id} value={type.id}>{type.name} · {type.start_time.slice(0, 5)}–{type.end_time.slice(0, 5)}</option>)}
            </select>
          </label>
          <span className="schedule-fill-count" aria-live="polite">Выбрано: {pending.length} из 50</span>
          <button type="button" className="btn" disabled={busy || !pending.length} onClick={clearSelection}>Очистить выбор</button>
          <button type="button" className="btn primary" disabled={busy || offline || !pending.length || Boolean(conflicting.length)} onClick={() => void saveAssignments()}>
            {busy ? "Сохраняем…" : `Назначить смены · ${pending.length}`}
          </button>
        </div>
        <p className="schedule-fill-hint">Выберите тип и нажимайте на пустые ячейки. Повторное нажатие снимает выбор. Для других смен смените тип — уже выбранные сохранят свой.</p>
        {mode === "month" && <button type="button" className="btn" disabled={busy} onClick={() => setMode("week")}>Перейти к заполнению недели</button>}
        {offline && <p className="error" role="alert">Для назначения смен подключитесь к сети. Выбранные ячейки сохранены.</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {conflicting.length > 0 && <p className="error" role="alert">В выбранных ячейках появились смены. Уберите эти назначения из списка перед сохранением.</p>}
        {pending.length > 0 && <details className="schedule-fill-selection">
          <summary>Выбранные смены · {pending.length}</summary>
          <ul>{pending.map(item => <li key={`${item.date}:${item.user_id}`}>
            <span><strong>{item.user_name}</strong><small>{label(item.date)} · {item.type_name} · {item.start_time}–{item.end_time}</small></span>
            <button type="button" className="icon-btn" disabled={busy} aria-label={`Убрать назначение: ${item.user_name}, ${label(item.date)}`}
              onClick={() => { setPending(items => items.filter(value => value !== item)); setError(""); }}><X size={16} /></button>
          </li>)}</ul>
        </details>}
      </div>}
      {mode === "month" ? (
        <div className="month-calendar" aria-label={dateTitle}>
          <div className="month-weekdays">
            {["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"].map((day, index) => (
              <span key={day}><abbr title={day}>{["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"][index]}</abbr></span>
            ))}
          </div>
          <div className="month-grid">
            {monthDays.map((day, index) => {
              const outside = day.slice(0, 7) !== anchor.slice(0, 7);
              const cleaning = isGrinderCleaningDay(day);
              const dayShifts = source.filter((shift) => shift.date === day && (!search || shift.user_name?.toLowerCase().includes(search.toLowerCase())));
              const openDay = () => { setAnchor(day); setMode("day"); };
              return (
              <div
                key={day}
                data-date={day}
                className={`month-cell ${outside ? "adjacent-month" : "current-month"} ${day === today ? "is-today" : ""} ${cleaning ? "grinder-cleaning-day" : ""}`}
              >
                <div className="month-date-header">
                <button
                  className="month-day"
                  aria-label={label(day, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
                  aria-current={day === today ? "date" : undefined}
                  onClick={openDay}
                >
                  <span className="month-day-number">{Number(day.slice(-2))}</span>
                  {(index === 0 || day.endsWith("-01")) && <span className="month-day-month">{label(day, { month: "short" })}</span>}
                </button>
                {admin && !outside && (
                  <button className="month-add" disabled={offline || busy} aria-label={`Добавить смену ${label(day)}`} onClick={() => create(day)}><Plus size={15} /></button>
                )}
                </div>
                {cleaning && <small className="grinder-cleaning-label">{GRINDER_CLEANING_LABEL}</small>}
                <div className="month-events">
                {dayShifts.slice(0, 2).map(chip)}
                {dayShifts.length > 2 && (
                  <button
                    className="month-more"
                    aria-label={`Ещё ${dayShifts.length - 2} смены, ${label(day)}`}
                    onClick={openDay}
                  >
                    Ещё {dayShifts.length - 2}
                  </button>
                )}
                </div>
              </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="table-scroll schedule-scroll">
          <table
            className={`schedule-table ${mode === "day" ? "day-view" : ""}`}
          >
            <thead>
              <tr>
                <th className="person-heading">
                  СОТРУДНИК <span>{staff.length}</span>
                </th>
                {visibleDays.map((day) => (
                  <th key={day} scope="col" data-date={day} className={`${day === today ? "current-day" : ""} ${isGrinderCleaningDay(day) ? "grinder-cleaning-day" : ""}`}>
                    <span>
                      {label(day, { weekday: "short" }).toUpperCase()}
                    </span>
                    <strong>
                      {Number(day.slice(-2))}
                      {day === today && <i />}
                    </strong>
                    {isGrinderCleaningDay(day) && <small className="grinder-cleaning-label">{GRINDER_CLEANING_LABEL}</small>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {staff.map((u) => (
                <tr key={u.id}>
                  <th className="person-cell" scope="row">
                    <div className="person-content">
                    <span>
                      <strong>{u.name}</strong>
                      <small>
                        {
                          source.filter(
                            (s) =>
                              s.user_id === u.id &&
                              visibleDays.includes(s.date),
                          ).length
                        }{" "}
                        {plural(source.filter((s) => s.user_id === u.id && visibleDays.includes(s.date)).length, "смена", "смены", "смен")}
                      </small>
                    </span>
                    </div>
                  </th>
                  {visibleDays.map((day) => {
                    const selected = pending.find(item => item.date === day && item.user_id === u.id);
                    return (
                    <td
                      key={day}
                      className={day === today ? "current-day" : ""}
                    >
                      {source
                        .filter((s) => s.user_id === u.id && s.date === day)
                        .map(chip)}
                      {admin &&
                        !source.some(
                          (s) => s.user_id === u.id && s.date === day,
                        ) && (
                          <button
                            className={filling ? `schedule-pick-cell ${selected ? "selected" : ""}` : "add-cell"}
                            aria-label={`${filling ? "Выбрать ячейку" : "Добавить смену"}: ${u.name}, ${label(day)}`}
                            aria-pressed={filling ? Boolean(selected) : undefined}
                            disabled={busy || offline || (filling && !selected && (!selectedType || pending.length >= 50))}
                            onClick={() => filling ? toggleAssignment(day, u) : create(day, u.id)}
                          >
                            {filling && selected ? <><span className="chip-time">{selected.start_time}–{selected.end_time}</span><span className="chip-type">{selected.type_name}<Check size={13} /></span></> : <Plus size={16} />}
                          </button>
                        )}
                    </td>
                    );
                  })}
                </tr>
              ))}
              {source.some(
                (s) => !s.user_id && visibleDays.includes(s.date),
              ) && (
                <tr>
                  <th className="person-cell" scope="row">
                    <div className="person-content">
                    <span>
                      <strong>Не назначены</strong>
                      <small>Нужен сотрудник</small>
                    </span>
                    </div>
                  </th>
                  {visibleDays.map((day) => (
                    <td key={day}>
                      {source
                        .filter((s) => !s.user_id && s.date === day)
                        .map(chip)}
                    </td>
                  ))}
                </tr>
              )}
            </tbody>
          </table>
          {!staff.length && (
            <Empty
              icon={CalendarDays}
              title="Пока никого нет в графике"
              text="Добавьте сотрудников или измените фильтр."
            />
          )}
        </div>
      )}
      <div className="calendar-legend">
        <span>
          <i className="legend-light" />
          Открытие / другие
        </span>
        <span>
          <i className="legend-dark" />
          Закрытие
        </span>
        <span>
          <i className="legend-red" />
          На бирже
        </span>
        <span className="calendar-zone">Время — Минск, UTC+3</span>
      </div>
    </section>
  );
}
