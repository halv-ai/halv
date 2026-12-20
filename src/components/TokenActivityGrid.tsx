import type React from "react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { getLocaleDefinition } from "../i18n/config";
import { formatNumber, useLocale, useT } from "../i18n/runtime";
import {
  activityMonthName,
  activityWeekdayName,
  buildActivityGrid,
  formatActivityDate,
  type ActivityCell,
  type ActivityDay,
} from "../tokenActivity";

type TokenActivityGridProps = {
  title: string;
  days: ActivityDay[];
  formatValue: (value: number) => string;
  /** The translated total line, for example "{amount} in the last year". */
  formatTotal?: (formattedTotal: string) => string;
  /** Controls next to the title, for example a unit switch. */
  controls?: React.ReactNode;
  now?: Date;
};

const WEEK_COUNT = 53;
const GRID_GAP_PX = 3;
// Monday, Wednesday and Friday get a label; the grid starts on Sunday.
const LABELED_DAYS: ReadonlySet<number> = new Set([1, 3, 5]);
const DAY_COUNT = 7;
const LEGEND_INTENSITIES = [0.2, 0.4, 0.6, 0.8, 1] as const;
const GRID_TEMPLATE_COLUMNS = `repeat(${WEEK_COUNT}, minmax(0, 1fr))`;

type TooltipState = {
  anchorLeft: number;
  label: string;
  left: number;
  top: number;
};

export function TokenActivityGrid({
  title,
  days,
  formatValue,
  formatTotal,
  controls = null,
  now,
}: TokenActivityGridProps) {
  const t = useT();
  const { intlLocale } = getLocaleDefinition(useLocale());
  const [defaultNow] = useState(() => new Date());
  const [cellSize, setCellSize] = useState<number | null>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const cellsGridRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const referenceNow = now ?? defaultNow;
  const grid = useMemo(
    () => buildActivityGrid(days, referenceNow),
    [days, referenceNow],
  );
  const datedCells = grid.weeks
    .flat()
    .filter((cell) => cell.date !== null);
  const firstDateKey = datedCells[0]?.date;
  const lastDateKey = datedCells[datedCells.length - 1]?.date;
  const firstDate = firstDateKey
    ? formatActivityDate(firstDateKey, intlLocale)
    : t("no recorded date");
  const lastDate = lastDateKey
    ? formatActivityDate(lastDateKey, intlLocale)
    : t("no recorded date");
  const dayLabels = Array.from({ length: DAY_COUNT }, (_, dayIndex) =>
    LABELED_DAYS.has(dayIndex) ? activityWeekdayName(dayIndex, intlLocale) : "",
  );

  useLayoutEffect(() => {
    const cellsGrid = cellsGridRef.current;
    if (!cellsGrid) {
      return;
    }

    const updateCellSize = (containerWidth: number) => {
      const gapsWidth = (WEEK_COUNT - 1) * GRID_GAP_PX;
      setCellSize(Math.max(0, containerWidth - gapsWidth) / WEEK_COUNT);
    };

    updateCellSize(cellsGrid.getBoundingClientRect().width);

    const resizeObserver = new ResizeObserver(([entry]) => {
      updateCellSize(entry.contentRect.width);
    });
    resizeObserver.observe(cellsGrid);

    return () => resizeObserver.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!tooltip || !tooltipRef.current || !wrapperRef.current) {
      return;
    }

    const tooltipWidth = tooltipRef.current.offsetWidth;
    const wrapperWidth = wrapperRef.current.clientWidth;
    const centeredLeft = tooltip.anchorLeft - tooltipWidth / 2;
    const left = Math.min(
      Math.max(centeredLeft, 0),
      Math.max(0, wrapperWidth - tooltipWidth),
    );

    if (Math.abs(left - tooltip.left) > 0.5) {
      setTooltip((current) => (current ? { ...current, left } : current));
    }
  }, [tooltip]);

  function showTooltip(label: string, cellElement: HTMLDivElement) {
    const wrapper = wrapperRef.current;
    if (!wrapper) {
      return;
    }

    const cellBounds = cellElement.getBoundingClientRect();
    const wrapperBounds = wrapper.getBoundingClientRect();
    const anchorLeft =
      cellBounds.left - wrapperBounds.left + cellBounds.width / 2;

    setTooltip({
      anchorLeft,
      label,
      left: anchorLeft,
      top: cellBounds.top - wrapperBounds.top,
    });
  }

  return (
    <section className="min-w-0 rounded-md border border-surface-border/25 bg-surface-raised/25 p-3">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h5 className="text-meta uppercase tracking-[0.16em] text-content-muted">
          {title}
        </h5>
        {controls}
        <span className="font-mono text-meta text-content-muted">
          {formatTotal
            ? formatTotal(formatValue(grid.total))
            : t("{amount} in the last year", {
                amount: formatValue(grid.total),
              })}
        </span>
      </div>

      <div className="relative" ref={wrapperRef}>
        <div className="grid min-w-0 grid-cols-[1.5rem_minmax(0,1fr)] gap-x-2">
          <div aria-hidden="true" />
          <div
            aria-hidden="true"
            className="grid h-3 overflow-visible font-mono text-meta leading-none text-content-muted"
            style={{
              columnGap: GRID_GAP_PX,
              gridTemplateColumns: GRID_TEMPLATE_COLUMNS,
            }}
          >
            {cellSize === null
              ? null
              : grid.monthLabels.map((month) => (
                  <span
                    className="whitespace-nowrap overflow-visible"
                    key={`${month.weekIndex}-${month.label}`}
                    style={{
                      gridColumnStart: month.weekIndex + 1,
                      gridRowStart: 1,
                    }}
                  >
                    {month.monthIndex === undefined
                      ? month.label
                      : activityMonthName(month.monthIndex, intlLocale)}
                  </span>
                ))}
          </div>

          <div
            aria-hidden="true"
            className="grid font-mono text-meta leading-none text-content-muted"
            style={{
              gap: GRID_GAP_PX,
              gridTemplateRows:
                cellSize === null
                  ? undefined
                  : `repeat(${DAY_COUNT}, ${cellSize}px)`,
            }}
          >
            {cellSize === null
              ? null
              : dayLabels.map((label, dayIndex) => (
                  <span
                    className="flex items-center"
                    key={`${dayIndex}-${label}`}
                  >
                    {label}
                  </span>
                ))}
          </div>

          <div
            aria-colcount={WEEK_COUNT}
            aria-label={t("{title}: {amount} total from {start} to {end}.", {
              title,
              amount: formatValue(grid.total),
              start: firstDate,
              end: lastDate,
            })}
            aria-rowcount={DAY_COUNT}
            className="grid min-w-0 grid-rows-7"
            ref={cellsGridRef}
            role="grid"
            style={{
              gap: GRID_GAP_PX,
              gridTemplateColumns: GRID_TEMPLATE_COLUMNS,
              gridTemplateRows:
                cellSize === null
                  ? undefined
                  : `repeat(${DAY_COUNT}, ${cellSize}px)`,
            }}
          >
            {dayLabels.map((_, dayIndex) =>
              grid.weeks.map((week, weekIndex) => {
                const cell = week[dayIndex];
                if (!cell?.date) {
                  return (
                    <div
                      aria-hidden="true"
                      className="invisible aspect-square w-full rounded-sm bg-surface-border/25"
                      key={`pad-${weekIndex}-${dayIndex}`}
                    />
                  );
                }

                const label = activityLabel(cell, formatValue, intlLocale);

                return (
                  <div
                    aria-colindex={weekIndex + 1}
                    aria-label={label}
                    aria-rowindex={dayIndex + 1}
                    className={`aspect-square w-full rounded-sm ${
                      cell.value > 0 ? "" : "bg-surface-border/25"
                    }`}
                    key={cell.date}
                    onBlur={() => setTooltip(null)}
                    onFocus={(event) => showTooltip(label, event.currentTarget)}
                    onMouseEnter={(event) =>
                      showTooltip(label, event.currentTarget)
                    }
                    onMouseLeave={() => setTooltip(null)}
                    role="gridcell"
                    style={
                      cell.value > 0
                        ? { backgroundColor: accentColor(cell.intensity) }
                        : undefined
                    }
                    tabIndex={0}
                  />
                );
              }),
            )}
          </div>
        </div>

        {tooltip ? (
          <div
            className="pointer-events-none absolute z-raised-content -mt-1.5 -translate-y-full whitespace-nowrap rounded border border-surface-border/40 bg-surface-raised px-2 py-1 font-mono text-meta text-content-primary shadow"
            ref={tooltipRef}
            role="tooltip"
            style={{ left: tooltip.left, top: tooltip.top }}
          >
            {tooltip.label}
          </div>
        ) : null}
      </div>

      <div className="mt-2 flex items-center justify-end gap-1 font-mono text-meta text-content-muted">
        <span>{t("Less")}</span>
        {LEGEND_INTENSITIES.map((intensity) => (
          <span
            aria-hidden="true"
            className="h-2.5 w-2.5 rounded-sm"
            key={intensity}
            style={{ backgroundColor: accentColor(intensity) }}
          />
        ))}
        <span>{t("More")}</span>
      </div>
    </section>
  );
}

function activityLabel(
  cell: ActivityCell,
  formatValue: (value: number) => string,
  intlLocale: string,
) {
  const exactValue =
    cell.value >= 1000 ? ` (${formatNumber(cell.value)})` : "";
  const date = cell.date ? formatActivityDate(cell.date, intlLocale) : "";
  return `${formatValue(cell.value)} \u00b7 ${date}${exactValue}`;
}

function accentColor(intensity: number) {
  return `rgb(var(--accent) / ${0.18 + 0.82 * intensity})`;
}
