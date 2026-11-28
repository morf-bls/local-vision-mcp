/**
 * Bundled calibration references. Two resolutions so a convention must fit
 * both; this catches models whose coordinates depend on their internal
 * resize (e.g. absolute pixels in a resized frame).
 */
import ref1280 from "./ref-1280x800.png" with { type: "file" };
import ref1920 from "./ref-1920x1080.png" with { type: "file" };

export interface ReferenceTarget {
  name: string;
  description: string;
  x: number;
  y: number;
}

export interface ReferenceImage {
  width: number;
  height: number;
  /** Path to the embedded PNG (valid in compiled binaries too). */
  path: string;
  targets: ReferenceTarget[];
}

// The page layout is left-aligned, so the CAL-* cards have the same centers
// at both viewport sizes.
const TARGETS: ReferenceTarget[] = [
  {
    name: "cal-alpha",
    description: 'the large dashed card labelled "CAL-ALPHA"',
    x: 142,
    y: 370,
  },
  {
    name: "cal-beta",
    description: 'the large dashed card labelled "CAL-BETA"',
    x: 322,
    y: 370,
  },
  {
    name: "cal-gamma",
    description: 'the large dashed card labelled "CAL-GAMMA"',
    x: 502,
    y: 370,
  },
];

export const REFERENCE_IMAGES: ReferenceImage[] = [
  { width: 1280, height: 800, path: ref1280, targets: TARGETS },
  { width: 1920, height: 1080, path: ref1920, targets: TARGETS },
];
