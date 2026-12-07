export const HORIZONS = [20, 40, 60] as const;
export type Horizon = (typeof HORIZONS)[number];

export function isHorizon(value: number): value is Horizon {
  return HORIZONS.some((horizon) => horizon === value);
}
