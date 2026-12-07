import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  InteractionRequiredAuthError,
  LogLevel,
  PublicClientApplication,
  type AccountInfo,
} from "@azure/msal-node";
import { DataProtectionScope, PersistenceCachePlugin, PersistenceCreator } from "@azure/msal-node-extensions";
import {
  AuthenticationHandler,
  Client,
  HTTPMessageHandler,
  RedirectHandler,
  RedirectHandlerOptions,
  RetryHandler,
  RetryHandlerOptions,
} from "@microsoft/microsoft-graph-client";
import { audit } from "../audit/log.ts";
import { loadM365Config, type M365Config } from "../config.ts";

/**
 * Delegated Microsoft Graph permissions the assistant asks for.
 * The ONE place to change scopes. Add write scopes here later (e.g. "Mail.Send"),
 * then add them to the Entra app and run `npm run m365:login` again to consent.
 */
export const M365_SCOPES = ["User.Read", "offline_access", "Mail.Read", "Calendars.Read", "Chat.Read"];

/** Encrypted (DPAPI, current Windows user) token cache. Outside the project folder on purpose. */
export const TOKEN_CACHE_PATH = path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "share"),
  "remote-ai-assistant",
  "m365-token-cache.bin",
);

/** Sign-in problems the user can fix (not signed in, expired consent, bad app setup). */
export class M365AuthError extends Error {
  // The Graph client wraps errors thrown during auth and keeps only the name, so set it.
  override name = "M365AuthError";
}

const LOGIN_HINT = "Run: npm run m365:login";

let appPromise: Promise<{ app: PublicClientApplication; config: M365Config }> | undefined;

function requireConfig(): M365Config {
  const config = loadM365Config();
  if (!config) {
    throw new M365AuthError(
      "Microsoft 365 is not configured. Set M365_CLIENT_ID and M365_TENANT_ID in .env (see README).",
    );
  }
  return config;
}

async function createApp(): Promise<{ app: PublicClientApplication; config: M365Config }> {
  const config = requireConfig();
  fs.mkdirSync(path.dirname(TOKEN_CACHE_PATH), { recursive: true });

  const persistence = await PersistenceCreator.createPersistence({
    cachePath: TOKEN_CACHE_PATH,
    dataProtectionScope: DataProtectionScope.CurrentUser,
    serviceName: "remote-ai-assistant",
    accountName: "m365-token-cache",
    usePlaintextFileOnLinux: false, // refuse to store tokens unencrypted
  });

  const app = new PublicClientApplication({
    auth: {
      clientId: config.clientId,
      authority: `https://login.microsoftonline.com/${config.tenantId}`,
    },
    cache: { cachePlugin: new PersistenceCachePlugin(persistence) },
    system: {
      loggerOptions: {
        piiLoggingEnabled: false,
        logLevel: LogLevel.Error,
        // Never print anything that may contain personal data or tokens.
        loggerCallback: (_level, message, containsPii) => {
          if (!containsPii) console.error(`[msal] ${message}`);
        },
      },
    },
  });
  return { app, config };
}

function getApp() {
  appPromise ??= createApp().catch((err) => {
    appPromise = undefined; // allow a retry after fixing .env
    throw err;
  });
  return appPromise;
}

async function getAccount(app: PublicClientApplication, config: M365Config): Promise<AccountInfo | undefined> {
  const accounts = await app.getTokenCache().getAllAccounts();
  return accounts.find((a) => a.tenantId.toLowerCase() === config.tenantId.toLowerCase()) ?? accounts[0];
}

/** Turn common Entra error codes into a fix the user can act on. */
export function describeAuthError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const hints: [RegExp, string][] = [
    [/AADSTS7000218/, "Public client flows are disabled. In the Entra app: Authentication > 'Allow public client flows' = Yes."],
    [/AADSTS700016/, "App not found in this tenant. Check M365_CLIENT_ID and M365_TENANT_ID."],
    [/AADSTS90002/, "Tenant not found. Check M365_TENANT_ID."],
    [/AADSTS50020|AADSTS50034/, "This account is not in the configured tenant. Sign in with a work/school account from that tenant."],
    [/AADSTS65001|consent_required/, "Consent is missing. Run npm run m365:login and accept the permissions (or ask an admin to grant consent)."],
    [/AADSTS90094|AADSTS90095/, "Your organisation requires an admin to approve these permissions. Ask an admin to grant consent for the app."],
    [/AADSTS70016|authorization_pending/, "Sign-in was not completed in time. Run npm run m365:login again."],
    [/AADSTS50126/, "Sign-in failed. Try again."],
  ];
  for (const [pattern, hint] of hints) if (pattern.test(msg)) return hint;
  return msg.split("\n")[0];
}

/** Interactive sign-in. Prints the device code message via `print`. */
export async function loginWithDeviceCode(print: (message: string) => void): Promise<{ username: string; scopes: string[] }> {
  const { app } = await getApp();
  let result;
  let gotCode = false;
  try {
    result = await app.acquireTokenByDeviceCode({
      scopes: M365_SCOPES,
      deviceCodeCallback: (response) => {
        // MSAL calls this with an empty object when Microsoft rejects the request outright.
        if (!response.message) return;
        gotCode = true;
        print(response.message);
      },
    });
  } catch (err) {
    const reason = gotCode
      ? describeAuthError(err)
      : "Microsoft rejected the sign-in request before showing a code. Check M365_CLIENT_ID and M365_TENANT_ID, " +
        "and that the Entra app has Authentication > 'Allow public client flows' = Yes.";
    audit("m365_auth", { action: "device_code_login", ok: false, error: reason });
    throw new M365AuthError(`Microsoft sign-in failed: ${reason}`);
  }
  if (!result?.account) throw new M365AuthError("Microsoft sign-in returned no account.");
  audit("m365_auth", { action: "device_code_login", ok: true, scopes: result.scopes });
  return { username: result.account.username, scopes: result.scopes };
}

/** Remove cached accounts and tokens. */
export async function logout(): Promise<number> {
  const { app } = await getApp();
  const cache = app.getTokenCache();
  const accounts = await cache.getAllAccounts();
  for (const account of accounts) await cache.removeAccount(account);
  audit("m365_auth", { action: "logout", accountsRemoved: accounts.length });
  return accounts.length;
}

/** A valid access token from the cache, refreshed silently when needed. Never logged. */
export async function getAccessToken(): Promise<string> {
  const { app, config } = await getApp();
  const account = await getAccount(app, config);
  if (!account) throw new M365AuthError(`Not signed in to Microsoft 365. ${LOGIN_HINT}`);
  try {
    const result = await app.acquireTokenSilent({ account, scopes: M365_SCOPES });
    return result.accessToken;
  } catch (err) {
    if (err instanceof InteractionRequiredAuthError) {
      audit("m365_auth", { action: "silent_refresh", ok: false, errorCode: err.errorCode });
      throw new M365AuthError(`Microsoft 365 sign-in has expired or needs new consent. ${LOGIN_HINT}`);
    }
    throw new M365AuthError(`Could not get a Microsoft 365 token: ${describeAuthError(err)}`);
  }
}

let client: Client | undefined;

/**
 * Authenticated Graph client. Tokens refresh silently on every request.
 * Throttling (429) and transient 503/504 are retried with backoff, honouring Retry-After.
 */
export function getGraphClient(): Client {
  client ??= createGraphClient(getAccessToken);
  return client;
}

/** Build a Graph client with our middleware chain. Separate from getGraphClient so tests can pass a fake token. */
export function createGraphClient(getToken: () => Promise<string>): Client {
  const auth = new AuthenticationHandler({ getAccessToken: getToken });
  const retry = new RetryHandler(
    new RetryHandlerOptions(2, 3, (delay, attempt, _request, _options, response) => {
      audit("graph_call", { retry: attempt, status: response?.status, delaySeconds: delay });
      return true;
    }),
  );
  const redirect = new RedirectHandler(new RedirectHandlerOptions());
  const http = new HTTPMessageHandler();
  auth.setNext(retry);
  retry.setNext(redirect);
  redirect.setNext(http);

  return Client.initWithMiddleware({ middleware: auth });
}
