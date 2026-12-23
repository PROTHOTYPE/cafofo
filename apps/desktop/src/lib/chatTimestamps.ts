import { useEffect, useState } from "react";

const TIME_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  hour: "2-digit",
  minute: "2-digit",
});

const SHORT_DATE_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

const DAY_MONTH_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  day: "numeric",
  month: "long",
});

const DAY_MONTH_YEAR_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  day: "numeric",
  month: "long",
  year: "numeric",
});

const FULL_TOOLTIP_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function startOfLocalDayMs(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

export function getCalendarDayKey(date: Date): string {
  if (Number.isNaN(date.getTime())) return "invalid";
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function getCalendarDayDiff(date: Date, now: Date): number {
  const diffMs = startOfLocalDayMs(now) - startOfLocalDayMs(date);
  return Math.round(diffMs / 86_400_000);
}

/** Horário curto `HH:MM` para o hover discreto em mensagens agrupadas. */
export function formatMessageCompactTime(date: Date): string {
  if (Number.isNaN(date.getTime())) return "--:--";
  return TIME_FORMATTER.format(date);
}

/**
 * Data e hora exibidas no cabeçalho de cada bloco de mensagem:
 * - Hoje: "Hoje às 20:25"
 * - Ontem: "Ontem às 20:25"
 * - Demais dias: "21/12/2026 às 20:25"
 */
export function formatMessageHeaderTimestamp(
  date: Date,
  now: Date = new Date(),
): string {
  if (Number.isNaN(date.getTime())) return "--:--";
  const time = TIME_FORMATTER.format(date);
  const dayDiff = getCalendarDayDiff(date, now);
  if (dayDiff === 0) return `Hoje às ${time}`;
  if (dayDiff === 1) return `Ontem às ${time}`;
  return `${SHORT_DATE_FORMATTER.format(date)} às ${time}`;
}

/**
 * Rótulo do divisor central entre dias no feed do chat:
 * - Hoje: "Hoje · 23 de dezembro"
 * - Ontem: "Ontem · 22 de dezembro"
 * - Mesmo ano: "18 de dezembro"
 * - Outro ano: "18 de dezembro de 2025"
 */
export function formatChatDayDividerLabel(
  date: Date,
  now: Date = new Date(),
): string {
  if (Number.isNaN(date.getTime())) return "";
  const dayDiff = getCalendarDayDiff(date, now);
  if (dayDiff === 0) return `Hoje · ${DAY_MONTH_FORMATTER.format(date)}`;
  if (dayDiff === 1) return `Ontem · ${DAY_MONTH_FORMATTER.format(date)}`;
  if (date.getFullYear() === now.getFullYear()) {
    return DAY_MONTH_FORMATTER.format(date);
  }
  return DAY_MONTH_YEAR_FORMATTER.format(date);
}

/** Tooltip completo ao passar o mouse sobre a data/hora da mensagem. */
export function formatMessageFullTooltip(date: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  const formatted = FULL_TOOLTIP_FORMATTER.format(date);
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

/**
 * Atualiza a referência do dia atual na virada da meia-noite ou ao retomar a
 * janela após hibernação, sem polling contínuo.
 */
export function useCalendarDayReference(): Date {
  const [todayRef, setTodayRef] = useState<Date>(() => new Date());

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const scheduleNextMidnight = () => {
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        0,
        0,
        1,
      );
      const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime());
      timerId = setTimeout(() => {
        setTodayRef(new Date());
        scheduleNextMidnight();
      }, delayMs);
    };

    scheduleNextMidnight();

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        setTodayRef((prev) => {
          const current = new Date();
          return getCalendarDayKey(prev) === getCalendarDayKey(current)
            ? prev
            : current;
        });
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      if (timerId) clearTimeout(timerId);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  return todayRef;
}
