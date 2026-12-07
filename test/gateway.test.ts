import { describe, expect, it } from "vitest";
import { MIN_TOKEN_LENGTH, authorize, bearer, sameSecret, tokensFrom } from "../api-gateway/auth";

const READ = "r".repeat(MIN_TOKEN_LENGTH);
const ADMIN = "a".repeat(MIN_TOKEN_LENGTH);
const tokens = tokensFrom({ VI_API_READ_TOKEN: READ, VI_API_ADMIN_TOKEN: ADMIN });

describe("vi-api gateway access policy", () => {
	it("fails closed when no token is configured", async () => {
		const d = await authorize("GET", `Bearer ${READ}`, tokensFrom({}));
		expect(d).toEqual({ allow: false, status: 503, error: "gateway_not_configured" });
	});

	it("ignores tokens shorter than the minimum", () => {
		expect(tokensFrom({ VI_API_READ_TOKEN: "short", VI_API_ADMIN_TOKEN: "x".repeat(31) })).toEqual({
			readToken: null,
			adminToken: null,
		});
	});

	it("requires a bearer token", async () => {
		expect(await authorize("GET", null, tokens)).toMatchObject({ allow: false, status: 401 });
		expect(await authorize("GET", `Basic ${READ}`, tokens)).toMatchObject({ allow: false, status: 401 });
	});

	it("rejects a wrong token", async () => {
		const d = await authorize("GET", `Bearer ${"z".repeat(MIN_TOKEN_LENGTH)}`, tokens);
		expect(d).toEqual({ allow: false, status: 401, error: "invalid_token" });
	});

	it("lets the read token read and nothing else", async () => {
		expect(await authorize("GET", `Bearer ${READ}`, tokens)).toEqual({ allow: true, role: "read" });
		expect(await authorize("head", `bearer ${READ}`, tokens)).toEqual({ allow: true, role: "read" });
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
			expect(await authorize(method, `Bearer ${READ}`, tokens)).toEqual({
				allow: false,
				status: 403,
				error: "read_token_cannot_write",
			});
		}
	});

	it("lets the admin token write", async () => {
		expect(await authorize("POST", `Bearer ${ADMIN}`, tokens)).toEqual({ allow: true, role: "admin" });
		expect(await authorize("GET", `Bearer ${ADMIN}`, tokens)).toEqual({ allow: true, role: "admin" });
	});

	it("allows no writes at all when only a read token is set", async () => {
		const readOnly = tokensFrom({ VI_API_READ_TOKEN: READ });
		expect(await authorize("POST", `Bearer ${READ}`, readOnly)).toMatchObject({ allow: false, status: 403 });
	});

	it("parses bearer headers strictly", () => {
		expect(bearer("Bearer abc")).toBe("abc");
		expect(bearer("Bearer  abc  ")).toBe("abc");
		expect(bearer("Bearer a b")).toBeNull();
		expect(bearer("Bearer")).toBeNull();
		expect(bearer(null)).toBeNull();
	});

	it("compares secrets of different lengths without throwing", async () => {
		expect(await sameSecret("abc", "abc")).toBe(true);
		expect(await sameSecret("abc", "abcd")).toBe(false);
	});
});
