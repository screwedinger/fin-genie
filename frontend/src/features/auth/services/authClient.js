/**
 * Low-level Supabase Auth SDK client operations.
 * Wraps official Supabase JS v2 auth methods with safe parameter validation and errors.
 */
import {
  supabase,
  getEffectiveSupabaseClient,
} from "../../../services/supabase.js";

function ensureSupabase() {
  const client =
    typeof getEffectiveSupabaseClient === "function"
      ? getEffectiveSupabaseClient()
      : supabase;
  if (!client || !client.auth) {
    const error = new Error(
      "Supabase authentication is not configured. Check your frontend environment settings.",
    );
    error.code = "auth_unconfigured";
    throw error;
  }
  return client;
}

/**
 * Prepare Google PKCE sign-in without redirecting yet. The AuthProvider checks
 * cancellation before allowing the browser to leave the application.
 */
export async function signInWithGoogle() {
  const client = ensureSupabase();
  if (typeof window === "undefined") {
    throw new Error("Google sign-in requires a browser.");
  }
  if (import.meta.env?.VITE_NEON_AUTH_URL) {
    const endpoint=import.meta.env.VITE_NEON_AUTH_URL.replace(/\/$/,"");
    const response=await fetch(`${endpoint}/sign-in/social`,{
      method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({provider:"google",callbackURL:window.location.origin+"/auth/callback",disableRedirect:true}),
    });
    if (!response.ok) throw new Error("Google sign-in could not be started.");
    const result=await response.json();
    const target=new URL(result.url);
    if(target.protocol!=="https:" || !(target.hostname==="accounts.google.com" || target.origin===new URL(endpoint).origin))
      throw new Error("Google sign-in returned an unexpected authorization URL.");
    return {url:target.href};
  }
  const { data, error } = await client.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: window.location.origin + "/auth/callback",
      skipBrowserRedirect: true,
      queryParams: { prompt: "select_account" },
    },
  });
  if (error) throw error;
  if (!data?.url) {
    throw new Error(
      "Google sign-in did not return an authorization URL. Please retry.",
    );
  }
  const target = new URL(data.url);
  const localHttp =
    target.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  if (
    (target.protocol !== "https:" && !localHttp) ||
    target.username ||
    target.password
  ) {
    throw new Error("Google sign-in returned an invalid authorization URL.");
  }
  return data;
}

/**
 * Sign in with email and password.
 */
export async function signInWithPassword({ email, password }) {
  const client = ensureSupabase();
  const trimmedEmail = (email || "").trim();

  if (!trimmedEmail || !password) {
    throw new Error("Please enter both your email address and password.");
  }

  const { data, error } = await client.auth.signInWithPassword({
    email: trimmedEmail,
    password,
  });

  if (error) throw error;
  return data;
}

/**
 * Sign up with email, password, and optional full_name in user_metadata.
 */
export async function signUpWithPassword({ email, password, fullName }) {
  const client = ensureSupabase();
  const trimmedEmail = (email || "").trim();
  const trimmedName = (fullName || "").trim();

  if (!trimmedEmail || !password) {
    throw new Error("Please enter an email address and password.");
  }

  const fallbackRedirect =
    typeof window !== "undefined"
      ? `${window.location.origin}/auth/callback`
      : undefined;

  const { data, error } = await client.auth.signUp({
    email: trimmedEmail,
    password,
    options: {
      data: trimmedName ? { full_name: trimmedName } : {},
      emailRedirectTo: fallbackRedirect,
    },
  });

  if (error) throw error;
  return data;
}

/**
 * Resend signup confirmation email.
 */
export async function resendConfirmationEmail({ email, redirectTo }) {
  const trimmedEmail = (email || "").trim();

  if (!trimmedEmail) {
    throw new Error("Please enter your email address to resend confirmation.");
  }

  const client = ensureSupabase();

  const fallbackRedirect =
    typeof window !== "undefined"
      ? `${window.location.origin}/auth/callback`
      : undefined;

  const { data, error } = await client.auth.resend({
    type: "signup",
    email: trimmedEmail,
    options: {
      emailRedirectTo: redirectTo || fallbackRedirect,
    },
  });

  if (error) throw error;
  return data;
}

/**
 * Sign out of the Supabase session.
 * Explicitly verifies whether the local persistent session is cleared,
 * and distinguishes local cleanup success from remote server revocation failure.
 * Accepts optional `{ scope: 'global' | 'local' }` (defaults to 'global').
 * Returns { success, localCleared, remoteRevoked, error }.
 */
export async function signOutClient(options = {}) {
  const client =
    typeof getEffectiveSupabaseClient === "function"
      ? getEffectiveSupabaseClient()
      : supabase;

  if (!client || !client.auth) {
    return {
      success: true,
      localCleared: true,
      remoteRevoked: true,
      error: null,
    };
  }

  const requestedScope = options?.scope === "local" ? "local" : "global";
  let remoteRevoked = requestedScope === "global";
  let remoteError = null;

  try {
    const { error } = await client.auth.signOut({ scope: requestedScope });
    if (error) {
      remoteRevoked = false;
      remoteError = error.message;
      if (requestedScope === "global") {
        try {
          await client.auth.signOut({ scope: "local" });
        } catch (localErr) {
          remoteError = remoteError || localErr?.message;
        }
      }
    }
  } catch (err) {
    remoteRevoked = false;
    remoteError = err?.message || "Remote sign-out request failed";
    if (requestedScope === "global") {
      try {
        await client.auth.signOut({ scope: "local" });
      } catch {
        // Local check below verifies whether session was removed
      }
    }
  }

  // Verify that the local session has actually been purged
  let localCleared = false;
  try {
    const { data, error: sessionErr } = await client.auth.getSession();
    if (!sessionErr && !data?.session) {
      localCleared = true;
    } else {
      localCleared = false;
    }
  } catch {
    localCleared = false;
  }

  const success = localCleared;
  const finalError = !localCleared
    ? "Local session could not be cleared. Please clear browser storage."
    : remoteError;

  return {
    success,
    localCleared,
    remoteRevoked,
    error: finalError,
  };
}

/**
 * Send password reset link to user's email.
 */
export async function sendPasswordResetEmail({ email, redirectTo }) {
  const client = ensureSupabase();
  const trimmedEmail = (email || "").trim();

  if (!trimmedEmail) {
    throw new Error("Please enter your email address to reset your password.");
  }

  const fallbackRedirect =
    typeof window !== "undefined"
      ? `${window.location.origin}/reset-password`
      : undefined;

  const { data, error } = await client.auth.resetPasswordForEmail(
    trimmedEmail,
    {
      redirectTo: redirectTo || fallbackRedirect,
    },
  );

  if (error) throw error;
  return data;
}

/**
 * Complete password reset for a recovered session.
 */
export async function updateUserPassword({ password }) {
  const client = ensureSupabase();

  if (!password || password.length < 8) {
    throw new Error("Password must be at least 8 characters long.");
  }

  const resetToken =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("token");
  const endpoint = import.meta.env?.VITE_NEON_AUTH_URL;
  if (endpoint && resetToken) {
    const response = await fetch(
      `${endpoint.replace(/\/$/, "")}/reset-password`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: resetToken, newPassword: password }),
      },
    );
    if (!response.ok)
      throw new Error("Unable to reset password. Request a new reset link.");
    window.history.replaceState(null, "", window.location.pathname);
    return {};
  }
  const { data, error } = await client.auth.updateUser({
    password,
  });

  if (error) throw error;
  return data;
}

/**
 * Update user's profile metadata (e.g. full_name).
 */
export async function updateUserProfile({ fullName }) {
  const client = ensureSupabase();
  const trimmedName = (fullName || "").trim();

  const { data, error } = await client.auth.updateUser({
    data: {
      full_name: trimmedName,
    },
  });

  if (error) throw error;
  return data;
}

/**
 * Update user's email address (triggers verification if configured).
 */
export async function updateUserEmail({ email }) {
  const client = ensureSupabase();
  const trimmedEmail = (email || "").trim();

  if (!trimmedEmail) {
    throw new Error("Please enter a valid email address.");
  }

  const { data, error } = await client.auth.updateUser({
    email: trimmedEmail,
  });

  if (error) throw error;
  return data;
}

/**
 * Retrieve the current session.
 */
export async function getCurrentSession() {
  const client =
    typeof getEffectiveSupabaseClient === "function"
      ? getEffectiveSupabaseClient()
      : supabase;
  if (!client || !client.auth) return null;
  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  return data?.session ?? null;
}

/**
 * Listen to auth state transitions.
 */
export function onAuthStateChange(callback) {
  const client =
    typeof getEffectiveSupabaseClient === "function"
      ? getEffectiveSupabaseClient()
      : supabase;
  if (!client || !client.auth) {
    return { data: { subscription: { unsubscribe: () => {} } } };
  }
  return client.auth.onAuthStateChange(callback);
}
