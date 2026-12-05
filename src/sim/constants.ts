/** Fixed simulation rate. The sim never uses wall-clock time. */
export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;
export const MAX_KARTS = 12;
export const LAPS = 3;
/** Most laps a race can have (World.laps is a u8 in the snapshot). */
export const MAX_LAPS = 9;
/** Countdown before the start, in ticks (3 s). */
export const COUNTDOWN_TICKS = 3 * TICK_RATE;
