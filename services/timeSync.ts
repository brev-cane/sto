import AsyncStorage from "@react-native-async-storage/async-storage";

// A measured offset stays valid this long; within the window app opens
// reuse the cached value and make zero getServerTime invocations.
// v3: v2 could hold an offset from one slow sample (rtt 1756 ms -> offset
// 764 ms on a phone whose clock was fine), so those are discarded.
const OFFSET_CACHE_KEY = "timeSyncOffset.v3";
const OFFSET_TTL_MS = 60 * 60 * 1000;

// A sample's offset is only known to within ±rtt/2. Above this the offset is
// clamped toward the device clock and not cached (see measure()).
const MAX_TRUSTED_RTT_MS = 300;
// A request slower than this can't produce a trusted sample; stop waiting so a
// congested network can't stall the measurement (or telemetry waiting on it).
const SAMPLE_TIMEOUT_MS = 2000;

// NTP-style: the sample with the lowest round trip has the least room for
// asymmetry. The first request also pays DNS/TLS (and maybe a Cloud Run cold
// start) on the way out only, which is exactly the bias we're avoiding.
const SAMPLE_COUNT = 5;

export class FirebaseTimeSync {
  private offsetFromServer = 0;
  private isInitialized = false;
  // Diagnostics for delivery telemetry: how trustworthy is the offset?
  private rttMs: number | null = null;
  private measuredAt: number | null = null;
  private fallback = false;
  private samples = 0;
  private trusted = false;
  private measuring = false;
  private functionUrl = ""; // Will be set dynamically
  // Shared by concurrent callers (App start + a cold-start tap's telemetry)
  private initPromise: Promise<void> | null = null;

  constructor() {
    this.functionUrl = `https://getservertime-rg22ywldxq-uc.a.run.app`;
  }

  /**
   * Measures once and shares the result. Re-measures when the offset is older
   * than maxAgeMs, or untrusted (fallback or only slow samples) — so a
   * takeover session starting retries. Never runs two measurements at once.
   */
  initialize(maxAgeMs = OFFSET_TTL_MS): Promise<void> {
    const stale =
      !this.trusted ||
      this.measuredAt === null ||
      Date.now() - this.measuredAt >= maxAgeMs;
    if (stale && this.measuring && this.initPromise) {
      // e.g. a cold-start tap: App start is reading the 1 h cache while the
      // session wants a fresher offset. Re-check once that finishes.
      return this.initPromise.then(() => this.initialize(maxAgeMs));
    }
    if (stale) this.initPromise = null;
    this.initPromise ??= this.measure(maxAgeMs);
    return this.initPromise;
  }

  private async measure(maxAgeMs: number) {
    this.measuring = true;
    try {
      await this.measureOnce(maxAgeMs);
    } finally {
      this.measuring = false;
    }
  }

  private async measureOnce(maxAgeMs: number) {

    try {
      const cached = await AsyncStorage.getItem(OFFSET_CACHE_KEY);
      if (cached) {
        const { offset, measuredAt, rttMs, samples } = JSON.parse(cached);
        const age = Date.now() - measuredAt;
        if (
          typeof offset === "number" &&
          typeof measuredAt === "number" &&
          // Negative age = device clock was set back since; re-measure
          age >= 0 &&
          age < Math.min(maxAgeMs, OFFSET_TTL_MS)
        ) {
          this.offsetFromServer = offset;
          this.measuredAt = measuredAt;
          this.rttMs = typeof rttMs === "number" ? rttMs : null;
          this.samples = typeof samples === "number" ? samples : 0;
          this.trusted = true; // only trusted offsets are cached
          this.fallback = false;
          this.isInitialized = true;
          return;
        }
      }
    } catch {
      // Bad cache — fall through to a fresh measurement
    }

    // A trusted offset under an hour old beats a slow sample (e.g. a
    // congested stadium network): keep it unless a trusted one replaces it.
    const keepTrusted =
      this.trusted &&
      this.measuredAt !== null &&
      Date.now() - this.measuredAt < OFFSET_TTL_MS;
    let bestRtt = Infinity;
    let samples = 0;
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), SAMPLE_TIMEOUT_MS);
      try {
        const start = Date.now();
        const response = await fetch(this.functionUrl, {
          cache: "no-store",
          signal: abort.signal,
        });
        const end = Date.now();
        const data = await response.json();
        if (!data.success || typeof data.serverTime !== "number") continue;

        samples++;
        const rtt = end - start;
        if (rtt >= bestRtt) continue;
        if (keepTrusted && rtt > MAX_TRUSTED_RTT_MS) continue;
        bestRtt = rtt;
        // Applied as soon as it improves, so a countdown running during the
        // measurement already uses the best offset so far
        this.offsetFromServer = offsetFromSample(data.serverTime, start, end);
        this.trusted = rtt <= MAX_TRUSTED_RTT_MS;
        this.rttMs = rtt;
        this.measuredAt = Date.now();
        this.fallback = false;
        this.isInitialized = true;
      } catch (error) {
        console.log("Server time sample failed:", error);
      } finally {
        clearTimeout(timer);
      }
    }
    this.samples = samples;

    if (keepTrusted && bestRtt === Infinity) {
      // No sample beat the offset we already trust; it stays as is
      console.log("timeSync: no trusted sample, keeping previous offset");
      return;
    }

    if (samples === 0) {
      console.log("Failed to sync time with Firebase server");
      this.offsetFromServer = 0; // Fallback to local time
      this.fallback = true;
      this.trusted = false;
      this.isInitialized = true;
      return;
    }

    if (!this.trusted) {
      // Keep the clamped offset for now, but don't cache it: the next
      // initialize() measures again
      console.log(`timeSync: best rtt ${bestRtt}ms is too slow to trust`);
      return;
    }

    try {
      await AsyncStorage.setItem(
        OFFSET_CACHE_KEY,
        JSON.stringify({
          offset: this.offsetFromServer,
          measuredAt: this.measuredAt,
          rttMs: this.rttMs,
          samples,
        })
      );
    } catch (error) {
      // The measured offset is still good for this session
      console.log("timeSync: failed to cache offset:", error);
    }
    console.log(
      `Firebase time sync initialized. Offset: ${Math.round(this.offsetFromServer)}ms ` +
        `(best rtt ${bestRtt}ms of ${samples} samples)`
    );
  }

  getSyncedTime(): number {
    return Date.now() + this.offsetFromServer;
  }

  /** Offset quality, recorded alongside every delivery report. */
  getDiagnostics() {
    return {
      offsetMs: Math.round(this.offsetFromServer),
      rttMs: this.rttMs,
      ageMs: this.measuredAt === null ? null : Date.now() - this.measuredAt,
      fallback: this.fallback,
      trusted: this.trusted,
      samples: this.samples,
    };
  }

  isReady(): boolean {
    return this.isInitialized;
  }
}

/**
 * Offset (server - device) from one request. The server read its clock
 * somewhere inside [start, end], so the true offset lies within ±rtt/2 of the
 * midpoint estimate. Phones keep NTP time, so when a slow sample can't tell
 * the device clock is wrong (0 is inside that range), trust the device clock
 * rather than inventing an offset of up to rtt/2; otherwise take the nearest
 * offset in range.
 */
export function offsetFromSample(serverTime: number, start: number, end: number): number {
  const rtt = end - start;
  const estimate = serverTime + rtt / 2 - end;
  if (rtt <= MAX_TRUSTED_RTT_MS) return estimate;
  return Math.min(Math.max(0, estimate - rtt / 2), estimate + rtt / 2);
}

export const timeSync = new FirebaseTimeSync();
