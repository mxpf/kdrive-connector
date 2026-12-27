import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { Octokit } from "octokit";
import {
	fetchUpstreamAuthToken,
	internalServerErrorResponse,
	redirectToGithub,
	type Props,
} from "./utils";
import { assertOpenPayload, createOpenPayload, signKDrivePayload, verifyKDrivePayload } from "../../src/operation-token.js";
import { logOperationalError, logOperationalInfo } from "../../src/operational-logging.js";
import { serveBinaryExport } from "../../src/binary-export.js";
import { serveBinaryUploadSlot } from "../../src/binary-upload-slot.js";
import { KDriveClient } from "../../src/kdrive-client.js";
import {
	addApprovedClient,
	bindStateToSession,
	createOAuthState,
	generateCSRFProtection,
	isClientApproved,
	OAuthError,
	renderApprovalDialog,
	validateCSRFToken,
	validateOAuthState,
} from "./workers-oauth-utils";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();

app.use("*", async (c, next) => {
	const startedAt = Date.now();
	await next();
	const pathname = new URL(c.req.url).pathname;
	const operation = pathname === "/authorize"
		? "oauth_authorize"
		: pathname === "/callback"
			? "oauth_callback"
			: pathname.startsWith("/open/")
				? "open_link"
				: pathname.startsWith("/upload/")
					? "binary_upload_slot"
					: "default_handler";
	logOperationalInfo({
		event: "kdrive.http.completed",
		operation,
		method: c.req.method,
		durationMs: Date.now() - startedAt,
		httpStatus: c.res.status,
		ok: c.res.ok,
	});
});

app.all("/binary/:token", async (c) => {
	const client = new KDriveClient({
		apiBaseUrl: "https://api.infomaniak.com", authorizeUrl: "", tokenUrl: "", redirectUri: "",
		oauthScope: "drive", tokenFile: "", maxReadBytes: 0, maxUploadBytes: 0,
	}, { getAccessToken: async () => c.env.KDRIVE_ACCESS_TOKEN });
	return serveBinaryExport(c.req.raw, c.req.param("token"), {
		secret: c.env.KDRIVE_OPERATION_SECRET, subject: c.env.ALLOWED_GITHUB_LOGIN,
		driveId: Number(c.env.KDRIVE_DRIVE_ID), maxBytes: Number(c.env.KDRIVE_MAX_BINARY_BYTES), client,
	});
});

app.all("/upload/:token", async (c) => {
	const driveId = Number(c.env.KDRIVE_DRIVE_ID);
	const client = new KDriveClient({
		apiBaseUrl: "https://api.infomaniak.com", authorizeUrl: "", tokenUrl: "", redirectUri: "",
		oauthScope: "drive", tokenFile: "", maxReadBytes: 0, maxUploadBytes: 0,
	}, { getAccessToken: async () => c.env.KDRIVE_ACCESS_TOKEN });
	// The same owner-and-drive nonce store that issued the slot in the MCP session.
	const nonces = c.env.KDRIVE_OPERATION_NONCES.getByName(`${c.env.ALLOWED_GITHUB_LOGIN.toLowerCase()}:${driveId}`);
	const origin = new URL(c.env.KDRIVE_CONNECTOR_BASE_URL).origin;
	return serveBinaryUploadSlot(c.req.raw, c.req.param("token"), {
		secret: c.env.KDRIVE_OPERATION_SECRET, subject: c.env.ALLOWED_GITHUB_LOGIN, driveId,
		maxBytes: Number(c.env.KDRIVE_MAX_BINARY_BYTES), client,
		nonceStore: { consume: (jti, now) => nonces.consume(jti, now) },
		buildOpenUrl: async (file) => `${origin}/open/${await signKDrivePayload(c.env.KDRIVE_OPERATION_SECRET,
			createOpenPayload({ driveId, fileId: file.id, path: file.path ?? `/${file.name}` }, 24 * 60 * 60 * 1000))}`,
	});
});

app.get("/open/:token", async (c) => {
	try {
		const payload = await verifyKDrivePayload(c.env.KDRIVE_OPERATION_SECRET, c.req.param("token"));
		assertOpenPayload(payload);
		if (String(payload.driveId) !== c.env.KDRIVE_DRIVE_ID) return c.text("This kDrive link is not valid here.", 403);
		const target = `https://ksuite.infomaniak.com/all/kdrive/app/drive/${payload.driveId}/files/${payload.fileId}`;
		return new Response(null, {
			status: 302,
			headers: {
				location: target,
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
			},
		});
	} catch {
		return c.text("This Open in kDrive link is invalid or expired.", 410);
	}
});

app.get("/authorize", async (c) => {
	const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
	const { clientId } = oauthReqInfo;
	if (!clientId) {
		return c.text("Invalid request", 400);
	}

	// Check if client is already approved
	if (await isClientApproved(c.req.raw, clientId, c.env.COOKIE_ENCRYPTION_KEY)) {
		// Skip approval dialog but still create secure state and bind to session
		const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);
		return redirectToGithub(c.req.raw, stateToken, c.env.GITHUB_CLIENT_ID, { "Set-Cookie": sessionBindingCookie });
	}

	// Generate CSRF protection for the approval form
	const { token: csrfToken, setCookie } = generateCSRFProtection();

	return renderApprovalDialog(c.req.raw, {
		client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
		csrfToken,
		server: {
			description: "Secure read/write access to the owner's Infomaniak kDrive. Only the configured GitHub account may authorize this connection.",
			logo: new URL("/kdrive-connector-logo.png", c.req.url).href,
			name: "kDrive Connector",
		},
		setCookie,
		state: { oauthReqInfo },
	});
});

app.post("/authorize", async (c) => {
	try {
		// Read form data once
		const formData = await c.req.raw.formData();

		// Validate CSRF token
		validateCSRFToken(formData, c.req.raw);

		// Extract state from form data
		const encodedState = formData.get("state");
		if (!encodedState || typeof encodedState !== "string") {
			return c.text("Missing state in form data", 400);
		}

		let state: { oauthReqInfo?: AuthRequest };
		try {
			state = JSON.parse(atob(encodedState));
		} catch (_e) {
			return c.text("Invalid state data", 400);
		}

		if (!state.oauthReqInfo || !state.oauthReqInfo.clientId) {
			return c.text("Invalid request", 400);
		}

		// Add client to approved list
		const approvedClientCookie = await addApprovedClient(
			c.req.raw,
			state.oauthReqInfo.clientId,
			c.env.COOKIE_ENCRYPTION_KEY,
		);

		// Create OAuth state and bind it to this user's session
		const { stateToken } = await createOAuthState(state.oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);

		// Set both cookies: approved client list + session binding
		const headers = new Headers();
		headers.append("Set-Cookie", approvedClientCookie);
		headers.append("Set-Cookie", sessionBindingCookie);

		return redirectToGithub(c.req.raw, stateToken, c.env.GITHUB_CLIENT_ID, headers);
	} catch (error: unknown) {
		logOperationalError({
			event: "kdrive.oauth.failed",
			stage: "authorize",
			errorCategory: error instanceof OAuthError ? "oauth_error" : "application_error",
		});
		if (error instanceof OAuthError) {
			return error.toResponse();
		}
		// Unexpected non-OAuth error
		return internalServerErrorResponse();
	}
});

/**
 * OAuth Callback Endpoint
 *
 * This route handles the callback from GitHub after user authentication.
 * It exchanges the temporary code for an access token, then stores some
 * user metadata & the auth token as part of the 'props' on the token passed
 * down to the client. It ends by redirecting the client back to _its_ callback URL
 *
 * SECURITY: This endpoint validates that the state parameter from GitHub
 * matches both:
 * 1. A valid state token in KV (proves it was created by our server)
 * 2. The __Host-CONSENTED_STATE cookie (proves THIS browser consented to it)
 *
 * This prevents CSRF attacks where an attacker's state token is injected
 * into a victim's OAuth flow.
 */
app.get("/callback", async (c) => {
	// Validate OAuth state with session binding
	// This checks both KV storage AND the session cookie
	let oauthReqInfo: AuthRequest;
	let clearSessionCookie: string;

	try {
		const result = await validateOAuthState(c.req.raw, c.env.OAUTH_KV);
		oauthReqInfo = result.oauthReqInfo;
		clearSessionCookie = result.clearCookie;
	} catch (error: unknown) {
		if (error instanceof OAuthError) {
			return error.toResponse();
		}
		logOperationalError({
			event: "kdrive.oauth.failed",
			stage: "validate_callback_state",
			errorCategory: "application_error",
		});
		// Unexpected non-OAuth error
		return internalServerErrorResponse();
	}

	if (!oauthReqInfo.clientId) {
		return c.text("Invalid OAuth request data", 400);
	}

	// Exchange the code for an access token
	const [accessToken, errResponse] = await fetchUpstreamAuthToken({
		client_id: c.env.GITHUB_CLIENT_ID,
		client_secret: c.env.GITHUB_CLIENT_SECRET,
		code: c.req.query("code"),
		redirect_uri: new URL("/callback", c.req.url).href,
		upstream_url: "https://github.com/login/oauth/access_token",
	});
	if (errResponse) return errResponse;

	// Fetch the user info from GitHub
	const user = await new Octokit({ auth: accessToken }).rest.users.getAuthenticated();
	const { login, name, email } = user.data;
	if (login.toLowerCase() !== c.env.ALLOWED_GITHUB_LOGIN.toLowerCase()) {
		return c.text("This GitHub account is not authorized to use the kDrive connector.", 403);
	}

	// Return back to the MCP client a new token
	const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
		metadata: {
			label: name,
		},
		// This will be available on this.props inside MyMCP
		props: {
			email,
			login,
			name,
		} as Props,
		request: oauthReqInfo,
		scope: oauthReqInfo.scope,
		userId: login,
	});

	// Clear the session binding cookie (one-time use) by creating response with headers
	const headers = new Headers({ Location: redirectTo });
	if (clearSessionCookie) {
		headers.set("Set-Cookie", clearSessionCookie);
	}

	return new Response(null, {
		status: 302,
		headers,
	});
});

export { app as GitHubHandler };
