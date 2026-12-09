import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  isLiveSupabase,
  supabaseConfigError,
} from "../../../services/supabase.js";
import { AuthContext } from "./authContextDefinition.js";
import {
  signInWithPassword,
  signInWithGoogle as requestGoogleSignIn,
  signUpWithPassword,
  resendConfirmationEmail as clientResendConfirmationEmail,
  signOutClient,
  sendPasswordResetEmail,
  updateUserPassword,
  updateUserProfile,
  updateUserEmail,
  getCurrentSession,
  onAuthStateChange,
} from "../services/authClient.js";
import { getMe, setUnauthorizedHandler } from "../../../services/api.js";
import {
  recordRecoveryIntent,
  consumeRecoveryIntent,
} from "../pages/callbackCoordinator.js";
import {
  clearOAuthReturnTo,
  rememberOAuthReturnTo,
} from "../utils/oauthRedirect.js";

const expiredSession = {
  reason: "expired_session",
  message: "Your session has expired. Please sign in again.",
};

const sessionReadFailure = {
  reason: "session_unavailable",
  message:
    "Your browser session could not be restored. Check your connection to Supabase, then try again.",
};

function sessionRestorationFailure(error) {
  return error?.status === 401 ||
    error?.name === "AuthSessionMissingError" ||
    [
      "session_not_found",
      "session_expired",
      "refresh_token_not_found",
      "refresh_token_already_used",
    ].includes(error?.code)
    ? expiredSession
    : sessionReadFailure;
}

function verificationFailure(error) {
  if (error?.code === "network_error" || error?.status === 0)
    return {
      reason: "backend_unreachable",
      message:
        "The app could not reach the backend to verify your session. Check that the backend is running and that VITE_API_BASE_URL and CORS match this app.",
    };
  if (error?.status >= 500)
    return {
      reason: "service_unavailable",
      message:
        "The backend authentication service is temporarily unavailable. Please retry.",
    };
  if (error?.status === 404)
    return {
      reason: "verification_failed",
      message:
        "The backend session verification endpoint was not found. Check that VITE_API_BASE_URL points to the backend and ends in /api.",
    };
  return {
    reason: "verification_failed",
    message:
      "The backend could not verify this session. Check that the frontend and backend use the same Supabase project, then try again.",
  };
}

export function AuthProvider({ children }) {
  // Status: 'initializing' | 'authenticated' | 'unauthenticated' | 'unavailable'
  const [status, setStatus] = useState("initializing");
  const [session, setSession] = useState(null);
  const [user, setUser] = useState(null);
  const [error, setError] = useState(null);

  // Monotonic lifecycle generation counter. Advanced unconditionally on:
  // - Initial session restoration start
  // - Account/session verification start
  // - Sign-out / null session events
  // - Component unmount
  const lifecycleGenRef = useRef(0);
  const activeTokenRef = useRef(null);
  const currentSessionRef = useRef(null);
  const currentUserIdRef = useRef(null);
  const verifiedUserIdRef = useRef(null);

  // Intent tracking for in-flight asynchronous auth operations (signIn, signUp, retry).
  // Captures lifecycle and correlates the SDK's own SIGNED_IN notification to its active
  // operation, while scoping cancellations strictly to superseded operations/tokens rather
  // than blacklisting a user ID or email across future deliberate logins.
  const activeIntentRef = useRef(null);
  const intentSeqRef = useRef(0);
  const unsettledCancelledIntentsRef = useRef(new Set());
  const cancelledTokensRef = useRef(new Set());

  const startAuthIntent = useCallback((type, extra = {}) => {
    const prev = activeIntentRef.current;
    if (prev && !prev.cancelled) {
      prev.cancelled = true;
      if (!prev.settled) {
        unsettledCancelledIntentsRef.current.add(prev);
      }
    }
    const normalizedEmail = extra.email
      ? String(extra.email).trim().toLowerCase()
      : null;
    const intent = {
      id: ++intentSeqRef.current,
      type,
      email: normalizedEmail,
      boundLifecycleGen: lifecycleGenRef.current,
      cancelled: false,
      settled: false,
      observedSession: null,
      observedLifecycleGen: null,
      verifyPromise: null,
    };
    activeIntentRef.current = intent;
    return intent;
  }, []);

  const cancelActiveIntent = useCallback(() => {
    const prev = activeIntentRef.current;
    if (prev) {
      prev.cancelled = true;
      if (!prev.settled) {
        unsettledCancelledIntentsRef.current.add(prev);
      }
      activeIntentRef.current = null;
    }
  }, []);

  // Synchronously update refs whenever session or user transitions occur
  const syncRefs = useCallback((newSession, newUser) => {
    currentSessionRef.current = newSession || null;
    currentUserIdRef.current = newUser?.id || null;
    activeTokenRef.current = newSession?.access_token || null;
    if (!newUser?.id || newUser.id !== verifiedUserIdRef.current) {
      verifiedUserIdRef.current = null;
    }
  }, []);

  // Purge a stale session persisted by a cancelled operation only if we are still
  // unauthenticated with no new active auth intent and storage still holds that exact token.
  const purgeCancelledSessionIfStillStored = useCallback((staleSession) => {
    const staleToken = staleSession?.access_token;
    if (!staleToken) return;
    cancelledTokensRef.current.add(staleToken);

    getCurrentSession()
      .then((cur) => {
        if (
          cur?.access_token === staleToken &&
          !currentUserIdRef.current &&
          !activeIntentRef.current
        ) {
          signOutClient({ scope: "local" }).catch(() => {});
        }
      })
      .catch(() => {});
  }, []);

  // Register unauthorized (401) signal handler with the API transport.
  // Only invalidate the session if the failed token matches the current active token.
  useEffect(() => {
    setUnauthorizedHandler((_err, failedToken) => {
      if (
        failedToken &&
        activeTokenRef.current &&
        failedToken === activeTokenRef.current
      ) {
        lifecycleGenRef.current += 1;
        syncRefs(null, null);
        setSession(null);
        setUser(null);
        setStatus("unauthenticated");
        setError(expiredSession);
      }
    });

    return () => {
      setUnauthorizedHandler(null);
    };
  }, [syncRefs]);

  /**
   * Verifies the Supabase session with FastAPI GET /me.
   * Bound to a specific lifecycle generation to prevent stale responses
   * from ever committing state out of order.
   */
  const verifySessionWithBackend = useCallback(
    async (activeSession, boundLifecycleGen) => {
      if (!activeSession?.access_token || !activeSession?.user?.id) {
        lifecycleGenRef.current += 1;
        syncRefs(null, null);
        setSession(null);
        setUser(null);
        setStatus("unauthenticated");
        setError(null);
        return { verified: false, stale: false, error: null };
      }

      const targetUserId = activeSession.user.id;
      const targetToken = activeSession.access_token;
      verifiedUserIdRef.current = null;

      try {
        const meData = await getMe(targetToken);

        // Discard response if a newer verification, account change, or logout occurred
        if (lifecycleGenRef.current !== boundLifecycleGen) {
          return { verified: false, stale: true, error: null };
        }

        if (!meData?.id || meData.id !== targetUserId) {
          const mismatchMsg =
            "Session identity could not be verified by the backend.";
          syncRefs(null, null);
          setSession(null);
          setUser(null);
          setStatus("unauthenticated");
          setError({ reason: "identity_mismatch", message: mismatchMsg });
          return { verified: false, stale: false, error: mismatchMsg };
        }

        // Successfully verified with backend
        syncRefs(activeSession, activeSession.user);
        verifiedUserIdRef.current = targetUserId;
        setSession(activeSession);
        setUser(activeSession.user);
        setStatus("authenticated");
        setError(null);
        return { verified: true, stale: false, error: null };
      } catch (err) {
        if (lifecycleGenRef.current !== boundLifecycleGen) {
          return { verified: false, stale: true, error: null };
        }

        if (err?.status === 401) {
          syncRefs(null, null);
          setSession(null);
          setUser(null);
          setStatus("unauthenticated");
          setError(expiredSession);
          return {
            verified: false,
            stale: false,
            error: expiredSession.message,
          };
        }

        // Preserve the SDK session for retry. Protected routes still require
        // a successful verification for this exact user and token.
        const failure = verificationFailure(err);
        syncRefs(activeSession, activeSession.user);
        setSession(activeSession);
        setUser(activeSession.user);
        setStatus("unavailable");
        setError(failure);
        return { verified: false, stale: false, error: failure.message };
      }
    },
    [syncRefs],
  );

  // Initialize session on mount and subscribe to auth changes
  useEffect(() => {
    if (!isLiveSupabase) {
      setStatus("unavailable");
      setError({
        reason: "configuration",
        message: `${supabaseConfigError ?? "Neon Auth is not configured."} Set VITE_NEON_AUTH_URL, then restart the frontend.`,
      });
      return;
    }

    let isMounted = true;
    const initialLifecycleGen = ++lifecycleGenRef.current;

    // 1. Initial session restoration
    // Bound to initialLifecycleGen so that if signOut() or an event fires while
    // getCurrentSession() is in flight, the stale initial result is discarded immediately.
    getCurrentSession()
      .then((initialSession) => {
        if (!isMounted) return;
        if (lifecycleGenRef.current !== initialLifecycleGen) {
          // Lifecycle advanced while initial session was reading (e.g. user logged out)
          return;
        }

        if (initialSession) {
          verifySessionWithBackend(initialSession, initialLifecycleGen);
        } else {
          syncRefs(null, null);
          setSession(null);
          setUser(null);
          setStatus("unauthenticated");
          setError(null);
        }
      })
      .catch((error) => {
        if (!isMounted) return;
        if (lifecycleGenRef.current !== initialLifecycleGen) return;
        const failure = sessionRestorationFailure(error);
        setStatus(
          failure === expiredSession ? "unauthenticated" : "unavailable",
        );
        setError(failure);
      });

    // 2. Auth state subscription (handles SIGNED_IN, SIGNED_OUT, TOKEN_REFRESHED, USER_UPDATED, PASSWORD_RECOVERY)
    const {
      data: { subscription },
    } = onAuthStateChange((event, newSession) => {
      // The explicit session read above owns initialization and its errors.
      if (!isMounted || event === "INITIAL_SESSION") return;

      if (event === "PASSWORD_RECOVERY" && newSession) {
        recordRecoveryIntent(newSession);
      }

      if (event === "SIGNED_OUT" || !newSession) {
        // Invalidate any in-flight work immediately
        lifecycleGenRef.current += 1;
        cancelActiveIntent();
        consumeRecoveryIntent();
        syncRefs(null, null);
        setSession(null);
        setUser(null);
        setStatus("unauthenticated");
        setError(null);
        return;
      }

      if (event === "TOKEN_REFRESHED") {
        // Same-user token refresh: update credentials without resetting verified readiness
        if (
          currentUserIdRef.current &&
          newSession.user?.id === currentUserIdRef.current
        ) {
          activeTokenRef.current = newSession.access_token;
          currentSessionRef.current = newSession;
          setSession(newSession);
          setUser(newSession.user);
          return;
        }
      }

      if (event === "USER_UPDATED") {
        if (
          currentUserIdRef.current &&
          newSession.user?.id === currentUserIdRef.current
        ) {
          setUser(newSession.user);
          setSession(newSession);
          return;
        }
      }

      // 1. Discard events carrying a token known to belong to a cancelled operation
      if (
        newSession.access_token &&
        cancelledTokensRef.current.has(newSession.access_token)
      ) {
        purgeCancelledSessionIfStillStored(newSession);
        return;
      }

      // 2. Correlate event with an active uncancelled signIn / signUp intent if one is expecting it
      const activeIntent = activeIntentRef.current;
      const eventEmail = newSession.user?.email
        ? String(newSession.user.email).trim().toLowerCase()
        : null;
      const matchesActiveIntent = Boolean(
        activeIntent &&
        !activeIntent.cancelled &&
        (activeIntent.type === "signIn" || activeIntent.type === "signUp") &&
        !activeIntent.observedSession &&
        (!activeIntent.email ||
          !eventEmail ||
          activeIntent.email === eventEmail),
      );

      // 3. If no active uncancelled intent exists, check if an unsettled cancelled intent
      // explains this late SIGNED_IN event (e.g. signIn promise still pending after logout)
      if (!matchesActiveIntent && !activeIntent) {
        for (const ci of unsettledCancelledIntentsRef.current) {
          if (
            (ci.type === "signIn" || ci.type === "signUp") &&
            (!ci.email || !eventEmail || ci.email === eventEmail)
          ) {
            unsettledCancelledIntentsRef.current.delete(ci);
            purgeCancelledSessionIfStillStored(newSession);
            return;
          }
        }
      }

      // Supabase also emits SIGNED_IN when a visible tab recovers its session.
      // Keep the verified account's page mounted, just as for TOKEN_REFRESHED.
      // New logins, cancelled tokens and unverified sessions still use /me.
      if (
        event === "SIGNED_IN" &&
        !activeIntent &&
        newSession.access_token &&
        verifiedUserIdRef.current &&
        newSession.user?.id === verifiedUserIdRef.current &&
        newSession.user.id === currentUserIdRef.current
      ) {
        syncRefs(newSession, newSession.user);
        setSession(newSession);
        setUser(newSession.user);
        return;
      }

      // 4. Account transition / valid sign-in:
      // Block private content immediately while verifying with backend.
      const newLifecycleGen = ++lifecycleGenRef.current;
      syncRefs(null, null);
      setSession(null);
      setUser(null);
      setStatus("initializing");
      setError(null);

      const verifyPromise = verifySessionWithBackend(
        newSession,
        newLifecycleGen,
      );
      if (matchesActiveIntent) {
        activeIntent.observedSession = newSession;
        activeIntent.observedLifecycleGen = newLifecycleGen;
        activeIntent.verifyPromise = verifyPromise;
      }
    });

    return () => {
      isMounted = false;
      lifecycleGenRef.current += 1;
      cancelActiveIntent();
      subscription?.unsubscribe();
    };
  }, [
    verifySessionWithBackend,
    syncRefs,
    cancelActiveIntent,
    purgeCancelledSessionIfStillStored,
  ]);

  /**
   * Shared execution helper for credential actions (signIn, signUp) that
   * may synchronously emit SIGNED_IN through the SDK before resolving.
   */
  const executeCredentialAuth = useCallback(
    async ({ type, email, runAuth, actionLabel }) => {
      setError(null);
      const intent = startAuthIntent(type, { email });
      const cancelMsg =
        type === "signUp"
          ? "Sign-up request was cancelled."
          : "Sign-in request was cancelled.";

      let data;
      try {
        data = await runAuth();
      } catch (err) {
        intent.settled = true;
        unsettledCancelledIntentsRef.current.delete(intent);
        if (activeIntentRef.current === intent) {
          activeIntentRef.current = null;
        }
        if (
          intent.cancelled ||
          lifecycleGenRef.current !== intent.boundLifecycleGen
        ) {
          return { session: null, user: null, cancelled: true, error: err };
        }
        setError(err?.message || `Failed to ${actionLabel}.`);
        throw err;
      }

      intent.settled = true;
      unsettledCancelledIntentsRef.current.delete(intent);

      // Correlate whether lifecycleGen changed only because of THIS operation's own SIGNED_IN event
      const ownedByThisIntent =
        intent.observedLifecycleGen !== null &&
        lifecycleGenRef.current === intent.observedLifecycleGen;
      const unchangedSinceStart =
        lifecycleGenRef.current === intent.boundLifecycleGen;

      if (intent.cancelled || (!ownedByThisIntent && !unchangedSinceStart)) {
        if (activeIntentRef.current === intent) {
          activeIntentRef.current = null;
        }
        if (data?.session) {
          purgeCancelledSessionIfStillStored(data.session);
        }
        return {
          session: null,
          user: null,
          cancelled: true,
          error: new Error(cancelMsg),
        };
      }

      if (data?.session) {
        let verifyResult;
        if (intent.verifyPromise) {
          verifyResult = await intent.verifyPromise;
        } else {
          const gen = ++lifecycleGenRef.current;
          intent.observedLifecycleGen = gen;
          syncRefs(null, null);
          setSession(null);
          setUser(null);
          setStatus("initializing");
          verifyResult = await verifySessionWithBackend(data.session, gen);
        }

        if (
          intent.cancelled ||
          lifecycleGenRef.current !== intent.observedLifecycleGen
        ) {
          if (activeIntentRef.current === intent) {
            activeIntentRef.current = null;
          }
          purgeCancelledSessionIfStillStored(data.session);
          return {
            session: null,
            user: null,
            cancelled: true,
            error: new Error(cancelMsg),
          };
        }

        if (!verifyResult?.verified) {
          if (activeIntentRef.current === intent) {
            activeIntentRef.current = null;
          }
          return {
            session: null,
            user: null,
            verified: false,
            error: new Error(
              verifyResult?.error ||
                "Session could not be verified by the backend.",
            ),
          };
        }
      }

      if (activeIntentRef.current === intent) {
        activeIntentRef.current = null;
      }
      return data;
    },
    [
      startAuthIntent,
      verifySessionWithBackend,
      syncRefs,
      purgeCancelledSessionIfStillStored,
    ],
  );

  /**
   * Action methods
   */
  const signIn = useCallback(
    ({ email, password }) => {
      clearOAuthReturnTo();
      return executeCredentialAuth({
        type: "signIn",
        email,
        actionLabel: "sign in",
        runAuth: () => signInWithPassword({ email, password }),
      });
    },
    [executeCredentialAuth],
  );

  const signUp = useCallback(
    ({ email, password, fullName }) => {
      clearOAuthReturnTo();
      return executeCredentialAuth({
        type: "signUp",
        email,
        actionLabel: "sign up",
        runAuth: () => signUpWithPassword({ email, password, fullName }),
      });
    },
    [executeCredentialAuth],
  );

  const signInWithGoogle = useCallback(
    async ({ returnTo = "/documents", signal } = {}) => {
      if (signal?.aborted) return { cancelled: true };
      setError(null);
      const intent = startAuthIntent("oauth");
      const isCancelled = () =>
        signal?.aborted ||
        intent.cancelled ||
        activeIntentRef.current !== intent ||
        lifecycleGenRef.current !== intent.boundLifecycleGen;
      try {
        const data = await requestGoogleSignIn();
        if (isCancelled()) return { cancelled: true };
        rememberOAuthReturnTo(returnTo);
        window.location.assign(data.url);
        return { redirecting: true };
      } catch (err) {
        if (isCancelled()) return { cancelled: true };
        clearOAuthReturnTo();
        setError(err?.message || "Google sign-in could not be started.");
        throw err;
      } finally {
        intent.settled = true;
        unsettledCancelledIntentsRef.current.delete(intent);
        if (activeIntentRef.current === intent) activeIntentRef.current = null;
      }
    },
    [startAuthIntent],
  );

  const resendConfirmationEmail = useCallback(async ({ email, redirectTo }) => {
    setError(null);
    return clientResendConfirmationEmail({ email, redirectTo });
  }, []);

  const signOut = useCallback(async () => {
    // 1. Immediately advance lifecycle and cancel any active in-flight auth intent
    lifecycleGenRef.current += 1;
    cancelActiveIntent();
    consumeRecoveryIntent();
    clearOAuthReturnTo();

    // 2. Synchronously clear private identity refs and state
    syncRefs(null, null);
    setSession(null);
    setUser(null);
    setStatus("unauthenticated");
    setError(null);

    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("fingenie_demo_session");
    }

    // 3. Perform reliable client logout (global scope with local fallback & verification)
    const result = await signOutClient();
    return result;
  }, [syncRefs, cancelActiveIntent]);

  const sendPasswordReset = useCallback(async ({ email, redirectTo }) => {
    setError(null);
    clearOAuthReturnTo();
    return sendPasswordResetEmail({ email, redirectTo });
  }, []);

  const completePasswordReset = useCallback(async ({ password }) => {
    setError(null);
    const result = await updateUserPassword({ password });
    if (result?.user) {
      setUser(result.user);
    }
    consumeRecoveryIntent();
    return result;
  }, []);

  const updateProfile = useCallback(async ({ fullName }) => {
    setError(null);
    const result = await updateUserProfile({ fullName });
    if (result?.user) {
      setUser(result.user);
    }
    return result;
  }, []);

  const updateEmail = useCallback(async ({ email }) => {
    setError(null);
    const result = await updateUserEmail({ email });
    return {
      user: result?.user,
      pendingConfirmation: Boolean(result?.user?.new_email),
    };
  }, []);

  const updatePassword = useCallback(async ({ password }) => {
    setError(null);
    return updateUserPassword({ password });
  }, []);

  const retrySessionVerification = useCallback(async () => {
    if (!isLiveSupabase) return;
    const intent = startAuthIntent("retry");
    setStatus("initializing");
    setError(null);
    let current;
    let readFailure = null;
    try {
      current = await getCurrentSession();
    } catch (error) {
      readFailure = sessionRestorationFailure(error);
    } finally {
      intent.settled = true;
      unsettledCancelledIntentsRef.current.delete(intent);
    }

    if (activeIntentRef.current !== intent) return;
    activeIntentRef.current = null;
    if (
      intent.cancelled ||
      lifecycleGenRef.current !== intent.boundLifecycleGen
    )
      return;

    if (readFailure === sessionReadFailure) {
      setStatus("unavailable");
      setError(readFailure);
    } else if (current) {
      const gen = ++lifecycleGenRef.current;
      syncRefs(null, null);
      setSession(null);
      setUser(null);
      await verifySessionWithBackend(current, gen);
    } else {
      syncRefs(null, null);
      setSession(null);
      setUser(null);
      setStatus("unauthenticated");
      setError(readFailure);
    }
  }, [verifySessionWithBackend, startAuthIntent, syncRefs]);

  const value = {
    // Identity fields
    user,
    session,
    status,
    error: typeof error === "string" ? error : (error?.message ?? null),
    errorReason: error?.reason ?? null,
    // Backward compatibility for existing components expecting `loading`
    loading: status === "initializing",
    // Auth operations
    signIn,
    signInWithGoogle,
    signUp,
    resendConfirmationEmail,
    signOut,
    sendPasswordReset,
    completePasswordReset,
    updateProfile,
    updateEmail,
    updatePassword,
    retrySessionVerification,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
