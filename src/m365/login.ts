// npm run m365:login   -> device-code sign-in, then a test call to /me
// npm run m365:logout  -> remove cached accounts and tokens
import { audit } from "../audit/log.ts";
import { ConfigError } from "../config.ts";
import { M365_SCOPES, TOKEN_CACHE_PATH, getGraphClient, loginWithDeviceCode, logout } from "./auth.ts";

async function main(): Promise<void> {
  if (process.argv.includes("--logout")) {
    const removed = await logout();
    console.log(`Signed out. Removed ${removed} cached account(s).`);
    return;
  }

  console.log(`Requesting delegated permissions: ${M365_SCOPES.join(", ")}\n`);
  const { username, scopes } = await loginWithDeviceCode((message) => console.log(`${message}\n`));
  console.log(`Signed in as ${username}.`);

  const granted = new Set(scopes.map((s) => s.toLowerCase()));
  const missing = M365_SCOPES.filter((s) => s !== "offline_access" && !granted.has(s.toLowerCase()));
  if (missing.length > 0) {
    console.log(`Warning: these permissions were not granted: ${missing.join(", ")}. Tools that need them will fail.`);
  }

  // Prove the cached token works end to end (this goes through getGraphClient + silent token).
  const me = await getGraphClient().api("/me").select("displayName,userPrincipalName").get();
  audit("graph_call", { endpoint: "GET /me", count: 1 });
  console.log(`Graph test call OK: /me -> ${me.displayName} (${me.userPrincipalName})`);
  console.log(`Token cache (encrypted with Windows DPAPI): ${TOKEN_CACHE_PATH}`);
}

main().catch((err) => {
  console.error(err instanceof ConfigError || err instanceof Error ? err.message : String(err));
  process.exit(1);
});
