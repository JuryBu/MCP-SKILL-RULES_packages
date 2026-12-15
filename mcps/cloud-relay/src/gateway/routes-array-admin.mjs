import { createRelayError } from "../protocol.mjs";
import { safeDecodeURIComponent } from "./http-utils.mjs";

/**
 * Handles CatLink v3.0 Logical Array (`/api/v1/array/*`) and Domain Admin (`/api/v1/admin/domain/*`) routes.
 *
 * HARD SECURITY INVARIANT (Plan_v11 §4.3):
 * - `POST /api/v1/array/join`, `POST /api/v1/array/leave`, and ALL `/api/v1/admin/domain/*` write endpoints
 *   are strictly restricted to `isLocalHttp === true` (loopback HTTP only).
 * - Non-loopback callers (LAN TLS / 5G RPC) MUST NEVER trigger local DPAPI `domain_root_sk` signing!
 *   Mobile admins talk directly to `:443` clouds using their own `device_sk + AdminDelegationCert` via `0x60`.
 */
export async function handleArrayAndDomainAdminRoutes({
  upperMethod,
  pathname,
  body,
  isLocalHttp,
  domainService,
}) {
  const isArrayRoute = pathname === "/api/v1/array" || pathname.startsWith("/api/v1/array/");
  const isAdminDomainRoute = pathname === "/api/v1/admin/domain" || pathname.startsWith("/api/v1/admin/domain/");
  if (!isArrayRoute && !isAdminDomainRoute) {
    return null;
  }

  if (!domainService) {
    return {
      status: 503,
      body: {
        ok: false,
        error_code: "DOMAIN_SERVICE_UNAVAILABLE",
        error_message: "Logical array v3 service is not enabled on this Bridge",
      },
    };
  }

  const p = body && typeof body === "object" ? body : {};

  // ---- Normal Member / Tenant Array Routes (`/api/v1/array/*`) ----

  if (upperMethod === "GET" && pathname === "/api/v1/array/status") {
    return { status: 200, body: { ok: true, data: domainService.getArrayStatus() } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/array/pass/inspect") {
    const uri = p.access_pass_a1 ?? p.uri ?? p.a1_uri ?? p.pass ?? "";
    const preview = domainService.inspectAccessPass(uri);
    return { status: 200, body: { ok: true, data: preview } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/array/join") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Joining a logical array is strictly restricted to local loopback");
    }
    const uri = p.access_pass_a1 ?? p.uri ?? p.a1_uri ?? p.pass ?? "";
    const result = await domainService.joinArray({ accessPassA1: uri });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/array/leave") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Leaving a logical array is strictly restricted to local loopback");
    }
    const result = await domainService.leaveArray({ domainId: p.domain_id ?? null });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (isArrayRoute) {
    return {
      status: 404,
      body: { ok: false, error_code: "ROUTE_NOT_FOUND", error_message: `Unknown array route: ${upperMethod} ${pathname}` },
    };
  }

  // ---- Domain Admin Console Routes (`/api/v1/admin/domain/*`) ----
  // Every write route strictly requires local loopback (`isLocalHttp === true`) to guard `domain_root_sk`!

  if (upperMethod === "POST" && pathname === "/api/v1/admin/domain/init") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Domain initialization is strictly restricted to local loopback");
    }
    const result = await domainService.initDomain({
      displayName: p.display_name ?? p.name ?? "CatLink Logical Array",
      defaultTenantQuotaBytes: p.default_tenant_quota_bytes,
      guestPoolQuotaBytes: p.guest_pool_quota_bytes,
    });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/admin/domain/overview") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Domain admin overview on Bridge is restricted to local loopback");
    }
    const data = await domainService.getDomainOverview();
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/admin/domain/passes") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Domain admin pass listing on Bridge is restricted to local loopback");
    }
    const data = await domainService.listPasses();
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/admin/domain/passes") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Issuing access passes with local root key is strictly restricted to local loopback");
    }
    const data = await domainService.createAccessPass({
      label: p.label ?? "",
      scope: p.scope ?? "full_tenant",
      allowFullTenant: typeof p.allow_full_tenant === "boolean" ? p.allow_full_tenant : undefined,
      allowRemoteRelay: Boolean(p.allow_remote_relay),
      quotaMb: p.quota_mb ?? 0,
      quotaBytes: p.quota_bytes,
      maxUses: p.max_uses ?? 1,
      ttlSec: p.ttl_sec ?? 86_400,
      boundUid: p.bound_uid ?? null,
      registerOnCloud: p.register_on_cloud !== false,
    });
    return { status: 200, body: { ok: true, data } };
  }

  const revokePassMatch = /^\/api\/v1\/admin\/domain\/passes\/([^/]+)\/revoke$/.exec(pathname);
  if (upperMethod === "POST" && revokePassMatch) {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Revoking access passes via Bridge is strictly restricted to local loopback");
    }
    const passId = safeDecodeURIComponent(revokePassMatch[1]);
    const data = await domainService.revokeAccessPass(passId);
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/admin/domain/tenants") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Domain tenant listing on Bridge is restricted to local loopback");
    }
    const data = await domainService.listTenants();
    return { status: 200, body: { ok: true, data } };
  }

  const tenantKickMatch = /^\/api\/v1\/admin\/domain\/tenants\/([^/]+)\/kick$/.exec(pathname);
  if (upperMethod === "POST" && tenantKickMatch) {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Kicking tenants via Bridge is strictly restricted to local loopback");
    }
    const uid = safeDecodeURIComponent(tenantKickMatch[1]);
    const data = await domainService.kickTenant(uid, {
      purgeCloudData: p.purge_cloud_data !== false,
    });
    return { status: 200, body: { ok: true, data } };
  }

  const tenantPatchMatch = /^\/api\/v1\/admin\/domain\/tenants\/([^/]+)$/.exec(pathname);
  if (upperMethod === "PATCH" && tenantPatchMatch) {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Updating tenant policy via Bridge is strictly restricted to local loopback");
    }
    const uid = safeDecodeURIComponent(tenantPatchMatch[1]);
    const data = await domainService.updateTenantPolicy(uid, {
      quotaBytes: p.quota_bytes,
      quotaMb: p.quota_mb,
      scope: p.scope,
      allowRemoteRelay: typeof p.allow_remote_relay === "boolean" ? p.allow_remote_relay : undefined,
    });
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "GET" && (pathname === "/api/v1/admin/domain/delegations" || pathname === "/api/v1/admin/domain/operators")) {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Listing delegations on Bridge is restricted to local loopback");
    }
    const data = await domainService.listDelegations();
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "POST" && (pathname === "/api/v1/admin/domain/delegations" || pathname === "/api/v1/admin/domain/operators")) {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Issuing operator delegations is strictly restricted to local loopback");
    }
    const data = await domainService.issueOperatorDelegation({
      deviceId: p.device_id ?? null,
      delegateePk: p.delegatee_pk ?? null,
      label: p.label ?? "",
      permissions: p.permissions,
      ttlSec: p.ttl_sec,
      syncViaAccountSync: p.sync_via_account_sync !== false,
    });
    return { status: 200, body: { ok: true, data } };
  }

  const revokeDelMatch = /^\/api\/v1\/admin\/domain\/(?:delegations|operators)\/([^/]+)\/revoke$/.exec(pathname);
  if (upperMethod === "POST" && revokeDelMatch) {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Revoking operator delegations is strictly restricted to local loopback");
    }
    const delegationId = safeDecodeURIComponent(revokeDelMatch[1]);
    const data = await domainService.revokeDelegation(delegationId, {
      pushTopology: p.push_topology !== false,
    });
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/admin/domain/topology/sync") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Syncing domain topology is strictly restricted to local loopback");
    }
    const data = await domainService.syncTopology({
      displayName: p.display_name ?? null,
      defaultTenantQuotaBytes: p.default_tenant_quota_bytes ?? null,
      guestPoolQuotaBytes: p.guest_pool_quota_bytes ?? null,
    });
    return { status: 200, body: { ok: true, data } };
  }

  return {
    status: 404,
    body: { ok: false, error_code: "ROUTE_NOT_FOUND", error_message: `Unknown admin domain route: ${upperMethod} ${pathname}` },
  };
}
