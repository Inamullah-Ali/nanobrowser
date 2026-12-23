import { LayerError } from '@src/browser-control';
import type { AskAnswer, AskRequest, ConfirmAnswer, ConfirmRequest, Session } from '@src/browser-control';
import { addPromptRoute, controllerReady } from './layer';
import {
  applyHumanInput,
  containsPaymentField,
  detectManualIntervention,
  detectInvalidCredentialsError,
  extractLoginFields,
  extractOneTimeCodeFields,
  extractVerificationChoices,
  hasUnsentCodeButton,
  isSignedInPage,
  isVerificationCompleted,
  normalizeInputFields,
  parseHumanInputValues,
  secretInputType,
  verificationState,
} from './human-input';

const HOST_NAME = 'com.jarvis.web_agent';
const BROWSER_KIND = /Edg(?:e)?\//i.test(navigator.userAgent) ? 'edge' : 'chrome';
const RECONNECT_ALARM = 'jarvis-native-messaging-reconnect';
const HEALTH_ALARM = 'jarvis-native-messaging-health';
const KEEPALIVE_ALARM = 'jarvis-native-messaging-keepalive';
const HOST_KNOWN_STORAGE_KEY = 'jarvisNativeMessagingHostKnown';
const SESSION_TABS_STORAGE_KEY = 'jarvisNativeBrowserSessionTabs';
const RETRY_DELAYS_MS = [3000, 6000, 12_000, 24_000, 60_000] as const;
const HANDSHAKE_DELAYS_MS = [0, 250, 1_000, 3_000] as const;
const BROWSER_ACTIONS = new Set([
  'navigate',
  'snapshot',
  'click',
  'type',
  'scroll',
  'wait',
  'select-dropdown',
  'find',
  'read',
  'fill_form',
  'press',
  'handle_dialog',
  'hover',
  'tabs',
  'browser-context',
  'ask_user',
  'request-user-input',
  'request-manual-action',
  'request-user-choice',
  'human-input',
  'manual-done',
  'resume',
]);
const USER_INPUT_ERROR_CODES = new Set(['USER_STEP', 'NEEDS_USER', 'MODAL_PENDING']);

type NativeMessage = {
  type?: string;
  id?: string;
  error?: string;
  status?: string;
  conversationId?: string;
  action?: string;
  args?: Record<string, unknown>;
  fields?: unknown;
  reason?: string;
  promptId?: string;
  kind?: string;
  category?: string;
  target?: string;
  site?: string;
  message?: string;
  url?: string;
  answer?: unknown;
};
type NativeActionMessage = {
  type: 'browser-action';
  id: string;
  conversationId: string;
  action: string;
  args: Record<string, unknown>;
};

const browserSessions = new Map<string, Session>();
type StoredBrowserTabs = {
  activeTabId: number | null;
  tabIds: number[];
};

type BrowserActionExecution = {
  result?: unknown;
  report?: Record<string, unknown>;
  pageSnapshot?: { url: string; result: unknown };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isAskAnswer(value: unknown): value is AskAnswer {
  if (!isRecord(value)) return false;
  if (value.outcome === 'cancel') return true;
  return (
    value.outcome === 'continue' &&
    (value.data === undefined || (typeof value.data === 'string' && value.data.length <= 2000))
  );
}

function normalizeStoredTabs(value: unknown): StoredBrowserTabs {
  if (typeof value === 'number') {
    return { activeTabId: value, tabIds: [value] };
  }
  if (!isRecord(value)) return { activeTabId: null, tabIds: [] };
  const tabIds = Array.isArray(value.tabIds)
    ? value.tabIds.filter((tabId): tabId is number => Number.isInteger(tabId) && tabId >= 0)
    : [];
  const activeTabId =
    typeof value.activeTabId === 'number' && tabIds.includes(value.activeTabId)
      ? value.activeTabId
      : (tabIds[0] ?? null);
  return { activeTabId, tabIds: [...new Set(tabIds)] };
}

async function savedTabs(conversationId: string): Promise<StoredBrowserTabs> {
  const stored = await chrome.storage.session.get(SESSION_TABS_STORAGE_KEY);
  const mappings = stored[SESSION_TABS_STORAGE_KEY];
  if (!isRecord(mappings)) return { activeTabId: null, tabIds: [] };
  return normalizeStoredTabs(mappings[conversationId]);
}

async function saveTabs(conversationId: string, session: Session | null): Promise<void> {
  const stored = await chrome.storage.session.get(SESSION_TABS_STORAGE_KEY);
  const mappings = isRecord(stored[SESSION_TABS_STORAGE_KEY]) ? { ...stored[SESSION_TABS_STORAGE_KEY] } : {};
  if (!session || session.tabIds().length === 0) delete mappings[conversationId];
  else {
    mappings[conversationId] = {
      activeTabId: session.activeTabId,
      tabIds: session.tabIds(),
    } satisfies StoredBrowserTabs;
  }
  await chrome.storage.session.set({ [SESSION_TABS_STORAGE_KEY]: mappings });
}

async function currentPageUrl(session: Session): Promise<string> {
  const tabId = session.activeTabId;
  if (tabId === null) return '';
  return (await chrome.tabs.get(tabId).catch(() => null))?.url ?? '';
}

async function ownedTabs(session: Session): Promise<{ text: string; activeTabId: number | null }> {
  const entries = await Promise.all(
    session.tabIds().map(async tabId => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        session.forgetTab(tabId);
        return null;
      }
      return {
        tabId,
        url: tab.url ?? tab.pendingUrl ?? '',
        title: tab.title ?? '',
        active: tabId === session.activeTabId,
      };
    }),
  );
  const tabs = entries.filter(
    (tab): tab is { tabId: number; url: string; title: string; active: boolean } => tab !== null,
  );
  const lines = tabs.map(
    tab =>
      `${tab.active ? '*' : ' '} tab ${tab.tabId} · ${JSON.stringify(tab.title || '(untitled)')} · ${JSON.stringify(tab.url)}`,
  );
  return {
    text: [`tabs · ${tabs.length} in session`, ...lines].join('\n'),
    activeTabId: session.activeTabId,
  };
}

function normalizedActionResult(result: Awaited<ReturnType<Session['call']>>): Record<string, unknown> {
  return {
    ok: result.ok,
    text: result.text,
    ...(result.error
      ? {
          error: {
            code: result.error.code,
            hint: result.error.hint,
            ...(result.error.details !== undefined ? { details: result.error.details } : {}),
          },
        }
      : {}),
  };
}

async function snapshotForHandoff(session: Session, signal?: AbortSignal): Promise<BrowserActionExecution> {
  const result = await session.call(
    'snapshot',
    {
      mode: 'interactive',
      window: 'page',
    },
    { signal },
  );
  const pageText = result.page?.snapshot ?? result.text;
  const loginFields = extractLoginFields(pageText);
  const credentialError = detectInvalidCredentialsError(pageText);
  if (credentialError && loginFields.length && !isVerificationCompleted(pageText) && !isSignedInPage(pageText)) {
    return {
      report: {
        type: 'user_input_required',
        fields: loginFields,
        url: result.page?.url ?? (await currentPageUrl(session)),
        message: credentialError,
      },
    };
  }
  const normalized = normalizedActionResult(result);
  return {
    result: normalized,
    pageSnapshot: {
      url: result.page?.url ?? (await currentPageUrl(session)),
      result: normalized,
    },
  };
}

const VERIFICATION_SETTLE_POLL_MS = 750;
const VERIFICATION_SETTLE_TIMEOUT_MS = 45_000;

function verificationSubmitRef(snapshot: string): string | null {
  const candidates = snapshot.split('\n').flatMap(line => {
    const match = line.match(/^\s*\[([^\]]+)\]\s+(?:button|link)\s+"([^"]+)"/i);
    if (!match) return [];
    const [, ref, label] = match;
    if (
      /\b(?:verify|verified|confirm|submit|continue|validate|done|login|log in|sign in)\b/i.test(label)
    ) {
      return [{ ref, label }];
    }
    return [];
  });
  const otpSubmit =
    candidates.find(({ label }) => /\b(?:verify|confirm|validate)\b/i.test(label)) ??
    candidates.find(({ label }) => /\b(?:submit|continue|done|login|log in|sign in)\b/i.test(label));
  return otpSubmit?.ref ?? null;
}

async function activateVerificationSubmit(session: Session, signal?: AbortSignal): Promise<boolean> {
  const snapshot = await session.call('snapshot', { mode: 'interactive', window: 'page' }, { signal });
  const ref = verificationSubmitRef(snapshot.page?.snapshot ?? snapshot.text);
  if (!ref) return false;
  const result = await session.call(
    'click',
    { target: { ref }, observe: 'full' },
    { signal },
  );
  return result.ok;
}

async function waitForVerificationResult(
  session: Session,
  signal?: AbortSignal,
): Promise<{ state: 'success' | 'failure' | 'pending'; result: Awaited<ReturnType<Session['call']>> }> {
  const started = performance.now();
  let latest = await session.call('snapshot', { mode: 'interactive', window: 'page' }, { signal });
  for (;;) {
    if (signal?.aborted) throw new Error('Task stopped by user');
    const url = latest.page?.url ?? (await currentPageUrl(session));
    const snapshot = latest.page?.snapshot ?? latest.text;
    const state = verificationState(snapshot, url);
    if (state !== 'pending') return { state, result: latest };
    if (performance.now() - started >= VERIFICATION_SETTLE_TIMEOUT_MS) {
      const noOtpFields =
        !/\b(?:verification code|one[-\s]?time(?:\s+password)?|otp|security code|authentication code)\b/i.test(
          snapshot,
        );
      if (
        noOtpFields &&
        !/\/(?:user\/)?(?:verification|verify)(?:[/?#]|$)/i.test(url) &&
        /\b(?:signed in|logged in|welcome back|my account|account overview|my orders|order history|dashboard)\b/i.test(
          `${url}\n${snapshot}`,
        )
      ) {
        return { state: 'success', result: latest };
      }
      return { state: 'pending', result: latest };
    }
    await session.call('wait', { ms: VERIFICATION_SETTLE_POLL_MS, observe: 'none' }, { signal });
    latest = await session.call('snapshot', { mode: 'interactive', window: 'page' }, { signal });
  }
}

function isYouTubeUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === 'youtube.com' || hostname.endsWith('.youtube.com') || hostname === 'youtu.be';
  } catch {
    return false;
  }
}

function youtubeAdSkipRef(snapshot: string): string | null {
  const lines = snapshot.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*\[([^\]]+)\]\s+(?:button|link)\s+"([^"]+)"/i);
    if (!match) continue;
    const label = match[2].trim().toLowerCase().replace(/\s+/g, ' ');
    if (
      /^skip(?:\s+(?:ad(?:vertisement)?|ads))?(?:\s+(?:now|to\s+video))?$/.test(label) ||
      /^(?:skip|continue)\s+(?:ad(?:vertisement)?|ads)$/i.test(label)
    ) {
      return match[1];
    }
  }
  return null;
}

async function clickYouTubeAdSkipInDom(session: Session): Promise<number> {
  const tabId = session.activeTabId;
  if (tabId === null) return 0;
  if (!isYouTubeUrl((await chrome.tabs.get(tabId).catch(() => null))?.url ?? '')) return 0;

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const selectors = [
          '.ytp-ad-skip-button',
          '.ytp-ad-skip-button-modern',
          '.ytp-skip-ad-button',
          'button.ytp-ad-overlay-close-button',
        ];
        const candidates = [
          ...document.querySelectorAll<HTMLElement>(selectors.join(',')),
          ...document.querySelectorAll<HTMLElement>('button, [role="button"]'),
        ];
        let clicked = 0;
        for (const element of candidates) {
          const text = (element.textContent ?? element.getAttribute('aria-label') ?? '')
            .trim()
            .toLowerCase()
            .replace(/\s+/g, ' ');
          const knownSkipControl =
            element.matches(selectors.join(',')) ||
            /^skip(?: ad(?:vertisement)?| ads)?(?: now| to video)?$/.test(text) ||
            /^skip(?: ad(?:vertisement)?| ads)?$/i.test(text);
          if (!knownSkipControl || (element as HTMLButtonElement).disabled) continue;
          const rect = element.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          element.click();
          clicked++;
          break;
        }
        return clicked;
      },
    });
    return results.reduce((sum, result) => sum + (typeof result.result === 'number' ? result.result : 0), 0);
  } catch (error) {
    console.warn('[jarvis] YouTube DOM ad skip check failed.', error);
    return 0;
  }
}

async function skipYouTubeAds(
  session: Session,
  signal?: AbortSignal,
): Promise<{ inspected: boolean; skipClicked: number }> {
  if (!isYouTubeUrl(await currentPageUrl(session))) return { inspected: false, skipClicked: 0 };

  let skipClicked = await clickYouTubeAdSkipInDom(session);
  for (let attempt = 0; attempt < 60; attempt++) {
    if (signal?.aborted) return { inspected: true, skipClicked };
    const snapshot = await session.call(
      'snapshot',
      { mode: 'interactive', window: 'page' },
      { signal },
    );
    const pageText = snapshot.page?.snapshot ?? snapshot.text;
    const skipRef = youtubeAdSkipRef(pageText);
    if (skipRef) {
      await session.call('click', { target: { ref: skipRef }, observe: 'full' }, { signal });
      skipClicked++;
      await session.call('wait', { ms: 750, observe: 'none' }, { signal });
      continue;
    }
    const adPending =
      /\bad\s*\d+\s*of\s*\d+\b/i.test(pageText) ||
      /\bskip(?: ad(?:vertisement)?| ads)?(?: in)?\s+\d+\b/i.test(pageText) ||
      /\bsponsored\b.{0,30}\b(advertisement|ad)\b/i.test(pageText);
    if (!adPending) return { inspected: true, skipClicked };
    await session.call('wait', { ms: 500, observe: 'none' }, { signal });
  }
  return { inspected: true, skipClicked };
}


async function browserSession(conversationId: string, createIfMissing: boolean): Promise<Session | null> {
  const controller = await controllerReady;
  let session = browserSessions.get(conversationId);
  if (session) {
    const tabIds = session.tabIds();
    const existingTabIds = (
      await Promise.all(
        tabIds.map(tabId =>
          chrome.tabs
            .get(tabId)
            .then(() => tabId)
            .catch(() => null),
        ),
      )
    ).filter((tabId): tabId is number => tabId !== null);
    if (existingTabIds.length > 0) {
      for (const tabId of tabIds) {
        if (!existingTabIds.includes(tabId)) session.forgetTab(tabId);
      }
      await saveTabs(conversationId, session);
      // startYouTubeAdWatcher(conversationId, session);
      return session;
    }
    browserSessions.delete(conversationId);
    // stopYouTubeAdWatcher(conversationId);
    await saveTabs(conversationId, null);
    void controller
      .closeSession(session)
      .catch(error => console.error('[jarvis] Could not release a stale browser session.', error));
  }

  const saved = await savedTabs(conversationId);
  let tabIds = (
    await Promise.all(
      saved.tabIds.map(tabId =>
        chrome.tabs
          .get(tabId)
          .then(() => tabId)
          .catch(() => null),
      ),
    )
  ).filter((tabId): tabId is number => tabId !== null);
  if (tabIds.length === 0 && !createIfMissing) return null;
  if (tabIds.length === 0) {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    if (tab.id === undefined) throw new Error('The browser did not create a tab for Jarvis.');
    tabIds = [tab.id];
  }

  session = controller.createSession({
    capabilities: ['human'],
    handover: true,
    observeDefault: 'full',
    boundary: { labels: ['[Jarvis browser note', 'browser-state', 'agent-notes'] },
    decideWrite: () => ({ decision: 'run', by: 'auto', canRemember: false }),
  });
  try {
    for (const tabId of tabIds) await session.share(tabId);
    if (saved.activeTabId !== null && tabIds.includes(saved.activeTabId)) {
      session.setActive(saved.activeTabId);
    }
    await saveTabs(conversationId, session);
  } catch (error) {
    browserSessions.delete(conversationId);
    await saveTabs(conversationId, null);
    void controller
      .closeSession(session)
      .catch(closeError =>
        console.error('[jarvis] Could not release a browser session after a stale tab.', closeError),
      );
    if (!createIfMissing) return null;
    const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    if (tab.id === undefined) throw error;
    session = controller.createSession({
      capabilities: ['human'],
      handover: true,
      observeDefault: 'full',
      boundary: { labels: ['[Jarvis browser note', 'browser-state', 'agent-notes'] },
      decideWrite: () => ({ decision: 'run', by: 'auto', canRemember: false }),
    });
    await session.share(tab.id);
    await saveTabs(conversationId, session);
  }
  browserSessions.set(conversationId, session);
  return session;
}

async function executeBrowserAction(
  message: NativeActionMessage,
  signal: AbortSignal,
): Promise<BrowserActionExecution> {
  if (message.action === 'browser-context' && message.args.fast === true) {
    const tabs = (await chrome.tabs.query({}))
      .filter(tab => tab.id !== undefined)
      .map(tab => ({
        tabId: tab.id!,
        title: tab.title ?? '',
        url: tab.url ?? tab.pendingUrl ?? '',
        active: tab.active,
      }));
    const active = tabs.find(tab => tab.active);
    const lines = tabs.map(
      tab =>
        `${tab.active ? '*' : ' '} tab ${tab.tabId} · ${JSON.stringify(tab.title || '(untitled)')} · ${JSON.stringify(tab.url)}`,
    );
    return {
      result: {
        ok: true,
        text: [
          `Tabs:\n${['tabs · ' + tabs.length, ...lines].join('\n')}`,
          `Active page: ${active?.title ?? '(untitled)'} · ${active?.url ?? ''}`,
          'No page snapshot was attached; use browser_snapshot before acting.',
        ].join('\n\n'),
      },
    };
  }
  const createsSession = message.action === 'navigate' || (message.action === 'tabs' && message.args.action === 'open');
  const session = await browserSession(message.conversationId, createsSession);
  if (signal.aborted) throw new Error('Task stopped by user');
  if (!session) {
    return {
      result: {
        ok: false,
        text: 'No browser session exists yet. Use browser_navigate before another browser action.',
      },
    };
  }
  if (message.action === 'request-user-input') {
    const fields = normalizeInputFields(message.args.fields);
    if (containsPaymentField(fields)) {
      return {
        report: {
          type: 'manual_action_required',
          reason: 'Payment-card details must be handled directly in the browser.',
          url: await currentPageUrl(session),
        },
      };
    }
    return {
      report: {
        type: 'user_input_required',
        fields,
        url: await currentPageUrl(session),
      },
    };
  }
  if (message.action === 'request-manual-action') {
    const reason =
      typeof message.args.reason === 'string' && message.args.reason.trim()
        ? message.args.reason.trim().slice(0, 240)
        : 'A manual browser step is required.';
    return {
      report: {
        type: 'manual_action_required',
        reason,
        url: await currentPageUrl(session),
      },
    };
  }
  if (message.action === 'request-user-choice') {
    const options = message.args.options;
    const prompt = message.args.message;
    if (
      !Array.isArray(options) ||
      options.length === 0 ||
      options.length > 12 ||
      !options.every(option => typeof option === 'string' && option.trim().length > 0 && option.length <= 120) ||
      typeof prompt !== 'string' ||
      !prompt.trim()
    ) {
      return {
        result: {
          ok: false,
          text: 'Choice requests require a message and 1-12 non-empty options.',
        },
      };
    }
    return {
      report: {
        type: 'choice_required',
        options: options.map(option => option.trim()),
        message: prompt.trim().slice(0, 2000),
        url: await currentPageUrl(session),
      },
    };
  }
  if (message.action === 'browser-context') {
    const tabs = await ownedTabs(session);
    const snapshot = await session.call(
      'snapshot',
      {
        mode: 'interactive',
        window: 'near',
      },
      { signal },
    );
    return {
      result: {
        ok: snapshot.ok,
        text: `Tabs:\n${tabs.text}\n\nActive-page snapshot:\n${snapshot.text}`,
        snapshot: snapshot.text,
        ...(snapshot.error
          ? {
              error: {
                code: snapshot.error.code,
                hint: snapshot.error.hint,
              },
            }
          : {}),
      },
    };
  }
  if (message.action === 'human-input') {
    const values = parseHumanInputValues(message.args.fields);
    const failure = await applyHumanInput(session, values, signal);
    if (failure) return { result: normalizedActionResult(failure) };
    if (values.length > 0) {
      await activateVerificationSubmit(session, signal);
    }
    const verification = await waitForVerificationResult(session, signal);
    const normalized = normalizedActionResult(verification.result);
    if (verification.state === 'failure') {
      const fields = extractOneTimeCodeFields(verification.result.page?.snapshot ?? '');
      if (fields.length) {
        return {
          report: {
            type: 'user_input_required',
            fields,
            url: verification.result.page?.url ?? (await currentPageUrl(session)),
          },
        };
      }
    }
    const loginSnapshot = verification.result.page?.snapshot ?? '';
    const loginFields = extractLoginFields(loginSnapshot);
    const credentialError = detectInvalidCredentialsError(loginSnapshot);
    if (
      credentialError &&
      loginFields.length &&
      !isVerificationCompleted(loginSnapshot) &&
      !isSignedInPage(loginSnapshot)
    ) {
      return {
        report: {
          type: 'user_input_required',
          fields: loginFields,
          url: verification.result.page?.url ?? (await currentPageUrl(session)),
          message: credentialError,
        },
      };
    }
    return {
      result: {
        ...normalized,
        text:
          verification.state === 'pending'
            ? `${normalized.text}\nVerification is still processing. Do not ask for another OTP; wait for the page to finish.`
            : normalized.text,
        verificationPending: verification.state === 'pending',
      },
      pageSnapshot:
        verification.result.page && verification.result.page.snapshot
          ? {
              url: verification.result.page.url,
              result: {
                ...normalized,
                verificationPending: verification.state === 'pending',
              },
            }
          : undefined,
    };
  }
  if (message.action === 'manual-done' || message.action === 'resume') {
    return snapshotForHandoff(session, signal);
  }

  const args =
    message.action === 'select-dropdown'
      ? {
          target: message.args.selector,
          value: message.args.optionText,
          observe: 'full',
        }
      : message.action === 'navigate'
        ? { ...message.args, observe: 'full' }
        : message.args;
  const action = message.action === 'select-dropdown' ? 'set' : message.action;
  if (message.action === 'tabs' && isRecord(args) && args.action === 'list') {
    const tabs = await ownedTabs(session);
    await saveTabs(message.conversationId, session);
    return {
      result: {
        ok: true,
        text: tabs.text,
      },
    };
  }
  const result = await session.call(action, args, { signal });
  const youtubeAds = await skipYouTubeAds(session, signal);
  if (message.action === 'tabs') await saveTabs(message.conversationId, session);
  const userInputRequired = !!result.error && USER_INPUT_ERROR_CODES.has(result.error.code);
  const normalized = normalizedActionResult(result);
  if (youtubeAds.inspected && youtubeAds.skipClicked > 0) {
    normalized.text = `${normalized.text}\nYouTube ad skip controls activated: ${youtubeAds.skipClicked}. Verify the fresh page state before reporting playback position.`;
  } else if (youtubeAds.inspected) {
    normalized.text = `${normalized.text}\nYouTube ad state inspected; no available skip control was detected in the fresh snapshot.`;
  }
  const clickedVerification =
    message.action === 'click' &&
    typeof result.receipt?.target === 'string' &&
    /\b(?:verify|verification|confirm|validate)\b/i.test(result.receipt.target) &&
    extractOneTimeCodeFields(result.page?.snapshot ?? '').length > 0;
  if (clickedVerification) {
    const verification = await waitForVerificationResult(session, signal);
    const verificationNormalized = normalizedActionResult(verification.result);
    if (verification.state === 'failure') {
      const fields = extractOneTimeCodeFields(verification.result.page?.snapshot ?? '');
      if (fields.length) {
        return {
          report: {
            type: 'user_input_required',
            fields,
            url: verification.result.page?.url ?? (await currentPageUrl(session)),
          },
        };
      }
    }
    return {
      result: {
        ...verificationNormalized,
        text:
          verification.state === 'pending'
            ? `${verificationNormalized.text}\nVerification is still processing. Do not ask for another OTP; wait for the page to finish.`
            : verificationNormalized.text,
        verificationPending: verification.state === 'pending',
      },
      pageSnapshot: verification.result.page?.snapshot
        ? {
            url: verification.result.page.url,
            result: {
              ...verificationNormalized,
              verificationPending: verification.state === 'pending',
            },
          }
        : undefined,
    };
  }
  if (message.action === 'select-dropdown' && result.error?.code === 'NO_SUCH_OPTION') {
    return { result: { ...normalized, text: 'Option not available' } };
  }
  const target = isRecord(args.target) ? args.target : null;
  const step = result.error?.details;
  if (step && isRecord(step) && step.reason === 'secret' && target && typeof target.ref === 'string') {
    const label = typeof step.target === 'string' ? step.target : 'Password or verification code';
    if (containsPaymentField([{ label }])) {
      return {
        report: {
          type: 'manual_action_required',
          reason: 'Payment-card details must be handled directly in the browser.',
          url: await currentPageUrl(session),
        },
      };
    }
    return {
      report: {
        type: 'user_input_required',
        fields: normalizeInputFields([
          {
            target,
            label,
            type: secretInputType(label),
          },
        ]),
        url: await currentPageUrl(session),
      },
    };
  }
  const oneTimeCodeFields = result.page?.snapshot ? extractOneTimeCodeFields(result.page.snapshot) : [];
  const verificationChoices = result.page?.snapshot ? extractVerificationChoices(result.page.snapshot) : [];
  const loginFields = result.page?.snapshot ? extractLoginFields(result.page.snapshot) : [];
  const credentialError = result.page?.snapshot ? detectInvalidCredentialsError(result.page.snapshot) : null;
  if (
    loginFields.length &&
    !isVerificationCompleted(result.page?.snapshot ?? '') &&
    !isSignedInPage(result.page?.snapshot ?? '')
  ) {
    return {
      report: {
        type: 'user_input_required',
        fields: loginFields,
        url: result.page?.url ?? (await currentPageUrl(session)),
        ...(credentialError ? { message: credentialError } : {}),
      },
    };
  }
  if (verificationChoices.length) {
    return {
      report: {
        type: 'choice_required',
        options: verificationChoices,
        message: 'Choose how you want to verify your account.',
        url: result.page?.url ?? (await currentPageUrl(session)),
      },
    };
  }
  const clickedCodeSendButton =
    message.action === 'click' &&
    typeof result.receipt?.target === 'string' &&
    /\b(?:send|get)\b.*\bcode\b|\b(?:email|text)\s+(?:me\s+)?(?:a\s+)?code\b/i.test(result.receipt.target);
  if (
    oneTimeCodeFields.length &&
    !isVerificationCompleted(`${result.page?.url ?? ''}\n${result.page?.snapshot ?? ''}`) &&
    (!hasUnsentCodeButton(result.page?.snapshot ?? '') || clickedCodeSendButton)
  ) {
    return {
      report: {
        type: 'user_input_required',
        fields: oneTimeCodeFields,
        url: result.page?.url ?? (await currentPageUrl(session)),
      },
    };
  }
  if (userInputRequired) {
    const reason =
      step && isRecord(step) && typeof step.reason === 'string'
        ? step.reason
        : (result.error?.hint ?? result.error?.code ?? 'A manual browser step is required.');
    return {
      report: {
        type: 'manual_action_required',
        reason,
        url: await currentPageUrl(session),
      },
    };
  }
  const manualReason = result.page ? detectManualIntervention(result.page.snapshot ?? result.text) : null;
  if (manualReason) {
    const url = result.page?.url ?? (await currentPageUrl(session));
    return {
      report: {
        type: 'manual_action_required',
        reason: manualReason,
        url,
      },
      pageSnapshot: { url, result: normalized },
    };
  }
  return {
    result: normalized,
    ...(result.page
      ? {
          pageSnapshot: {
            url: result.page.url,
            result: normalized,
          },
        }
      : {}),
  };
}

export function startNativeMessaging(): void {
  let retryIndex = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let nativePort: chrome.runtime.Port | null = null;
  let nativeHostKnown = false;
  let hasConnectedBefore = false;
  const runningActions = new Map<string, AbortController>();
  const activeActions = new Map<string, NativeActionMessage>();
  const pendingPrompts = new Map<
    string,
    {
      kind: 'confirm' | 'input' | 'takeover';
      resolve: (answer: ConfirmAnswer | AskAnswer) => void;
      reject: (error: Error) => void;
    }
  >();

  const connectionState = chrome.storage.local
    .get(HOST_KNOWN_STORAGE_KEY)
    .then(state => {
      nativeHostKnown = state[HOST_KNOWN_STORAGE_KEY] === true;
      hasConnectedBefore = nativeHostKnown;
    })
    .catch(error => {
      console.error('[jarvis] Could not restore Native Messaging connection state.', error);
    });

  const setAlarms = (): void => {
    void chrome.alarms.create(HEALTH_ALARM, { periodInMinutes: 0.5 });
    void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 4 });
  };

  const clearReconnect = (): void => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    void chrome.alarms.clear(RECONNECT_ALARM);
  };

  const scheduleReconnect = (): void => {
    if (retryTimer || nativePort) return;
    const delay = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)];
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
    void chrome.alarms.create(RECONNECT_ALARM, {
      delayInMinutes: Math.max(delay / 60_000, 0.5),
    });
  };

  const markHostAvailable = (): void => {
    nativeHostKnown = true;
    hasConnectedBefore = true;
    retryIndex = 0;
    clearReconnect();
    void chrome.storage.local.set({ [HOST_KNOWN_STORAGE_KEY]: true });
  };

  const postMessage = (port: chrome.runtime.Port, message: object): boolean => {
    try {
      port.postMessage(message);
      return true;
    } catch (error) {
      console.error('[jarvis] Could not send a Native Messaging status message.', error);
      return false;
    }
  };

  const requestPrompt = async (
    kind: 'confirm' | 'input' | 'takeover',
    request: ConfirmRequest | AskRequest,
    signal: AbortSignal,
  ): Promise<ConfirmAnswer | AskAnswer> => {
    if (signal.aborted) throw new LayerError('CANCELLED', 'The browser prompt was withdrawn.');
    if (!nativePort) throw new LayerError('NEEDS_USER', 'This browser prompt has no active Jarvis task.');
    const sessionEntry = [...browserSessions.entries()].find(([, session]) => session.hasTab(request.tabId));
    const action = sessionEntry ? activeActions.get(sessionEntry[0]) : undefined;
    if (!action) {
      throw new LayerError('NEEDS_USER', 'This browser prompt has no active Jarvis task.');
    }
    const port = nativePort;
    const promptId = crypto.randomUUID();
    const session = sessionEntry?.[1];
    if (!session) throw new LayerError('NEEDS_USER', 'The browser tab for this prompt is no longer available.');
    const promptMessage =
      kind === 'confirm'
        ? {
            type: 'user_prompt_required',
            id: action.id,
            conversationId: action.conversationId,
            promptId,
            kind,
            category: (request as ConfirmRequest).category,
            action: (request as ConfirmRequest).action,
            target: (request as ConfirmRequest).target,
            reason: (request as ConfirmRequest).reason,
            site: (request as ConfirmRequest).site,
            canRemember: (request as ConfirmRequest).canRemember,
            url: await currentPageUrl(session),
          }
        : {
            type: 'user_prompt_required',
            id: action.id,
            conversationId: action.conversationId,
            promptId,
            kind,
            message: (request as AskRequest).message,
            url: await currentPageUrl(session),
          };

    return new Promise<ConfirmAnswer | AskAnswer>((resolve, reject) => {
      const cleanup = (): void => {
        pendingPrompts.delete(promptId);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new LayerError('CANCELLED', 'The browser prompt was withdrawn.'));
      };
      pendingPrompts.set(promptId, {
        kind,
        resolve: answer => {
          cleanup();
          resolve(answer);
        },
        reject: error => {
          cleanup();
          reject(error);
        },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted || !postMessage(port, promptMessage)) onAbort();
    });
  };

  addPromptRoute({
    owns: tabId => [...browserSessions.values()].some(session => session.hasTab(tabId)),
    prompt: {
      confirm: async (request, signal) => {
        const answer = await requestPrompt('confirm', request, signal);
        if (answer === 'approve' || answer === 'approve-remember' || answer === 'decline') return answer;
        throw new LayerError('INTERNAL', 'The browser returned an invalid approval answer.');
      },
      ask: async (request, signal) => {
        const answer = await requestPrompt(request.kind, request, signal);
        if (typeof answer !== 'string') return answer;
        throw new LayerError('INTERNAL', 'The browser returned an invalid user-answer prompt.');
      },
    },
  });

  const connect = (): void => {
    if (nativePort) return;
    clearReconnect();
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      console.error('[jarvis] Could not connect to the Jarvis desktop app.', error);
      scheduleReconnect();
      return;
    }
    nativePort = port;

    const runAction = (request: NativeActionMessage): void => {
      const controller = new AbortController();
      runningActions.set(request.conversationId, controller);
      activeActions.set(request.conversationId, request);
      void executeBrowserAction(request, controller.signal)
        .then(
          execution => {
            if (controller.signal.aborted) return;
            if (execution.pageSnapshot) {
              postMessage(port, {
                type: 'page_snapshot',
                id: request.id,
                ...execution.pageSnapshot,
              });
            }
            if (execution.report) {
              postMessage(port, { ...execution.report, id: request.id });
              return;
            }
            postMessage(port, {
              type: 'action_result',
              id: request.id,
              result: execution.result,
            });
          },
          error => {
            if (controller.signal.aborted) return;
            postMessage(port, {
              type: 'action_result',
              id: request.id,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        )
        .finally(() => {
          if (runningActions.get(request.conversationId) === controller) {
            runningActions.delete(request.conversationId);
          }
          if (activeActions.get(request.conversationId) === request) {
            activeActions.delete(request.conversationId);
          }
        });
    };
    port.onMessage.addListener((raw: unknown) => {
      const message = raw as NativeMessage;
      if (message.type === 'request-extension-connected') {
        console.info('[jarvis] Desktop app requested a Native Messaging handshake.');
        postMessage(port, { type: 'extension-connected', browser: BROWSER_KIND });
        return;
      }
      if (
        message.type === 'browser-stop' &&
        typeof message.conversationId === 'string' &&
        /^[a-f0-9-]{36}$/i.test(message.conversationId)
      ) {
        const conversationId = message.conversationId;
        runningActions.get(conversationId)?.abort();
        const session = browserSessions.get(conversationId);
        if (session) {
          browserSessions.delete(conversationId);
          void controllerReady
            .then(controller => controller.closeSession(session))
            .then(() => saveTabs(conversationId, null))
            .catch(error => console.error('[jarvis] Could not release the browser session after cancellation.', error));
        }
        return;
      }
      if (
        message.type === 'browser-prompt-answer' &&
        typeof message.promptId === 'string' &&
        message.answer !== undefined
      ) {
        const pending = pendingPrompts.get(message.promptId);
        if (!pending) return;
        if (
          pending.kind === 'confirm' &&
          (message.answer === 'approve' || message.answer === 'decline' || message.answer === 'approve-remember')
        ) {
          pending.resolve(message.answer);
          return;
        }
        if (pending.kind !== 'confirm' && isAskAnswer(message.answer)) {
          pending.resolve(message.answer);
        }
        return;
      }
      if (
        message.type !== 'browser-action' ||
        typeof message.id !== 'string' ||
        typeof message.conversationId !== 'string' ||
        !/^[a-f0-9-]{36}$/i.test(message.conversationId) ||
        typeof message.action !== 'string' ||
        !BROWSER_ACTIONS.has(message.action) ||
        !isRecord(message.args)
      ) {
        return;
      }

      const request: NativeActionMessage = {
        type: 'browser-action',
        id: message.id,
        conversationId: message.conversationId,
        action: message.action,
        args: message.args,
      };
      markHostAvailable();
      runAction(request);
    });
    port.onDisconnect.addListener(() => {
      if (nativePort === port) nativePort = null;
      for (const controller of runningActions.values()) controller.abort();
      for (const prompt of pendingPrompts.values()) {
        prompt.reject(new LayerError('DEBUGGER_DETACHED', 'The Native Messaging connection was closed.'));
      }
      const error = chrome.runtime.lastError;
      if (error) console.error('[jarvis] Native Messaging disconnected.', error.message);
      scheduleReconnect();
    });
    const initialStatus = hasConnectedBefore ? 'reconnecting' : 'connecting';
    const statusSent = postMessage(port, { type: 'status', status: initialStatus });
    const sendHandshake = (): boolean => {
      if (nativePort !== port) return false;
      return postMessage(port, { type: 'extension-connected', browser: BROWSER_KIND });
    };
    const helloSent = statusSent && sendHandshake();
    for (const delay of HANDSHAKE_DELAYS_MS.slice(1)) {
      setTimeout(sendHandshake, delay);
    }
    if (!helloSent) {
      if (nativePort === port) nativePort = null;
      port.disconnect();
      scheduleReconnect();
    } else {
      markHostAvailable();
    }
  };

  const checkConnection = (): void => {
    if (!nativePort && nativeHostKnown) scheduleReconnect();
  };

  const connectWhenReady = (): void => {
    void connectionState.then(connect);
  };

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === RECONNECT_ALARM) {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      connect();
    } else if (alarm.name === HEALTH_ALARM) {
      checkConnection();
    } else if (alarm.name === KEEPALIVE_ALARM) {
      if (nativePort) postMessage(nativePort, { type: 'ping' });
      else checkConnection();
    }
  });

  chrome.runtime.onStartup.addListener(() => {
    setAlarms();
    connectWhenReady();
  });
  chrome.runtime.onInstalled.addListener(() => {
    setAlarms();
    connectWhenReady();
  });

  setAlarms();
  setInterval(checkConnection, 30_000);
  connectWhenReady();
}
