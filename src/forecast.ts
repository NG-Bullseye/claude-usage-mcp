import {
  ALIAS_TO_KEY,
  ClaudeApiUsageResponse,
  ClaudeUsageLimit,
  WindowAlias,
  WindowKey,
  WINDOW_HOURS,
} from "./types.js";
import { UsageUnavailableError } from "./errors.js";

// Reported velocity is clamped to this ceiling. 100 = keep current pace and
// land exactly at the limit at reset. >100 means you have headroom; we cap at
// 120 to signal "you can't burn through the quota at anything like this pace".
export const VELOCITY_CAP = 120;

// Below this many minutes of elapsed time the average-rate math is too noisy
// (a single early request looks like an infinite burn rate), so we treat the
// window as "just reset, plenty of headroom".
const MIN_ELAPSED_MINUTES = 3;

const HOUR_MS = 3_600_000;

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function round(n: number, dp = 1): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

export interface WindowForecast {
  window: WindowKey;
  utilization: number;          // %, as reported (0-100)
  /**
   * ISO; null when the window has no active period yet (an idle 5-hour session
   * comes back with `resets_at: null` and starts with the next request).
   */
  resetsAt: string | null;
  /** True when the window exists but has not started: nothing to pace against yet. */
  idle: boolean;
  windowHours: number;          // 5 or 168
  elapsedHours: number;
  /** null for an idle window: no period has started, so there is no countdown. */
  remainingHours: number | null;
  ratePerHour: number;          // %/h, average over the elapsed window
  /** % at reset if this pace continues; null for an idle window with usage (no pace yet). */
  projectedEndUtilization: number | null;
  willExhaust: boolean;         // projected end > 100 before reset
  exhaustAt: string | null;     // ISO of when you'd hit 100% (null if you won't this window)
  hoursToExhaust: number | null;
  /**
   * 0-120 (see VELOCITY_CAP). null for an idle window that already carries
   * usage: with no period running there is no pace to compare against, and
   * "full speed" at 85% used would be a lie.
   */
  velocityRecommendation: number | null;
  recommendation: string;       // short human label
}

function labelForVelocity(v: number, willExhaust: boolean, exhausted: boolean): string {
  if (exhausted) return "quota exhausted — wait for the reset";
  if (v >= VELOCITY_CAP) return "full speed — you can't use up this quota at the current pace";
  if (v >= 100) return "full speed — on track to land right at the limit at reset";
  if (!willExhaust) return `ease off to ~${round(v)}% of your current pace to stay on budget`;
  if (v >= 50) return `slow down to ~${round(v)}% of your current pace or you'll run out early`;
  return `throttle hard — ~${round(v)}% of your current pace, you're set to run out well before reset`;
}

export function computeForecast(
  limit: ClaudeUsageLimit,
  window: WindowKey,
  now: number = Date.now(),
): WindowForecast {
  const windowHours = WINDOW_HOURS[window];
  if (typeof limit !== "object" || limit === null || Array.isArray(limit)) {
    throw new UsageUnavailableError(
      `Usage window '${window}' is not an object; the endpoint format may have changed.`,
    );
  }
  // A missing key is a renamed or dropped field, i.e. a format change. Only an
  // explicit null means "no period yet"; treating both alike would report
  // every window as idle at full speed the day the field is renamed. Checked
  // first: it is the more basic diagnosis when several fields changed.
  if (!("resets_at" in limit) || limit.resets_at === undefined) {
    throw new UsageUnavailableError(
      `Usage window '${window}' has no resets_at field; the endpoint format may have changed.`,
    );
  }

  // A missing or non-numeric utilization means the response format changed;
  // defaulting it to 0 would recommend full speed on no data. A numeric string
  // ("42.5") is still accepted, as it was before this check existed.
  const rawU = limit.utilization as unknown;
  // `utilization: null` means nothing used yet: 0, as clamp(null) always gave.
  // Only a missing key or a non-numeric value is a format change.
  const parsedU = rawU === null
    ? 0
    :
    typeof rawU === "number" ? rawU : typeof rawU === "string" && rawU.trim() !== "" ? Number(rawU) : NaN;
  if (Number.isNaN(parsedU)) {
    throw new UsageUnavailableError(
      `Usage window '${window}' has no numeric utilization; the endpoint format may have changed.`,
    );
  }
  const u = clamp(parsedU, 0, 100);
  const windowMs = windowHours * HOUR_MS;

  // Explicit null = the window exists but has not started. `new Date(null)` is
  // the epoch, which would forecast a reset in 1970; report it as idle instead.
  if (limit.resets_at === null) {
    let velocity: number | null;
    let recommendation: string;
    if (u >= 100) {
      velocity = 0;
      recommendation = "quota exhausted, and no reset is scheduled yet";
    } else if (round(u) <= 0) {
      // Branch on the displayed value, so "0% used" never comes with "n/a".
      velocity = VELOCITY_CAP;
      recommendation = "nothing used and no active period yet — the window starts with your next request";
    } else {
      velocity = null;
      recommendation = `${round(u)}% used but no active period yet — no pace to compare against`;
    }
    return {
      window,
      utilization: round(u),
      resetsAt: null,
      idle: true,
      windowHours,
      elapsedHours: 0,
      remainingHours: null,
      ratePerHour: 0,
      projectedEndUtilization: velocity == null ? null : round(u),
      willExhaust: false,
      exhaustAt: null,
      hoursToExhaust: null,
      velocityRecommendation: velocity,
      recommendation,
    };
  }
  // Only an ISO string is accepted: a number (epoch seconds, say) would parse
  // as milliseconds, land in 1970 and read as "window over, full speed".
  const resetsAtMs = typeof limit.resets_at === "string" ? new Date(limit.resets_at).getTime() : NaN;
  if (!Number.isFinite(resetsAtMs)) {
    // A non-null timestamp that does not parse is a format change, not an idle
    // window: say so rather than guess.
    throw new UsageUnavailableError(
      `Usage window '${window}' has an unparseable resets_at (${JSON.stringify(limit.resets_at)}); ` +
        `the endpoint format may have changed.`,
    );
  }

  const remainingMs = Math.max(0, resetsAtMs - now);
  const elapsedMs = clamp(windowMs - remainingMs, 0, windowMs);

  const elapsedHours = elapsedMs / HOUR_MS;
  const remainingHours = remainingMs / HOUR_MS;

  // Floor the elapsed time used for rate math so an early single request
  // doesn't read as an astronomically high burn rate.
  const elapsedForRateMs = Math.max(elapsedMs, MIN_ELAPSED_MINUTES * 60_000);
  const ratePerHour = u / (elapsedForRateMs / HOUR_MS);

  // Where we'd land at reset if the average pace so far simply continues.
  const projectedEndUtilization = (u * windowMs) / elapsedForRateMs;
  const willExhaust = projectedEndUtilization > 100 && remainingMs > 0 && u < 100;

  let hoursToExhaust: number | null = null;
  let exhaustAt: string | null = null;
  if (willExhaust && ratePerHour > 0) {
    hoursToExhaust = (100 - u) / ratePerHour;
    exhaustAt = new Date(now + hoursToExhaust * HOUR_MS).toISOString();
  }

  // Velocity recommendation: fraction of the current pace you can sustain and
  // still land exactly at 100% at reset.
  //   sustainableRate = remainingCapacity / remainingTime
  //   velocity        = sustainableRate / currentRate * 100
  let velocity: number;
  if (u >= 100) {
    velocity = 0; // already exhausted
  } else if (u <= 0 || remainingMs <= 0) {
    velocity = VELOCITY_CAP; // nothing used yet, or window essentially over
  } else {
    const sustainableRate = (100 - u) / remainingHours; // %/h
    velocity = (sustainableRate / ratePerHour) * 100;
  }
  velocity = clamp(velocity, 0, VELOCITY_CAP);

  return {
    window,
    utilization: round(u),
    resetsAt: new Date(resetsAtMs).toISOString(),
    idle: false,
    windowHours,
    elapsedHours: round(elapsedHours, 2),
    remainingHours: round(remainingHours, 2),
    ratePerHour: round(ratePerHour, 3),
    projectedEndUtilization: round(projectedEndUtilization),
    willExhaust,
    exhaustAt,
    hoursToExhaust: hoursToExhaust == null ? null : round(hoursToExhaust, 2),
    velocityRecommendation: round(velocity),
    recommendation: labelForVelocity(velocity, willExhaust, u >= 100),
  };
}

/**
 * A weekly quota that applies to **one model** (e.g. Fable), read out of the
 * flat `limits` array rather than the named `seven_day_*` fields — on plans
 * that scope by the array those fields come back `null` (see ClaudeLimitEntry).
 */
export interface ModelLimit {
  /** Display name as the API spells it: "Fable", "Opus", ... */
  model: string;
  /**
   * The raw `kind` of the entry, e.g. `weekly_scoped`. Passed through rather
   * than assumed: a caller that reads `resetsAt` to say *when the week rolls
   * over* must be able to skip an entry that is scoped but not weekly. Today
   * every scoped entry is `weekly_scoped`, and that is a measurement, not a
   * guarantee — so the caller filters instead of trusting the shape.
   */
  kind: string | null;
  /** 0-100. */
  utilization: number;
  resetsAt: string | null;
  /** Is this the limit currently being consumed? */
  isActive: boolean;
}

export interface UsageReport {
  fetchedAt: string;
  windows: Partial<Record<WindowAlias, WindowForecast>>;
  /** Model-scoped weekly quotas; empty when the plan has none. */
  modelLimits?: ModelLimit[];
  /**
   * Windows present in the response that could not be read (format change).
   * Kept apart so one malformed window does not take the valid ones down.
   */
  unreadableWindows?: { window: WindowAlias; error: string }[];
}

/**
 * Pull the model-scoped weekly limits out of the flat `limits` array.
 *
 * Deliberately keyed on `scope.model.display_name` and not on `kind`: the kind
 * is `weekly_scoped` for every scoped limit, so it says *that* something is
 * scoped, never *to what*. Entries without a model name are dropped — an
 * unnamed percentage is not something a status bar can label.
 */
export function modelLimits(usage: ClaudeApiUsageResponse): ModelLimit[] {
  // Guard the shape: a non-array here would throw an opaque "not iterable".
  const rows = Array.isArray(usage.limits) ? usage.limits : [];
  const out: ModelLimit[] = [];
  for (const row of rows) {
    const name = row?.scope?.model?.display_name;
    if (!name) continue;
    const percent = typeof row.percent === "number" ? row.percent : null;
    if (percent == null || !Number.isFinite(percent)) continue;
    out.push({
      model: name,
      kind: row.kind ?? null,
      utilization: round(percent),
      resetsAt: row.resets_at ?? null,
      isActive: row.is_active === true,
    });
  }
  return out;
}

const ALIASES = Object.keys(ALIAS_TO_KEY) as WindowAlias[];

export function buildReport(usage: ClaudeApiUsageResponse, now: number = Date.now()): UsageReport {
  const windows: UsageReport["windows"] = {};
  const unreadable: NonNullable<UsageReport["unreadableWindows"]> = [];
  for (const alias of ALIASES) {
    const key = ALIAS_TO_KEY[alias];
    const limit = usage[key];
    // A window the plan lacks comes back as `null` (measured on a verified
    // Ultra account: `five_hour: null`). A missing key is treated the same:
    // only one plan has been measured, and flagging an absent key as a format
    // change would raise a false error on every plan that simply omits it. A
    // response with nothing readable at all is still caught by isUnusableReport.
    if (limit == null) continue;
    try {
      windows[alias] = computeForecast(limit, key, now);
    } catch (e) {
      unreadable.push({ window: alias, error: (e as Error).message });
    }
  }
  const scoped = modelLimits(usage);
  return {
    fetchedAt: new Date(now).toISOString(),
    windows,
    ...(scoped.length > 0 ? { modelLimits: scoped } : {}),
    ...(unreadable.length > 0 ? { unreadableWindows: unreadable } : {}),
  };
}

/**
 * True when the report holds nothing a caller can pace against: no forecast
 * window and no model-scoped limit. Unscoped `limits` rows and unreadable
 * windows do not count — they are in the response but say nothing usable, and
 * reporting an empty quota as healthy is exactly how a caller ends up reading
 * "97% used" as headroom.
 */
export function isUnusableReport(report: UsageReport): boolean {
  return Object.keys(report.windows).length === 0 && (report.modelLimits ?? []).length === 0;
}

/**
 * The error text for an unusable report. Names the parse failures when there
 * are any, so a renamed field shows up as the cause instead of a generic
 * "nothing here".
 */
export function unusableMessage(report: UsageReport): string {
  const causes = (report.unreadableWindows ?? []).map((w) => `${w.window}: ${w.error}`);
  return (
    "The usage response contains no window or model-scoped limit that can be read. " +
    "This looks like a broken or changed response, not a plan property." +
    (causes.length > 0 ? ` Unreadable windows — ${causes.join(" | ")}` : "")
  );
}

/**
 * Answer for a get_velocity call whose window cannot be forecast. Its `detail`
 * goes in the slot a WindowForecast would occupy; `status: "unavailable"` is
 * how a caller tells the two apart when `isError` is unset.
 */
export interface UnavailableWindow {
  text: string;
  /** True only when the response looks broken, not when the plan lacks the window. */
  isError: boolean;
  detail: {
    /** Discriminates this payload from a WindowForecast in the same content slot. */
    status: "unavailable";
    window: WindowAlias;
    reason: "absent" | "unreadable" | "no_windows";
    available: WindowAlias[];
    modelLimits: ModelLimit[];
  };
}

/**
 * What to tell a caller who asked for a window that is not in the response.
 *
 * - Absent while something else is present: expected on some plans (verified
 *   Ultra accounts get `five_hour: null`), so not an error, and phrased as
 *   "not in the response" rather than as a fact about the plan.
 * - Nothing present at all: a broken or changed response, which stays an
 *   error so the caller does not read it as headroom.
 */
export function describeUnavailableWindow(report: UsageReport, alias: WindowAlias): UnavailableWindow {
  // Judged from the built report, not the raw response, so a malformed window
  // counts as missing here exactly as it does for get_usage and the CLI.
  const available = ALIASES.filter((a) => report.windows[a] != null);
  const scoped = report.modelLimits ?? [];
  const detail = (reason: UnavailableWindow["detail"]["reason"]) => ({
    status: "unavailable" as const,
    window: alias,
    reason,
    available,
    modelLimits: scoped,
  });

  // Present in the response but malformed, or missing outright: a format
  // change, so an error that names the cause.
  const bad = (report.unreadableWindows ?? []).find((w) => w.window === alias);
  if (bad) {
    return {
      text: `'${alias}' cannot be evaluated: ${bad.error}`,
      isError: true,
      detail: detail("unreadable"),
    };
  }
  // Nothing readable: not a plan, a broken response.
  if (isUnusableReport(report)) {
    return {
      text: `'${alias}' cannot be evaluated. ${unusableMessage(report)}`,
      isError: true,
      detail: detail("no_windows"),
    };
  }
  const models = scoped.map((m) => `${m.model} ${m.utilization}%`);
  return {
    text:
      `The usage response has no '${alias}' window, so there is no velocity to compute for it. ` +
      `Not an error: which windows exist depends on the subscription (verified Ultra ` +
      `accounts, for example, have no 5-hour window).` +
      (available.length > 0 ? ` Windows in the response: ${available.map((a) => `'${a}'`).join(", ")}.` : "") +
      (models.length > 0 ? ` Model-scoped weekly limits (see get_usage): ${models.join(", ")}.` : ""),
    isError: false,
    detail: detail("absent"),
  };
}
