import AsyncStorage from "@react-native-async-storage/async-storage";

// A measured offset stays valid this long; within the window app opens
// reuse the cached value and make zero getServerTime invocations.
// v2: v1 entries came from a single request and carry ~rtt/2 of bias
// (delivery telemetry: offset tracked rtt/2 at r=0.96), so they're discarded.
const OFFSET_CACHE_KEY = "timeSyncOffset.v2";
const OFFSET_TTL_MS = 60 * 60 * 1000;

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
  private functionUrl = ""; // Will be set dynamically
  // Shared by concurrent callers (App start + a cold-start tap's telemetry)
  private initPromise: Promise<void> | null = null;

  constructor() {
    this.functionUrl = `https://getservertime-rg22ywldxq-uc.a.run.app`;
  }

  /**
   * Measures once and shares the result. A failed measurement (fallback to
   * the local clock) is not kept: the next call — e.g. a takeover session
   * starting — tries again.
   */
  initialize(): Promise<void> {
    this.initPromise ??= this.measure().finally(() => {
      if (this.fallback) this.initPromise = null;
    });
    return this.initPromise;
  }

  private async measure() {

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
          age < OFFSET_TTL_MS
        ) {
          this.offsetFromServer = offset;
          this.measuredAt = measuredAt;
          this.rttMs = typeof rttMs === "number" ? rttMs : null;
          this.samples = typeof samples === "number" ? samples : 0;
          this.isInitialized = true;
          return;
        }
      }
    } catch {
      // Bad cache — fall through to a fresh measurement
    }

    let bestRtt = Infinity;
    let samples = 0;
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      try {
        const start = Date.now();
        const response = await fetch(this.functionUrl, { cache: "no-store" });
        const end = Date.now();
        const data = await response.json();
        if (!data.success || typeof data.serverTime !== "number") continue;

        samples++;
        const rtt = end - start;
        if (rtt >= bestRtt) continue;
        bestRtt = rtt;
        // Applied as soon as it improves, so a countdown running during the
        // measurement already uses the best offset so far
        this.offsetFromServer = data.serverTime + rtt / 2 - end;
        this.rttMs = rtt;
        this.measuredAt = Date.now();
        this.fallback = false;
        this.isInitialized = true;
      } catch (error) {
        console.log("Server time sample failed:", error);
      }
    }
    this.samples = samples;

    if (samples === 0) {
      console.log("Failed to sync time with Firebase server");
      this.offsetFromServer = 0; // Fallback to local time
      this.fallback = true;
      this.isInitialized = true;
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
      samples: this.samples,
    };
  }

  isReady(): boolean {
    return this.isInitialized;
  }
}

export const timeSync = new FirebaseTimeSync();
