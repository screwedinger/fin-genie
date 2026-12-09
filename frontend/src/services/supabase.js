import { createAuthClient } from "@neon/auth";
import { SupabaseAuthAdapter } from "@neon/auth/vanilla/adapters";

const url = import.meta.env?.VITE_NEON_AUTH_URL;
let clientInstance = null;
let clientError = "Neon authentication is unconfigured.";
if (url) {
  try {
    clientInstance = {
      auth: createAuthClient(url, { adapter: SupabaseAuthAdapter() }),
    };
    clientError = null;
  } catch {
    clientError = "Neon authentication could not be initialized.";
  }
}

// Allow overriding client in offline integration tests
let overrideClient = null;

export function getEffectiveSupabaseClient() {
  if (overrideClient !== null) return overrideClient;
  return clientInstance;
}

export let isLiveSupabase = Boolean(clientInstance);
export const supabaseConfigError = clientError;

export function setSupabaseClientForTesting(mockClient) {
  overrideClient = mockClient;
  isLiveSupabase = Boolean(mockClient || clientInstance);
}

// Export proxy/getter so testing override works seamlessly across all modules
export const supabase = new Proxy(
  {},
  {
    get(_target, prop) {
      const active = getEffectiveSupabaseClient();
      if (!active) return undefined;
      const val = active[prop];
      if (typeof val === "function") {
        return val.bind(active);
      }
      return val;
    },
  },
);

/**
 * Non-React access token getter for the shared API transport.
 * Reads the latest valid token directly from the Supabase client.
 */
export async function getAccessToken() {
  const active = getEffectiveSupabaseClient();
  if (!active) return null;
  try {
    const {
      data: { session },
    } = await active.auth.getSession();
    return session?.access_token || null;
  } catch (err) {
    console.warn("Unable to retrieve access token:", err);
    return null;
  }
}

/**
 * Non-React session getter for initialization and recovery helpers.
 */
export async function getAuthSession() {
  const active = getEffectiveSupabaseClient();
  if (!active) return null;
  try {
    const {
      data: { session },
    } = await active.auth.getSession();
    return session || null;
  } catch (err) {
    console.warn("Unable to retrieve auth session:", err);
    return null;
  }
}
