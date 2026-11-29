import { DurableObject } from "cloudflare:workers";
import { history, limits, type Page } from "@cloudflare/playwright";
import { DEFAULT_BROWSER_URL, browserUrl, redact, safePagePath } from "./browser/security";
import type { BrowserProfileName } from "./browser-profiles.ts";
import { getSavedWebsiteRecord, initializeSavedWebsiteProfile, persistSavedWebsiteProfile, savedWebsiteOperationAllowed, savedWebsiteSummary } from "./browser/saved-profile-state";
import {
  browserProfileOperationAllowed, browserProfileRequiresPreflight, ensureBrowserProfile,
  readBrowserProfileSummary, requireProfileOrigin,
  verifyAndPersistBrowserProfile,
} from "./browser/profile-state";
import { siteAccessCredentialsReady } from "./site-access";
import type { Command, Env, BrowserCommandResult } from "./contracts";
import type { BrowserDevice } from "./browser-device";
import { WorkspaceFileTransfers } from "./browser-transfers";
import { readSafeBrowserHistory, readSafeBrowserLimits, isOriginalPageMissing } from "./browser-recovery";
import { openBrowser, restoreBrowser, closeBrowser, tabsBrowser, rememberSelectedPageIdentity,
  type BrowserLifecycleDependencies, type BrowserLifecycleState } from "./browser/lifecycle";
import { navigateTo, configuredSiteAccess, installSafetyRouting, navigationCommand, type NavigationState } from "./browser/navigation";
import { attachInspection, inspectionCommand, type InspectionState } from "./browser/inspection";
import { attachDialogHandling, interactionCommand, type InteractionState } from "./browser/interactions";
import { artifactCommand, recordingCommand } from "./browser/artifacts";
import { structuredHandoff, closeHandoff, liveView, type HandoffState } from "./browser/handoff";
import { BROWSER_RUNTIME_EPOCH, requireRuntimeEpoch } from "./runtime-epoch";
import { handoffBlocksOperation, isPendingHumanHandoff, type HumanHandoffRecord } from "./browser-handoff";

type Result = { ok: true; data: unknown; image?: string } | { ok: false; error: string };

// One DO = one authenticated operator's browser session. The MCP transport stays stateless.
// Only in-memory browser handles are ephemeral. Official Browser Run session IDs
// are persisted in DO storage and reattached after eviction; expired sessions
// are not silently replaced until an explicit browser_open.
export class CrmBrowserSession extends DurableObject<Env> {
  private readonly lifecycle: BrowserLifecycleState = {
    browser: null,
    context: null,
    page: null,
    browserSessionId: null,
    recordingEnabled: false,
    recoveredPageMissing: false,
    tabIds: new Map<Page, string>(),
  };
  private readonly transfers = new WorkspaceFileTransfers();
  private nextOperation: Promise<void> = Promise.resolve();
  private pendingOperations = 0;
  private readonly navigation: NavigationState = { ownerDirectedSiteNavigationOrigin: null };
  private readonly interactions: InteractionState = { acceptingDialog: false, lastFailureScreenshot: null };
  private readonly handoff: HandoffState = { cdp: null };
  private readonly inspection: InspectionState = { consoleLog: [], requestStartedAt: new WeakMap(), requestLog: [] };

  private async navigateTo(destination: string, runDeadline?: number) {
    const profile = await this.ctx.storage.get<BrowserProfileName>("browser_profile");
    const saved = await getSavedWebsiteRecord(this.ctx.storage);
    if (saved && new URL(destination).origin !== saved.profile.origin) throw new Error("BROWSER_PROFILE_ORIGIN_MISMATCH");
    return navigateTo(this.lifecycle.page, this.navigation, this.env, destination, runDeadline, profile ?? Boolean(saved));
  }

  private lifecycleDependencies(): BrowserLifecycleDependencies {
    return {
      state: this.lifecycle,
      binding: this.env.BROWSER,
      storage: this.ctx.storage,
      profileOrigin: this.env.SITE_ACCESS_ORIGIN,
      installSafetyRouting: async context => {
        const profile = await this.ctx.storage.get<BrowserProfileName>("browser_profile");
        await installSafetyRouting(context, this.env, this.navigation, this.lifecycle,
          page => this.attachPage(page), profile ?? Boolean(await getSavedWebsiteRecord(this.ctx.storage)));
      },
      attachPage: page => this.attachPage(page),
      navigateTo: destination => this.navigateTo(destination),
      validateDestination: async (destination, profile) => {
        const saved = await getSavedWebsiteRecord(this.ctx.storage);
        if (!siteAccessCredentialsReady(destination, configuredSiteAccess(this.env, profile ?? Boolean(saved)))) {
          throw new Error("BROWSER_SITE_ACCESS_CREDENTIALS_REQUIRED");
        }
      },
      beforeClose: () => closeHandoff(this.handoff),
      afterClose: () => {
        this.interactions.lastFailureScreenshot = null;
        this.interactions.acceptingDialog = false;
        this.navigation.ownerDirectedSiteNavigationOrigin = null;
        this.inspection.requestLog = [];
        this.inspection.consoleLog = [];
        this.transfers.clear();
      },
    };
  }

  private async rememberSelectedPageIdentity() {
    await rememberSelectedPageIdentity(this.lifecycle, this.ctx.storage);
  }

  private async restore() {
    await restoreBrowser(this.lifecycleDependencies());
  }

  private attachPage(page: Page) {
    if (this.lifecycle.tabIds.has(page)) return;
    this.lifecycle.tabIds.set(page, crypto.randomUUID());
    page.on("close", () => {
      this.lifecycle.tabIds.delete(page);
      if (this.lifecycle.page === page) {
        this.lifecycle.page = this.lifecycle.context?.pages().find(p => !p.isClosed()) ?? null;
      }
    });
    attachInspection(page, this.inspection);
    attachDialogHandling(page, this.interactions);
  }

  private async open(path: string = DEFAULT_BROWSER_URL, recording: boolean = false,
      requestedDevice?: BrowserDevice, profile?: BrowserProfileName) {
    if (profile && profile !== "incognito") {
      const origin = requireProfileOrigin(this.env.SITE_ACCESS_ORIGIN);
      if (new URL(browserUrl(path)).origin !== origin) {
        throw new Error("BROWSER_PROFILE_ORIGIN_MISMATCH");
      }
    }
    return openBrowser(this.lifecycleDependencies(), path, recording, requestedDevice, profile);
  }

  private async close() {
    await closeBrowser(this.lifecycleDependencies());
  }

  private async execute(command: Command, runDeadline?: number): Promise<BrowserCommandResult> {
    // The lightweight probe must NOT initialize a profile or touch browser storage.
    if (command.op === "runtime") return this.executeCommand(command, runDeadline);
    // A conclusively expired Browser Run cannot still host a human handoff.
    // Restore only on an explicit Open, never cancel a live human handoff.
    let activeHandoff = await this.ctx.storage.get<HumanHandoffRecord>("browser_handoff");
    if (command.op === "open" && isPendingHumanHandoff(activeHandoff?.status)) {
      try {
        await this.restore();
      } catch (error) {
        // A missing original page ends the old handoff. Only explicit Open may
        // close that lost session and acquire a replacement; other failures
        // preserve the pending handoff and fail closed.
        if (!isOriginalPageMissing(error)) throw error;
      }
      activeHandoff = await this.ctx.storage.get<HumanHandoffRecord>("browser_handoff");
    }
    const handoffPending = isPendingHumanHandoff(activeHandoff?.status) &&
      !(command.op === "open" && this.lifecycle.recoveredPageMissing);
    if (handoffBlocksOperation(activeHandoff?.status, command.op, this.lifecycle.recoveredPageMissing)) {
      throw new Error("BROWSER_HANDOFF_WAITING_FOR_HUMAN");
    }
    const storedProfile = await this.ctx.storage.get<BrowserProfileName>("browser_profile");
    if (command.profile && storedProfile && command.profile !== storedProfile) {
      throw new Error("BROWSER_PROFILE_IDENTITY_MISMATCH");
    }
    const profile = command.profile ?? storedProfile;
    let saved = await getSavedWebsiteRecord(this.ctx.storage);
    if (command.savedProfile) {
      if (profile || command.op !== "open" || command.recording) throw new Error("BROWSER_PROFILE_MODE_INVALID");
      saved = await initializeSavedWebsiteProfile(this.ctx.storage, command.savedProfile);
    }
    if (saved) {
      if (profile || (command.op === "open" && command.recording)) throw new Error("BROWSER_PROFILE_MODE_INVALID");
      if (command.op === "open" && new URL(browserUrl(command.url ?? DEFAULT_BROWSER_URL)).origin !== saved.profile.origin)
        throw new Error("BROWSER_PROFILE_ORIGIN_MISMATCH");
      if (!savedWebsiteOperationAllowed(saved, command.op)) throw new Error("BROWSER_PROFILE_OPERATION_UNAVAILABLE");
      if (command.op === "session") return { data: { profile: savedWebsiteSummary(saved) } };
      // Refresh the persisted site-scoped storage immediately before an
      // explicit close. A completed human handoff is the authorization to
      // persist; a later close merely captures legitimate same-origin cookie
      // rotation/refreshes from that already-authorized context.
      if (command.op === "close" && !handoffPending) {
        try {
          if (!this.lifecycle.context) await this.restore();
          saved = await persistSavedWebsiteProfile(this.ctx.storage, saved, this.lifecycle.context, true);
        } catch { /* Close must release the browser even if profile capture fails. */ }
      }
      const result = await this.executeCommand(command, runDeadline);
      if (command.op === "handoff" && command.handoffAction === "status" &&
          (result.data as { state?: string } | null)?.state === "completed") {
        saved = await persistSavedWebsiteProfile(this.ctx.storage, saved, this.lifecycle.context);
      }
      const data = result.data !== null && typeof result.data === "object" && !Array.isArray(result.data)
        ? { ...result.data, profile: savedWebsiteSummary(saved) }
        : { result: result.data, profile: savedWebsiteSummary(saved) };
      return { ...result, data };
    }
    if (profile) await ensureBrowserProfile(this.ctx.storage, profile);

    if (profile && profile !== "incognito") {
      const current = await readBrowserProfileSummary(this.ctx.storage, profile);
      if (!browserProfileOperationAllowed(current.status, command.op)) {
        throw new Error("BROWSER_PROFILE_NOT_READY:" + current.status);
      }
      // Verify a previously-ready human identity before any browser action.
      // This prevents a switched/expired account from receiving CRM mutations.
      if (browserProfileRequiresPreflight(current.status, command.op)) {
        // After DO eviction the in-memory context is empty. Reattach the exact
        // saved Browser Run context BEFORE identity verification and before
        // any protected page read/action; never trust a persisted ready flag
        // as a substitute for checking the live human session.
        await this.restore();
        const verified = await verifyAndPersistBrowserProfile(
          profile, this.lifecycle.context, this.ctx.storage, this.env.SITE_ACCESS_ORIGIN, true,
        );
        if (verified.status !== "ready") {
          throw new Error("BROWSER_PROFILE_NOT_READY:" + verified.status);
        }
      }
    }

    if (profile && profile !== "incognito" && command.op === "close") {
      const current = await readBrowserProfileSummary(this.ctx.storage, profile);
      if (current.status === "ready" && !handoffPending) {
        try {
          if (!this.lifecycle.context) await this.restore();
          await verifyAndPersistBrowserProfile(
            profile, this.lifecycle.context, this.ctx.storage, this.env.SITE_ACCESS_ORIGIN,
          );
        } catch { /* Always release the original Browser Run, retaining last saved state. */ }
      }
    }

    const result = await this.executeCommand(
      profile ? { ...command, profile } : command, runDeadline,
    );
    if (!profile) return result;

    if (profile !== "incognito" && command.op !== "close") {
      const current = await readBrowserProfileSummary(this.ctx.storage, profile);
      const handoffCompleted = command.op === "handoff" && command.handoffAction === "status" &&
        result.data !== null && typeof result.data === "object" &&
        (result.data as Record<string, unknown>).state === "completed";
      if (handoffCompleted || (!handoffPending && command.op !== "handoff" &&
          (command.op === "session" || command.op === "open" || current.status === "ready"))) {
        await verifyAndPersistBrowserProfile(
          profile, this.lifecycle.context, this.ctx.storage, this.env.SITE_ACCESS_ORIGIN,
        );
      }
    }

    const summary = await readBrowserProfileSummary(this.ctx.storage, profile);
    const data = result.data !== null && typeof result.data === "object" && !Array.isArray(result.data)
      ? { ...(result.data as Record<string, unknown>), profile: summary }
      : { result: result.data, profile: summary };
    return { ...result, data };
  }

  private async executeCommand(command: Command, runDeadline?: number): Promise<BrowserCommandResult> {
    // The lightweight probe must NOT launch, restore or mutate a browser.
    if (command.op === "runtime") return { data: { epoch: BROWSER_RUNTIME_EPOCH } };
    const activeHandoff = await this.ctx.storage.get<HumanHandoffRecord>("browser_handoff");
    if (handoffBlocksOperation(activeHandoff?.status, command.op, this.lifecycle.recoveredPageMissing)) {
      // No agent actions may race an active human operator. Explicit Open
      // is allowed only after the original page is proven lost; lifecycle then
      // closes the old provider session before acquiring a replacement.
      throw new Error("BROWSER_HANDOFF_WAITING_FOR_HUMAN");
    }
    if (command.op === "open") return {
      data: await this.open(command.url, command.recording ?? false, command.device, command.profile),
    };
    if (command.op === "close") {
      await this.close();
      return { data: { state: "closed" } };
    }
    let needsReopen = false;
    try {
      await this.restore();
    } catch (error) {
      if ((command.op !== "status" &&
           !(command.op === "handoff" && command.handoffAction === "status")) ||
          !isOriginalPageMissing(error)) throw error;
      needsReopen = true;
    }
    if (command.op === "recording") {
      return recordingCommand(command, this.env, this.ctx.storage, this.transfers, this.lifecycle.browserSessionId);
    }
    if (command.op === "status") return {
      data: {
        state: needsReopen ? "needs_reopen" :
          this.lifecycle.page && !this.lifecycle.page.isClosed() ? "open" : "closed",
        path: this.lifecycle.page && !this.lifecycle.page.isClosed() ? safePagePath(this.lifecycle.page.url()) : null,
        recording: this.lifecycle.recordingEnabled,
        device: await this.ctx.storage.get<BrowserDevice>("browser_device") ?? null,
        humanHandoff: (await this.ctx.storage.get<HumanHandoffRecord>("browser_handoff"))?.status ?? null,
        lastRecordedSessionId: await this.ctx.storage.get<string>("last_recording_session_id") ?? null,
        // Official @cloudflare/playwright /v1/limits readback. No Browser Run
        // acquire, no connection, no full provider session IDs in MCP output.
        providerLimits: await readSafeBrowserLimits(() => limits(this.env.BROWSER)),
        providerHistory: await readSafeBrowserHistory(() => history(this.env.BROWSER)),
      },
    };
    if (command.op === "handoff") {
      if (command.handoffAction === "status" && needsReopen) {
        return { data: { state: "needs_reopen", handoff: "unconfirmed" } };
      }
      return { data: await structuredHandoff(command, this.ctx, this.lifecycle, this.handoff) };
    }
    if (command.op === "tabs") return tabsBrowser(this.lifecycleDependencies(), command, command.profile);
    const page = this.lifecycle.page;
    if (!page || page.isClosed()) throw new Error("CRM_BROWSER_NOT_OPEN");

    switch (command.op) {
      case "navigate": case "reload": case "back": case "forward":
        return navigationCommand(page, command, (destination, deadline) => this.navigateTo(destination, deadline), runDeadline);
      case "inspect": case "frames": case "snapshot": case "screenshot": case "console": case "session":
        return inspectionCommand(page, command, this.inspection, this.interactions.lastFailureScreenshot);
      case "visual": case "file":
        return artifactCommand(page, command, this.ctx.storage, this.transfers, this.lifecycle.context);
      case "live_view":
        return liveView(this.lifecycle, this.env.BROWSER);
      case "execute": case "viewport": case "wait": case "assert": case "run":
      case "scroll": case "press": case "click": case "double_click": case "fill": case "select":
      case "check": case "uncheck": case "hover": case "drag_to": case "type":
        return interactionCommand(page, command, {
          state: this.interactions,
          execute: (step, deadline) => this.execute(step, deadline),
          selectPopup: async popup => {
            this.attachPage(popup);
            this.lifecycle.page = popup;
            await this.rememberSelectedPageIdentity();
          },
          tabId: popup => this.lifecycle.tabIds.get(popup),
          latestRequests: () => this.inspection.requestLog.slice(-8),
        }, runDeadline);
      default:
        throw new Error("CRM_BROWSER_UNKNOWN_OPERATION");
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/internal") {
      return new Response("Not found", { status: 404 });
    }
    // Commands for one owner share one browser and must not interleave across
    // await points. A bounded FIFO serializes tab changes and all UI actions.
    if (this.pendingOperations >= 8) {
      return Response.json({ ok: false, error: "BROWSER_BUSY" }, { status: 429 });
    }
    this.pendingOperations++;
    const previous = this.nextOperation;
    let release!: () => void;
    this.nextOperation = new Promise<void>(resolve => { release = resolve; });
    await previous;
    let result: Result;
    try {
      const command = await request.json() as Command;
      if (command.op !== "runtime") requireRuntimeEpoch(command.expectedRuntimeEpoch);
      const { data, image } = await this.execute(command);
      result = { ok: true, data, ...(image ? { image } : {}) };
    } catch (error) {
      result = { ok: false, error: redact(error instanceof Error ? error.message : error) };
    } finally {
      this.pendingOperations--;
      release();
    }
    return Response.json(result);
  }
}
