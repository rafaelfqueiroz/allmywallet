/**
 * SPEC-008 BR-008-07: the calendar's *hours* are data, never hardcoded in
 * polling logic. This file is that data — a small, generated (not scraped)
 * B3 holiday list and the regular/half session hours, all in `America/Sao_Paulo`
 * local time. Each year advertised in `B3_CALENDAR_YEARS` has complete
 * full-day closure data for `isTradingDay` and D+2; callers must treat any
 * other year as uncovered rather than extrapolating holidays.
 *
 * Extend this list as real years are needed — it is intentionally not a
 * formula (Brazilian holidays include moveable feasts) and never will be.
 */

/** Years for which every B3 full-day closure is represented below. */
export const B3_CALENDAR_YEARS: readonly string[] = ['2026', '2027'];

/** B3 full-day holidays — regular session does not open at all. `YYYY-MM-DD`. */
export const B3_HOLIDAYS: readonly string[] = [
  // 2026
  '2026-01-01', // Confraternização Universal
  '2026-02-16', // Carnaval (Monday)
  '2026-02-17', // Carnaval (Tuesday)
  '2026-04-03', // Sexta-feira Santa
  '2026-04-21', // Tiradentes
  '2026-05-01', // Dia do Trabalho
  '2026-06-04', // Corpus Christi
  '2026-09-07', // Independência do Brasil
  '2026-10-12', // Nossa Senhora Aparecida
  '2026-11-02', // Finados
  '2026-11-15', // Proclamação da República
  '2026-11-20', // Consciência Negra (B3 calendar since 2024)
  '2026-12-24', // Véspera de Natal — sem negociação
  '2026-12-25', // Natal
  '2026-12-31', // Véspera de Ano Novo — sem negociação
  // 2027 — B3's ofício circular of 2026-11-17: twelve weekday closures. 1 May,
  // 20 November and 25 December fall on a Saturday, and São Paulo's own
  // holidays (25 January, 9 July) are trading days — B3 has stayed open on them
  // since 2022.
  '2027-01-01', // Confraternização Universal (Friday)
  '2027-02-08', // Carnaval (Monday)
  '2027-02-09', // Carnaval (Tuesday)
  '2027-03-26', // Sexta-feira Santa
  '2027-04-21', // Tiradentes (Wednesday)
  '2027-05-27', // Corpus Christi (Thursday)
  '2027-09-07', // Independência do Brasil (Tuesday)
  '2027-10-12', // Nossa Senhora Aparecida (Tuesday)
  '2027-11-02', // Finados (Tuesday)
  '2027-11-15', // Proclamação da República (Monday)
  '2027-12-24', // Véspera de Natal — sem negociação (Friday)
  '2027-12-31', // Véspera de Ano Novo — sem negociação (Friday)
];

/** B3 half-sessions — trades, but the regular session ends early. `YYYY-MM-DD`. */
export const B3_HALF_SESSIONS: readonly string[] = [];

/**
 * Sessions that open late and close as usual: Ash Wednesday, when B3 opens at
 * 13:00 (pre-open 12:45). `YYYY-MM-DD`. Only 2027's is listed — the 2026 data
 * carries none, and is left as it was.
 */
export const B3_LATE_OPEN_SESSIONS: readonly string[] = ['2027-02-10'];

/** The late-open session's open, local time. */
export const LATE_OPEN = { openHour: 13, openMinute: 0 };

/**
 * Regular B3 equities session, local time — matches SPEC-008's "~7h session" reference. */
export const REGULAR_SESSION = { openHour: 10, openMinute: 0, closeHour: 17, closeMinute: 0 };

/**
 * Session hours are one fixed 10:00–17:00 window for every date the data
 * covers: the 2026 data does not vary the close by period, so neither does 2027
 * (the published 17:55 close of the full schedule is not modelled here, for 2026
 * either). Brazil has no DST, so the offset is fixed too.
 *
 * Half-session close — the session still opens at the regular time.
 */
export const HALF_SESSION_CLOSE = { closeHour: 13, closeMinute: 0 };
