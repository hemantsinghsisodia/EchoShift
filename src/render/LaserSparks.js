/** Sparks per second thrown off each laser emitter while the beam is live. */
export const SPARK_RATE = 7;

/**
 * Fixed-timestep-independent spark budget: feed the accumulated fraction and a frame time, get the
 * whole number of sparks to spawn this frame and the new remainder. Frame stalls are capped so a
 * long hitch (tab switch) never dumps a burst of sparks.
 */
export function sparkBudget(accum, dt, rate = SPARK_RATE, maxDt = 0.1) {
  const total = accum + Math.min(Math.max(dt, 0), maxDt) * rate;
  const count = Math.floor(total);
  return { count, accum: total - count };
}
