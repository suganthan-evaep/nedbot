import type { Client, GraphRequest } from "@microsoft/microsoft-graph-client";
import { audit } from "../../audit/log.ts";
import { ToolError } from "../registry.ts";

export type GetClient = () => Client;

export interface GraphCall {
  /** What goes in the audit log, e.g. "GET /me/messages". Never content or query text. */
  endpoint: string;
  /** Delegated permission this call needs, named in the error when it's missing. */
  scope: string;
  build: (client: Client) => GraphRequest;
}

/** Shape of Graph errors as thrown by @microsoft/microsoft-graph-client. */
interface GraphErrorLike {
  statusCode?: number;
  code?: string | null;
  message?: string;
  body?: unknown;
}

/**
 * Run one GET against Microsoft Graph. Audits the endpoint and result count (no content),
 * and turns failures into messages the user can act on.
 */
export async function graphGet<T>(getClient: GetClient, call: GraphCall): Promise<T> {
  try {
    const result = await call.build(getClient()).get();
    const count = Array.isArray(result?.value) ? result.value.length : result ? 1 : 0;
    audit("graph_call", { endpoint: call.endpoint, ok: true, count });
    return result as T;
  } catch (err) {
    const e = err as GraphErrorLike;
    audit("graph_call", { endpoint: call.endpoint, ok: false, status: e.statusCode, code: e.code ?? undefined });
    throw new ToolError(describeGraphError(e, call.scope));
  }
}

/** True if the error is Graph rejecting the request itself (HTTP 400), e.g. an unsupported query option. */
export function isBadRequest(err: unknown): boolean {
  return err instanceof ToolError && err.message.startsWith("Microsoft Graph rejected the request");
}

export function describeGraphError(e: GraphErrorLike, scope: string): string {
  // Errors thrown while getting a token (not signed in, expired) arrive wrapped, with code = error name.
  if (e.code === "M365AuthError") {
    const body = typeof e.body === "string" ? e.body : "";
    return body.replace(/^M365AuthError:\s*/, "") || "Not signed in to Microsoft 365. Run: npm run m365:login";
  }

  switch (e.statusCode) {
    case 401:
      return "Microsoft 365 rejected the sign-in token. Ask the user to run: npm run m365:login";
    case 403:
      return (
        `Permission missing: this needs the delegated Microsoft Graph permission "${scope}". ` +
        "It must be added to the Entra app and consented (by the user or an IT admin), then the user runs npm run m365:login."
      );
    case 404:
      return "Not found. The id may be wrong, or the item was deleted or is not accessible.";
    case 429:
      return "Microsoft Graph is throttling requests (still busy after 3 retries). Try again in a minute.";
    case 400:
      return `Microsoft Graph rejected the request: ${e.message || e.code || "bad request"}`;
  }
  if (e.statusCode && e.statusCode >= 500) {
    return `Microsoft Graph is temporarily unavailable (HTTP ${e.statusCode}). Try again shortly.`;
  }
  const detail = e.message || (typeof e.body === "string" ? e.body : "") || String(e.code ?? "unknown error");
  return `Could not reach Microsoft Graph: ${detail}`;
}

/** Format a Graph emailAddress as "Name <address>". */
export function person(entry: { emailAddress?: { name?: string | null; address?: string | null } } | null | undefined): string {
  const name = entry?.emailAddress?.name?.trim();
  const address = entry?.emailAddress?.address?.trim();
  if (name && address && name !== address) return `${name} <${address}>`;
  return name || address || "?";
}
