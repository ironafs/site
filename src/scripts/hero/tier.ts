// The 3D tier and its frame-rate floor. Shared by the hero's loader and the Rust word's (src/scripts/rustword), in
// a module of their own so the Rust word's page script never carries the hero's loader.

/**
 * Below this over the first two seconds the scene stops and the poster returns. Phones 30, as
 * the spec says; the desktop 24, so a display whose frames are capped at 30 Hz (macOS Low Power Mode) never falls
 * back on a rate it holds.
 */
export const MIN_FPS: Record<'desktop' | 'phone', number> = { desktop: 24, phone: 30 };

/**
 * Phone when the pointer is coarse or the window is under 900 px wide. The hero checks at each start.
 * A rotation changes the layout while the scene keeps its tier and frame-rate floor.
 */
export function tierFor(win: Window): 'desktop' | 'phone' {
  return win.matchMedia('(pointer: coarse)').matches || win.matchMedia('(max-width: 899px)').matches ? 'phone' : 'desktop';
}

/** A browser may withhold any one hint while still supplying the others. */
function read(get: () => unknown): unknown {
  try {
    return get();
  } catch {
    return undefined;
  }
}

/** Check the cheap hints before spending time on a graphics context or downloading the scene. */
export function phoneAllowsScene(nav: Navigator): boolean {
  type Connection = { saveData?: unknown; effectiveType?: unknown };
  const hints = nav as Navigator & { connection?: unknown; deviceMemory?: unknown };
  const value = read(() => hints.connection);
  const connection = value !== null && typeof value === 'object' ? value as Connection : undefined;
  const saveData = read(() => connection?.saveData);
  const network = read(() => connection?.effectiveType);
  const memory = read(() => hints.deviceMemory);
  const cores = read(() => nav.hardwareConcurrency);

  if (saveData === true || network === 'slow-2g' || network === '2g') return false;
  const hasMemory = typeof memory === 'number' && Number.isFinite(memory) && memory > 0;
  const hasCores = typeof cores === 'number' && Number.isSafeInteger(cores) && cores > 0;
  if ((hasMemory && memory <= 2) || (hasCores && cores <= 2)) return false;
  // At the borderline, either hint alone can describe a capable phone.
  return !(hasMemory && memory <= 4 && hasCores && cores <= 4);
}
