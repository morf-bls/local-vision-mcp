/**
 * Coordinate-convention calibration.
 *
 * A vision model may report coordinates in one of a few fixed conventions:
 *   - image/viewport pixels ("pixels")
 *   - a normalized grid, e.g. 0..1000 ("normalized")
 *   - a fixed square canvas, e.g. 0..1024 ("canvas")
 *
 * Given observed model coordinates for targets whose true centers are known,
 * fit per-axis scales and pick the convention that explains all targets with
 * small residuals. If no convention fits, the model is not reliable enough
 * for click grounding and nothing should be written.
 */
import type { CoordinatesConfig, CoordinateSpace } from "./config";
import { DEFAULT_COORDINATE_MAX } from "./config";

export interface CalibrationSample {
  name: string;
  /** True center in frame pixels (viewport CSS px or image px). */
  truthX: number;
  truthY: number;
  /** What the model reported (raw, before any transform). */
  observedX: number;
  observedY: number;
}

export interface CalibrationResidual {
  name: string;
  dx: number;
  dy: number;
  distance: number;
  /** False when this target disagrees with the fitted convention. */
  inlier: boolean;
}

export interface CalibrationFit {
  ok: boolean;
  coordinates: CoordinatesConfig;
  /** Fitted scale (truth = observed * scale) before snapping to a convention. */
  scaleX: number;
  scaleY: number;
  residuals: CalibrationResidual[];
  /** Worst residual among targets that agree with the fit. */
  maxResidual: number;
  inliers: number;
  outliers: number;
  tolerance: number;
  message: string;
}

interface Candidate {
  coordinates: CoordinatesConfig;
  scaleX: number;
  scaleY: number;
}

/**
 * Pick the convention that explains the most targets, allowing a minority of
 * bad model answers to be ignored. A candidate is accepted only when a strict
 * majority of targets land within `tolerance` pixels (2% of the frame
 * diagonal, at least 12px) — close enough for click targets.
 */
export function fitCoordinates(
  samples: CalibrationSample[],
  frameW: number,
  frameH: number,
): CalibrationFit {
  const tolerance = Math.max(15, 0.025 * Math.hypot(frameW, frameH));

  if (samples.length < 2) {
    return failure(
      "need at least 2 reference targets (3+ recommended)",
      samples,
      frameW,
      frameH,
      tolerance,
    );
  }

  const scaleX = medianScale(samples.map((s) => ratio(s.truthX, s.observedX)));
  const scaleY = medianScale(samples.map((s) => ratio(s.truthY, s.observedY)));

  const candidates: Candidate[] = [
    { coordinates: { space: "pixels" }, scaleX: 1, scaleY: 1 },
    {
      coordinates: { space: "normalized", max: 1000 },
      scaleX: frameW / 1000,
      scaleY: frameH / 1000,
    },
    {
      coordinates: { space: "canvas", max: 1024 },
      scaleX: frameW / 1024,
      scaleY: frameH / 1024,
    },
  ];

  const required = Math.floor(samples.length / 2) + 1;
  let best: CalibrationFit | null = null;

  for (const candidate of candidates) {
    const residuals = samples.map((s) => residualFor(s, candidate, tolerance));
    const inlierResiduals = residuals.filter((r) => r.inlier);
    const inliers = inlierResiduals.length;
    const maxResidual = inliers
      ? Math.max(...inlierResiduals.map((r) => r.distance))
      : Number.POSITIVE_INFINITY;
    const fit: CalibrationFit = {
      ok: inliers >= required,
      coordinates: candidate.coordinates,
      scaleX,
      scaleY,
      residuals,
      maxResidual,
      inliers,
      outliers: residuals.length - inliers,
      tolerance,
      message: "",
    };
    if (isBetter(fit, best)) best = fit;
  }

  if (!best || !best.ok) {
    const worst = Math.max(
      0,
      ...(best?.residuals.map((r) => r.distance) ?? [0]),
    );
    return {
      ...(best ?? failureBase(samples, tolerance)),
      ok: false,
      coordinates: { space: "pixels" },
      scaleX,
      scaleY,
      maxResidual: round(worst),
      message:
        `coordinates are inconsistent across reference targets ` +
        `(worst residual ${worst.toFixed(1)}px, tolerance ${tolerance.toFixed(1)}px, ` +
        `${best?.inliers ?? 0}/${samples.length} targets agree); ` +
        `not writing a calibration. Use a grounding-capable model or improve ` +
        `the target descriptions.`,
    };
  }

  const space = best.coordinates.space;
  const outlierNames = best.residuals
    .filter((r) => !r.inlier)
    .map((r) => r.name);
  const outlierNote = outlierNames.length
    ? `; ignored ${outlierNames.length} outlier target(s): ${outlierNames.join(", ")}`
    : "";
  best.message =
    space === "pixels"
      ? `model reports ${frameW}x${frameH} pixel coordinates; no transform needed`
      : `model reports a ${space} grid (0..${best.coordinates.max}); ` +
        `converted to ${frameW}x${frameH} pixels` + outlierNote;
  return best;
}

function isBetter(fit: CalibrationFit, best: CalibrationFit | null): boolean {
  if (!best) return true;
  if (fit.inliers !== best.inliers) return fit.inliers > best.inliers;
  return fit.maxResidual < best.maxResidual;
}

function ratio(truth: number, observed: number): number | null {
  return Math.abs(observed) > 1e-6 ? truth / observed : null;
}

function medianScale(values: Array<number | null>): number {
  const nums = values.filter((v): v is number => v != null).sort((a, b) => a - b);
  if (!nums.length) return 1;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid]! : (nums[mid - 1]! + nums[mid]!) / 2;
}

function residualFor(
  sample: CalibrationSample,
  c: Candidate,
  tolerance: number,
): CalibrationResidual {
  const dx = sample.observedX * c.scaleX - sample.truthX;
  const dy = sample.observedY * c.scaleY - sample.truthY;
  const distance = Math.hypot(dx, dy);
  return {
    name: sample.name,
    dx: round(dx),
    dy: round(dy),
    distance: round(distance),
    inlier: distance <= tolerance,
  };
}

function failure(
  reason: string,
  samples: CalibrationSample[],
  frameW: number,
  frameH: number,
  tolerance: number,
): CalibrationFit {
  return {
    ...failureBase(samples, tolerance),
    message: reason,
  };
}

function failureBase(
  samples: CalibrationSample[],
  tolerance: number,
): CalibrationFit {
  return {
    ok: false,
    coordinates: { space: "pixels" },
    scaleX: 0,
    scaleY: 0,
    residuals: samples.map((s) => ({
      name: s.name,
      dx: 0,
      dy: 0,
      distance: 0,
      inlier: true,
    })),
    maxResidual: 0,
    inliers: 0,
    outliers: samples.length,
    tolerance,
    message: "",
  };
}

/** Apply a configured convention to raw model coordinates. */
export function applyCoordinates(
  x: number,
  y: number,
  coordinates: CoordinatesConfig,
  frameW: number,
  frameH: number,
): { x: number; y: number } {
  if (coordinates.space === "pixels") return { x, y };
  const max =
    coordinates.max ??
    DEFAULT_COORDINATE_MAX[coordinates.space as Exclude<CoordinateSpace, "pixels">];
  return {
    x: (x / max) * frameW,
    y: (y / max) * frameH,
  };
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}
