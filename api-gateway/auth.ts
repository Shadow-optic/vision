/**
 * Access policy for the `vi-api` gateway.
 *
 * `vi-api` has no AuthN/Z of its own (Phase 4) and exposes counsel operations —
 * publication holds, package generation, rule runs, ingestion — next to the
 * public reads. The gateway is therefore the only thing between those routes
 * and the internet, and it fails closed:
 *
 * - `GET`/`HEAD` need the read token or the admin token. The public Worker
 *   holds the read token as its `VI_API_TOKEN`.
 * - Every other method needs the admin token.
 * - With no token configured, nothing is served.
 */

export interface GatewayTokens {
	readToken: string | null;
	adminToken: string | null;
}

export type Decision =
	| { allow: true; role: "read" | "admin" }
	| { allow: false; status: 401 | 403 | 503; error: string };

const READ_METHODS = new Set(["GET", "HEAD"]);
/** Shortest token accepted: a short shared secret is a guessable one. */
export const MIN_TOKEN_LENGTH = 32;

export function tokensFrom(env: { VI_API_READ_TOKEN?: string; VI_API_ADMIN_TOKEN?: string }): GatewayTokens {
	const clean = (v: string | undefined) => {
		const t = (v ?? "").trim();
		return t.length >= MIN_TOKEN_LENGTH ? t : null;
	};
	return { readToken: clean(env.VI_API_READ_TOKEN), adminToken: clean(env.VI_API_ADMIN_TOKEN) };
}

export function bearer(header: string | null): string | null {
	if (!header) return null;
	const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
	return m ? m[1]! : null;
}

async function digest(value: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

/** Compares two secrets in constant time (hashing first equalizes lengths). */
export async function sameSecret(a: string, b: string): Promise<boolean> {
	const [da, db] = await Promise.all([digest(a), digest(b)]);
	const subtle = crypto.subtle as SubtleCrypto & {
		timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean;
	};
	if (subtle.timingSafeEqual) return subtle.timingSafeEqual(da, db);
	const x = new Uint8Array(da);
	const y = new Uint8Array(db);
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
	return diff === 0;
}

export async function authorize(
	method: string,
	authorization: string | null,
	tokens: GatewayTokens,
): Promise<Decision> {
	if (!tokens.readToken && !tokens.adminToken) {
		return { allow: false, status: 503, error: "gateway_not_configured" };
	}
	const presented = bearer(authorization);
	if (!presented) return { allow: false, status: 401, error: "missing_bearer_token" };

	const isAdmin = tokens.adminToken !== null && (await sameSecret(presented, tokens.adminToken));
	if (isAdmin) return { allow: true, role: "admin" };

	const isReader = tokens.readToken !== null && (await sameSecret(presented, tokens.readToken));
	if (!isReader) return { allow: false, status: 401, error: "invalid_token" };
	if (!READ_METHODS.has(method.toUpperCase())) {
		return { allow: false, status: 403, error: "read_token_cannot_write" };
	}
	return { allow: true, role: "read" };
}
