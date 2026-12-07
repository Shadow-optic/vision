/**
 * `vision-api`: the Rust `vi-api` service on Cloudflare Containers, behind a
 * token gateway.
 *
 *   public Worker ──Bearer read token──▶ this Worker ──▶ ViApi container ──▶ Postgres
 *   counsel/operator ──Bearer admin token──┘
 *
 * The container image is the repository's `Dockerfile`. Postgres is external
 * (a container's disk does not survive a restart), reached through the
 * `DATABASE_URL` secret. Migrations run when the container starts.
 */
import { Container, getContainer } from "@cloudflare/containers";
import { authorize, tokensFrom } from "./auth.ts";

export interface GatewayEnv {
	VI_API: DurableObjectNamespace<ViApi>;
	/** Secret. Postgres URL, e.g. `postgres://user:pass@host/db?sslmode=require`. */
	DATABASE_URL?: string;
	/** Secret. Held by the public Worker as its `VI_API_TOKEN`; allows reads only. */
	VI_API_READ_TOKEN?: string;
	/** Secret. Allows every route, including counsel writes and ingestion. */
	VI_API_ADMIN_TOKEN?: string;
	/** Secret, optional. CourtListener token for complete opinion text. */
	CL_API_TOKEN?: string;
	DATABASE_MAX_CONNECTIONS?: string;
	RUST_LOG?: string;
	INGEST_SOURCES?: string;
	CL_SEARCH_QUERIES?: string;
	CL_FEED_COURTS?: string;
	CL_COURTS_PAGES?: string;
	INGEST_PIPELINE?: string;
	INGEST_PIPELINE_LIMIT?: string;
}

/** Variables passed into the container when they are set on the Worker. */
const PASSTHROUGH = [
	"DATABASE_URL",
	"DATABASE_MAX_CONNECTIONS",
	"RUST_LOG",
	"CL_API_TOKEN",
	"INGEST_SOURCES",
	"CL_SEARCH_QUERIES",
	"CL_FEED_COURTS",
	"CL_COURTS_PAGES",
	"INGEST_PIPELINE",
	"INGEST_PIPELINE_LIMIT",
] as const;

export class ViApi extends Container<GatewayEnv> {
	override defaultPort = 8080;
	// Long enough that steady traffic never sees a cold start (migrations +
	// startup take a few seconds), short enough not to bill an idle night.
	override sleepAfter = "30m";
	// Outbound access is needed for Postgres and the CourtListener feeds.
	override enableInternet = true;

	constructor(ctx: DurableObjectState<{}>, env: GatewayEnv) {
		super(ctx, env);
		const vars: Record<string, string> = { BIND_ADDR: "0.0.0.0:8080" };
		for (const key of PASSTHROUGH) {
			const value = env[key]?.trim();
			if (value) vars[key] = value;
		}
		this.envVars = vars;
	}

	override onError(error: unknown): never {
		console.error(JSON.stringify({ event: "container_error", error: String(error) }));
		throw error;
	}
}

function json(value: unknown, status: number, extra: HeadersInit = {}): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
	});
}

/** A single named instance: one database pool, one ingestion cursor writer. */
const INSTANCE = "primary";

export default {
	async fetch(request: Request, env: GatewayEnv): Promise<Response> {
		const url = new URL(request.url);
		const tokens = tokensFrom(env);

		// Unauthenticated liveness of the gateway itself. It never wakes the
		// container and reveals only whether configuration is present.
		if (url.pathname === "/_gateway/health") {
			const configured = {
				database_url: Boolean(env.DATABASE_URL?.trim()),
				read_token: tokens.readToken !== null,
				admin_token: tokens.adminToken !== null,
			};
			const ok = configured.database_url && (configured.read_token || configured.admin_token);
			return json({ gateway: "vision-api", ok, configured }, ok ? 200 : 503);
		}

		const decision = await authorize(request.method, request.headers.get("authorization"), tokens);
		if (!decision.allow) {
			const extra: HeadersInit = decision.status === 401 ? { "www-authenticate": 'Bearer realm="vision-api"' } : {};
			return json({ error: decision.error }, decision.status, extra);
		}
		if (!env.DATABASE_URL?.trim()) {
			return json({ error: "database_url_not_configured" }, 503);
		}

		// The token stops here: vi-api never sees it, so it cannot be logged there.
		const headers = new Headers(request.headers);
		headers.delete("authorization");
		headers.set("x-vi-gateway-role", decision.role);
		const forwarded = new Request(request, { headers });

		try {
			return await getContainer(env.VI_API, INSTANCE).fetch(forwarded);
		} catch (error) {
			console.error(JSON.stringify({ event: "container_unavailable", error: String(error) }));
			return json({ error: "backend_unavailable" }, 503, { "retry-after": "10" });
		}
	},
} satisfies ExportedHandler<GatewayEnv>;
