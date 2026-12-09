import React, { useState } from "react";
import { useAuth } from "../hooks/useAuth.js";
import { sanitizeReturnPath } from "../utils/urlSecurity.js";
import { AuthShell, PasswordField } from "../AuthShell.jsx";
import { GoogleSignInButton } from "../components/GoogleSignInButton.jsx";

export function LoginPage({
  onLoginSuccess,
  onEnableDemoMode,
  onNavigateSignUp,
  onNavigateForgotPassword,
  defaultReturnTo = "/documents",
  returnTo,
}) {
  const { signIn, status, error: authError } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const busy = loading || googleLoading;

  // Extract return path from query string or fall back to validated defaultReturnTo
  const getReturnPath = () => {
    if (returnTo !== undefined) return sanitizeReturnPath(returnTo);
    if (typeof window === "undefined") {
      return sanitizeReturnPath(defaultReturnTo);
    }
    const params = new URLSearchParams(window.location.search);
    if (params.has("returnTo")) {
      return sanitizeReturnPath(params.get("returnTo"));
    }
    return sanitizeReturnPath(defaultReturnTo);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setError("");
    setLoading(true);

    try {
      if (status === "unavailable" && authError?.includes("not configured")) {
        throw new Error(authError);
      }

      const result = await signIn({ email: email.trim(), password });
      if (
        !result?.session ||
        result?.cancelled ||
        result?.verified === false ||
        result?.error
      ) {
        if (result?.error) {
          setError(
            result.error.message ||
              "Sign-in could not be completed. Please try again.",
          );
        }
        return;
      }

      const returnDest = getReturnPath();
      if (onLoginSuccess) {
        onLoginSuccess(returnDest);
      } else if (typeof window !== "undefined") {
        window.location.assign(returnDest);
      }
    } catch (err) {
      setError(
        err.message ||
          "Login failed. Please check your credentials and try again.",
      );
    } finally {
      setLoading(false);
    }
  };

  const handleNavigateForgot = (e) => {
    e.preventDefault();
    if (onNavigateForgotPassword) {
      onNavigateForgotPassword();
    } else if (typeof window !== "undefined") {
      window.location.assign("/forgot-password");
    }
  };

  const handleNavigateSign = (e) => {
    e.preventDefault();
    if (onNavigateSignUp) {
      onNavigateSignUp();
    } else if (typeof window !== "undefined") {
      window.location.assign("/signup");
    }
  };

  const ownerOnly = import.meta.env?.VITE_OWNER_ONLY === "true";

  return (
    <AuthShell
      title="Welcome back"
      description="Sign in to open your financial workspace."
    >
      {error && (
        <p className="fg-auth-error" role="alert">
          {error}
        </p>
      )}

      {!ownerOnly && (
        <>
          <GoogleSignInButton
            returnTo={getReturnPath}
            disabled={loading || status === "initializing"}
            onBusyChange={setGoogleLoading}
            onError={setError}
          />
          <div className="fg-auth-divider">
            <span>or use your email</span>
          </div>
        </>
      )}

      <form className="fg-auth-fields" onSubmit={handleSubmit}>
        <div className="fg-auth-field">
          <label htmlFor="login-email">Email address</label>
          <input
            id="login-email"
            name="email"
            type="email"
            autoComplete="email"
            disabled={busy}
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@example.com"
          />
        </div>
        <PasswordField
          id="login-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="current-password"
          disabled={busy}
          placeholder="Enter your password"
          visible={showPassword}
          onToggle={() => setShowPassword((visible) => !visible)}
        />
        <button
          type="submit"
          className="fg-button fg-button--primary"
          disabled={busy || !email || !password}
        >
          {loading ? "Signing in…" : "Sign in"}
        </button>
      </form>
      <a
        href="/forgot-password"
        className="fg-auth-link"
        onClick={handleNavigateForgot}
      >
        Forgot password?
      </a>
      {!ownerOnly && (
        <p className="fg-auth-switch">
          New to FinGenie?{" "}
          <button
            type="button"
            className="fg-auth-link"
            onClick={handleNavigateSign}
          >
            Create an account
          </button>
        </p>
      )}
      {onEnableDemoMode && (
        <button
          type="button"
          className="fg-button fg-auth-demo fg-auth-wide"
          onClick={onEnableDemoMode}
          disabled={busy}
        >
          Explore demo <span aria-hidden="true">↗</span>
        </button>
      )}
    </AuthShell>
  );
}

export default LoginPage;
