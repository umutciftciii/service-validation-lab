'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TURNSTILE_CHALLENGE_FAILED,
  resolveTestTurnstileToken,
  type TurnstileAction,
  type TurnstileTestOverride,
  type TurnstileWebConfig,
} from '../../lib/turnstile';

/**
 * The one Turnstile adapter every customer form shares.
 *
 * A form calls `acquire(action)` right before each protected call — the
 * identity pre-check, the activation link, the SMS code, the submission — and
 * hands the token it gets to the server action or proxy that carries it to
 * the API. Every call is a new challenge and a new token: the API refuses a
 * token it has seen, so there is nothing to keep, and nothing is kept. The
 * token lives in a promise for the length of one request and is never put in
 * state, in the URL, in a draft, in storage or in a sentence on screen.
 *
 * The widget is rendered in "interaction-only" appearance inside the slot the
 * form places above its action buttons: invisible while Cloudflare is
 * satisfied without the customer's help, and drawn in place — on whichever
 * step is showing — when it is not. The slot is outside the step panels for
 * exactly that reason.
 *
 * In `test` mode nothing is loaded from Cloudflare: the token is minted here
 * in the deterministic shape the API's test verifier accepts, and a browser
 * test can steer the outcome through `window.__TAKTIC_TURNSTILE_TEST__`. In
 * `off` mode `acquire` answers null and no header is sent. `unconfigured` is
 * closed: `acquire` rejects and the slot says the check cannot run.
 */

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__takticTurnstileReady';
/** Longer than anybody needs to tick the box; a safety net, not a budget. */
const CHALLENGE_TIMEOUT_MS = 120_000;
/**
 * How long Cloudflare may work with nothing on screen to act on — the script
 * still loading, or a check that never answers. Past it the form says so.
 */
const QUIET_TIMEOUT_MS = 30_000;
/** A check that is over before this says nothing: most are. */
const PROGRESS_DELAY_MS = 1_000;

type TurnstileRenderOptions = {
  sitekey: string;
  action: string;
  execution: 'execute';
  appearance: 'interaction-only';
  callback: (token: string) => void;
  'error-callback': () => void;
  'expired-callback': () => void;
  'timeout-callback': () => void;
  'before-interactive-callback': () => void;
  'after-interactive-callback': () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  execute: (widgetId: string) => void;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
    __takticTurnstileReady?: () => void;
    __TAKTIC_TURNSTILE_TEST__?: TurnstileTestOverride;
  }
}

let scriptLoading: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error(TURNSTILE_CHALLENGE_FAILED));
  }
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  if (!scriptLoading) {
    scriptLoading = new Promise<TurnstileApi>((resolve, reject) => {
      window.__takticTurnstileReady = () => {
        if (window.turnstile) resolve(window.turnstile);
        else reject(new Error(TURNSTILE_CHALLENGE_FAILED));
      };
      const script = document.createElement('script');
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.onerror = () => {
        scriptLoading = null;
        reject(new Error(TURNSTILE_CHALLENGE_FAILED));
      };
      document.head.appendChild(script);
    });
  }
  return scriptLoading;
}

/** `interactive`: the box is on screen and waits for the person. */
export type TurnstileStatus = 'ready' | 'challenging' | 'interactive' | 'unconfigured';

/** The same promise, refused once nothing has happened for too long. */
function withinQuietTime<T>(work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(TURNSTILE_CHALLENGE_FAILED)), QUIET_TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export type TurnstileHandle = {
  /**
   * A fresh token for this operation, or null when the stack runs with the
   * check off. Rejects with an Error whose message is
   * TURNSTILE_CHALLENGE_FAILED when no token could be produced.
   */
  acquire: (action: TurnstileAction) => Promise<string | null>;
  status: TurnstileStatus;
  mode: TurnstileWebConfig['mode'];
  /** Where the widget draws. Rendered by TurnstileSlot; forms never touch it. */
  containerRef: React.RefObject<HTMLDivElement | null>;
};

export function useTurnstile(config: TurnstileWebConfig): TurnstileHandle {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetRef = useRef<string | null>(null);
  /** Challenges run one at a time: a blur and a click that both ask get two tokens, in order. */
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const [status, setStatus] = useState<TurnstileStatus>(
    config.mode === 'unconfigured' ? 'unconfigured' : 'ready',
  );

  useEffect(() => {
    return () => {
      if (widgetRef.current && window.turnstile) {
        window.turnstile.remove(widgetRef.current);
        widgetRef.current = null;
      }
    };
  }, []);

  const runCloudflare = useCallback(
    async (siteKey: string, action: TurnstileAction): Promise<string> => {
      setStatus('challenging');
      try {
        const api = await withinQuietTime(loadTurnstile());
        const container = containerRef.current;
        if (!container) {
          throw new Error(TURNSTILE_CHALLENGE_FAILED);
        }
        // A widget is one action and one token; the next call is a new widget.
        if (widgetRef.current) {
          api.remove(widgetRef.current);
          widgetRef.current = null;
        }
        return await new Promise<string>((resolve, reject) => {
          let settled = false;
          const fail = () => {
            if (settled) return;
            settled = true;
            reject(new Error(TURNSTILE_CHALLENGE_FAILED));
          };
          let timer = setTimeout(fail, QUIET_TIMEOUT_MS);
          const allow = (ms: number) => {
            if (settled) return;
            clearTimeout(timer);
            timer = setTimeout(fail, ms);
          };
          try {
            widgetRef.current = api.render(container, {
              sitekey: siteKey,
              action,
              execution: 'execute',
              appearance: 'interaction-only',
              callback: (token) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(token);
              },
              'error-callback': () => {
                clearTimeout(timer);
                fail();
              },
              'expired-callback': () => {
                clearTimeout(timer);
                fail();
              },
              'timeout-callback': () => {
                clearTimeout(timer);
                fail();
              },
              'before-interactive-callback': () => {
                if (settled) return;
                allow(CHALLENGE_TIMEOUT_MS);
                setStatus('interactive');
              },
              'after-interactive-callback': () => {
                if (settled) return;
                allow(QUIET_TIMEOUT_MS);
                setStatus('challenging');
              },
            });
            api.execute(widgetRef.current);
          } catch {
            clearTimeout(timer);
            fail();
          }
        });
      } catch (error) {
        // A box left on screen after the attempt ended would take a tick that
        // nobody is waiting for.
        if (widgetRef.current) {
          window.turnstile?.remove(widgetRef.current);
          widgetRef.current = null;
        }
        throw error;
      } finally {
        setStatus('ready');
      }
    },
    [],
  );

  const acquire = useCallback(
    (action: TurnstileAction): Promise<string | null> => {
      const run = async (): Promise<string | null> => {
        switch (config.mode) {
          case 'off':
            return null;
          case 'test':
            return resolveTestTurnstileToken(action, window.__TAKTIC_TURNSTILE_TEST__);
          case 'cloudflare':
            return runCloudflare(config.siteKey, action);
          case 'unconfigured':
            throw new Error(TURNSTILE_CHALLENGE_FAILED);
        }
      };
      const next = queueRef.current.then(run, run);
      queueRef.current = next.catch(() => undefined);
      return next;
    },
    [config, runCloudflare],
  );

  return { acquire, status, mode: config.mode, containerRef };
}

/**
 * The widget's place in a form. Empty while Cloudflare is satisfied quickly
 * and without the customer; otherwise one sentence says what is awaited, so a
 * pressed button never looks dead, or that the check cannot run on this stack.
 */
export function TurnstileSlot({ turnstile }: { turnstile: TurnstileHandle }) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const { status } = turnstile;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (status !== 'challenging') {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), PROGRESS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status]);
  // A box drawn below the fold is a box nobody ticks.
  useEffect(() => {
    if (status === 'interactive') slotRef.current?.scrollIntoView({ block: 'nearest' });
  }, [status]);

  return (
    <div
      ref={slotRef}
      className="turnstile-slot"
      data-testid="turnstile-slot"
      data-turnstile-mode={turnstile.mode}
      data-turnstile-status={status}
    >
      <div ref={turnstile.containerRef} data-testid="turnstile-container" />
      {turnstile.mode === 'test' ? (
        <span className="cdash-visually-hidden" data-testid="turnstile-test-widget">
          Güvenlik doğrulaması (test)
        </span>
      ) : null}
      {status === 'interactive' ? (
        <p className="help-text" role="status" data-testid="turnstile-interactive">
          Devam etmek için güvenlik kutusunu işaretleyin.
        </p>
      ) : slow ? (
        <p className="help-text" role="status" data-testid="turnstile-progress">
          Güvenlik doğrulaması yapılıyor, lütfen bekleyin…
        </p>
      ) : null}
      {status === 'unconfigured' ? (
        <p className="help-text cdash-notice-error" role="status" data-testid="turnstile-unconfigured">
          Güvenlik doğrulaması şu anda kullanılamıyor. Lütfen daha sonra tekrar deneyin.
        </p>
      ) : null}
    </div>
  );
}

/** Whether an error thrown by `acquire` (or anything else) is the widget's own refusal. */
export function isTurnstileChallengeFailure(error: unknown): boolean {
  return error instanceof Error && error.message === TURNSTILE_CHALLENGE_FAILED;
}
