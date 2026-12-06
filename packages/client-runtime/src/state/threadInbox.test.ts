import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createInboxReturnTracker,
  isThreadAwaitingUser,
  isThreadUnseenDone,
  isThreadWorking,
  sortInboxThreadsByReturn,
} from "./threadInbox.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";

const environmentId = EnvironmentId.make("environment-1");

function thread(id: string, working: boolean) {
  return {
    id: ThreadId.make(id),
    environmentId,
    createdAt: "2026-06-01T00:00:00.000Z",
    unsettledAt: null,
    latestRun: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: working
      ? {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-06-01T00:00:00.000Z",
        }
      : null,
  };
}

describe("createInboxReturnTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  it("stamps a thread when it stops working, but never on the first observation", () => {
    const tracker = createInboxReturnTracker();
    const first = tracker.observe([thread("a", true), thread("b", false)]);
    expect(first.returnedAt(thread("a", true))).toBeUndefined();
    expect(first.returnedAt(thread("b", false))).toBeUndefined();

    const held = tracker.observe([thread("a", false), thread("b", false)]);
    vi.advanceTimersByTime(2_000);
    const second = tracker.observe([thread("a", false), thread("b", false)]);
    expect(second.returnedAt(thread("a", false))).toBeDefined();
    expect(second.returnedAt(thread("b", false))).toBeUndefined();
    expect(tracker.returnedAt(thread("a", false))).toBe(second.returnedAt(thread("a", false)));
    // An earlier observation keeps its answer, so lists built from it stay valid.
    expect(held.isWorking(thread("a", false))).toBe(true);
    expect(held.returnedAt(thread("a", false))).toBeUndefined();
  });

  it("holds only placement, then expires and notifies without another shell event", () => {
    const tracker = createInboxReturnTracker();
    const notify = vi.fn();
    const unsubscribe = tracker.subscribe(notify);
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    expect(isThreadWorking(thread("a", false))).toBe(false);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1_999);
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    expect(tracker.returnedAt(thread("a", false))).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    expect(tracker.returnedAt(thread("a", false))).toBe(12_000);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("cancels a transient return on resume and grants a fresh grace after the next finish", () => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    tracker.observe([thread("a", true)]);
    expect(tracker.isWorking(thread("a", true))).toBe(true);
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_500);
    tracker.observe([thread("a", true)]);
    vi.advanceTimersByTime(1_000);
    expect(tracker.returnedAt(thread("a", true))).toBeUndefined();
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_999);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1);
    expect(tracker.returnedAt(thread("a", false))).toBe(14_500);
  });

  it.each([{ hasPendingApprovals: true }, { pinnedAt: "2026-06-01T00:00:01Z" }])(
    "ends a grace immediately for attention or manual placement: %j",
    (change) => {
      const tracker = createInboxReturnTracker();
      tracker.observe([thread("a", true)]);
      tracker.observe([thread("a", false)]);
      tracker.observe([{ ...thread("a", false), ...change }]);
      expect(tracker.isWorking(thread("a", false))).toBe(false);
      expect(tracker.returnedAt(thread("a", false))).toBe(10_000);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps manual placement until the next return, even above a thread moved to the top", () => {
    const moved = {
      ...thread("moved", false),
      activeOrderKey: "t",
      activeOrderAt: "2026-06-02T00:00:00Z",
    };
    const top = { ...moved, id: ThreadId.make("top"), activeOrderKey: "0n" };
    const middle = thread("middle", false);
    expect(sortInboxThreadsByReturn([moved, middle, top])).toEqual([top, middle, moved]);

    const returned = {
      ...moved,
      latestRun: {
        runId: RunId.make("next"),
        status: "completed" as const,
        assistantMessageId: null,
        requestedAt: "2026-06-02T01:00:00Z",
        startedAt: "2026-06-02T01:00:00Z",
        completedAt: "2026-06-02T01:00:01Z",
      },
    };
    expect(sortInboxThreadsByReturn([middle, top, returned])).toEqual([returned, top, middle]);

    const tracker = createInboxReturnTracker();
    vi.setSystemTime(Date.parse(returned.latestRun.completedAt) + 100);
    tracker.observe([{ ...moved, ...thread("moved", true) }]);
    tracker.observe([returned]);
    vi.advanceTimersByTime(2_000);
    expect(tracker.returnedAt(returned)).toBe(Date.parse(returned.latestRun.completedAt));

    // A move after the return wins, even when its server stamp reads older than the return.
    tracker.observe([{ ...returned, activeOrderAt: "2026-06-02T01:00:00Z" }]);
    expect(tracker.returnedAt(returned)).toBeUndefined();
  });

  it("stamps only stable returns and sorts them in their actual return order", () => {
    const tracker = createInboxReturnTracker();
    const a = { ...thread("a", false), createdAt: "1970-01-01T00:00:00Z" };
    const b = { ...thread("b", false), createdAt: "1970-01-01T00:00:00Z" };
    tracker.observe([thread("a", true), thread("b", true)]);
    tracker.observe([a, thread("b", true)]);
    vi.advanceTimersByTime(500);
    tracker.observe([a, b]);
    vi.advanceTimersByTime(1_500);
    expect(tracker.returnedAt(a)).toBe(12_000);
    expect(tracker.returnedAt(b)).toBeUndefined();
    vi.advanceTimersByTime(500);
    expect(sortInboxThreadsByReturn([a, b], tracker.returnedAt).map((entry) => entry.id)).toEqual([
      "b",
      "a",
    ]);
  });
});

describe("resolveThreadListStatus", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const idle = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null };

  it("prioritizes awaiting input over a running runtime, below approval", () => {
    expect(
      resolveThreadListStatus({
        ...idle,
        hasPendingUserInput: true,
        runtime,
        blockedOnThreadWait: true,
      }),
    ).toBe("input");
    expect(
      resolveThreadListStatus({
        ...idle,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
        blockedOnThreadWait: true,
        runtime,
      }),
    ).toBe("approval");
  });

  it("reports worktree setup as preparing, and failed only while the latest run failed", () => {
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "preparing" as const },
      }),
    ).toBe("preparing");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe("failed");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "completed" as const, lastError: "persisted" },
      }),
    ).toBe("ready");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "idle" as const, lastError: "persisted" },
      }),
    ).toBe("waiting");
  });
});

describe("isThreadUnseenDone", () => {
  const completed = {
    ...thread("done", false),
    lastVisitedAt: "2026-06-01T01:00:00.000Z",
    latestRun: {
      runId: RunId.make("run:done"),
      status: "completed" as const,
      requestedAt: "2026-06-01T01:00:00.000Z",
      startedAt: "2026-06-01T01:00:00.000Z",
      completedAt: "2026-06-01T02:00:00.000Z",
      assistantMessageId: null,
    },
  };

  it("matches completed runs that finished after the user last visited the thread", () => {
    expect(isThreadUnseenDone(completed)).toBe(true);
    expect(isThreadUnseenDone({ ...completed, lastVisitedAt: "2026-06-01T02:00:00.000Z" })).toBe(
      false,
    );
    expect(isThreadUnseenDone({ ...completed, lastVisitedAt: null })).toBe(false);
    expect(isThreadUnseenDone(completed, "2026-06-01T03:00:00.000Z")).toBe(false);
    expect(
      isThreadUnseenDone({ ...completed, lastVisitedAt: undefined }, "2026-06-01T01:30:00.000Z"),
    ).toBe(true);
  });

  it("includes unseen failed runs, including usage-limit failures, until visited", () => {
    const failedRun = { ...completed.latestRun, status: "failed" as const };
    const failedRuntime = {
      status: "failed" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit" as const,
      updatedAt: "2026-06-01T02:00:00.000Z",
    };
    expect(isThreadUnseenDone({ ...completed, latestRun: failedRun })).toBe(true);
    expect(isThreadUnseenDone({ ...completed, latestRun: failedRun, runtime: failedRuntime })).toBe(
      true,
    );
    expect(
      isThreadUnseenDone({
        ...completed,
        latestRun: failedRun,
        lastVisitedAt: "2026-06-01T03:00:00.000Z",
      }),
    ).toBe(false);
    // A runtime failure after a completed run cannot be dated, so a visit could not clear it.
    expect(isThreadUnseenDone({ ...completed, runtime: failedRuntime })).toBe(false);
  });

  it("excludes interrupted, cancelled, rolled back, or attention-needing threads", () => {
    expect(
      isThreadUnseenDone({
        ...completed,
        latestRun: { ...completed.latestRun, status: "rolled_back" as const },
      }),
    ).toBe(false);
    expect(
      isThreadUnseenDone({
        ...completed,
        latestRun: { ...completed.latestRun, status: "interrupted" as const },
      }),
    ).toBe(false);
    expect(
      isThreadUnseenDone({
        ...completed,
        latestRun: { ...completed.latestRun, status: "cancelled" as const },
      }),
    ).toBe(false);
    expect(isThreadUnseenDone({ ...completed, hasPendingApprovals: true })).toBe(false);
    expect(isThreadUnseenDone({ ...completed, hasPendingUserInput: true })).toBe(false);
    expect(isThreadUnseenDone({ ...completed, pendingSubagentRequest: "approval" })).toBe(false);
    expect(isThreadUnseenDone({ ...completed, pendingGuestMessageCount: 1 })).toBe(false);
  });
});

describe("isThreadAwaitingUser", () => {
  const base = { ...thread("waiting-on-user", false) };

  it("matches approvals, questions, sub-agent requests, and guest messages", () => {
    expect(isThreadAwaitingUser(base)).toBe(false);
    expect(isThreadAwaitingUser({ ...base, hasPendingApprovals: true })).toBe(true);
    expect(isThreadAwaitingUser({ ...base, hasPendingUserInput: true })).toBe(true);
    expect(isThreadAwaitingUser({ ...base, pendingSubagentRequest: "approval" })).toBe(true);
    expect(isThreadAwaitingUser({ ...base, pendingGuestMessageCount: 1 })).toBe(true);
  });
});
