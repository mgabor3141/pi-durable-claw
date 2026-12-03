// The web side of the harness: which web app it serves, and which web apps served elsewhere may call it. T3's desktop
// and phone apps always may; these settings are about browsers.
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type Env, setting, settingList } from "./env.ts";

export type Frontend = {
	/** The web app served: a built T3 web app's folder, `false` for none, `undefined` for the one the bridge comes with. */
	readonly webApp: string | false | undefined;
	/** The web apps served elsewhere that may call this harness, each by its origin (`https://app.example`). */
	readonly origins: readonly string[];
};

/**
 * `CLAW_WEB_APP`: unset, the T3 web app the bridge comes with; `none`, no web app; else the folder of a built T3 web
 * app as the harness sees it (in the image, `data/harness/web` on the server is `/data/web`).
 * `CLAW_CORS_ORIGINS`: the web apps served elsewhere that may call, comma-separated.
 * A value that cannot work fails loudly, by its setting's name: a folder that holds no web app (the bridge refuses
 * one too, but late and by its option's name), and an origin written as no browser sends it, which would never match.
 */
export function frontendConfig(env: Env): Frontend {
	const webApp = setting(env, "CLAW_WEB_APP");
	if (webApp !== undefined && webApp !== "none") {
		if (!isAbsolute(webApp)) throw new Error(`CLAW_WEB_APP must be "none" or the absolute path of a built web app's folder, not ${JSON.stringify(webApp)}`);
		if (!existsSync(join(webApp, "index.html"))) throw new Error(`CLAW_WEB_APP must be "none" or the folder of a built web app, as the harness sees it: ${webApp} holds no index.html`);
	}
	const origins = settingList(env, "CLAW_CORS_ORIGINS");
	for (const origin of origins) {
		if (!isOrigin(origin)) throw new Error(`CLAW_CORS_ORIGINS takes a web app's origin as a browser sends it, like https://app.example (lowercase, nothing after the host but a port that is not the default), not ${JSON.stringify(origin)}`);
	}
	return { webApp: webApp === "none" ? false : webApp, origins };
}

/** Whether a browser would send exactly this as a page's origin. */
function isOrigin(value: string): boolean {
	if (/^https?:\/\//u.test(value)) return URL.canParse(value) && new URL(value).origin === value;
	// A desktop app's own scheme, as T3's `t3code://app`: a build of the app under another name has another.
	return /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+$/u.test(value);
}

/**
 * What `claw pair` prints: the code, the link that pairs with this harness, and for each web app served elsewhere the
 * link that adds this harness to it. That link is T3's own (`/pair?host=…&label=…#token=…`, its
 * `buildHostedPairingUrl`): any T3 web app asks before it connects to the host named. `base` is where a browser reaches
 * this harness.
 */
export function pairingText(input: { readonly code: string; readonly base: string; readonly label: string; readonly frontend: Frontend }): string {
	const { code, base, label, frontend } = input;
	const lines = [
		`Pairing code (single use): ${code}`,
		"",
		frontend.webApp === false
			? "  Paste into the T3 desktop app's Add environment (this harness serves no web app):"
			: "  Open in a browser (pairs and opens the web app), or paste into the T3 desktop app's Add environment:",
		`  ${base}/pair#token=${code}`,
		"",
	];
	for (const origin of frontend.origins) {
		// A desktop app pairs with the link above.
		if (!/^https?:/u.test(origin)) continue;
		// T3 makes this link for an https address only (its `resolveHostedPairingUrl`): a browser blocks an https page's
		// calls to plain http, all but those to the machine it runs on.
		if (origin.startsWith("https:") && !base.startsWith("https:")) {
			lines.push(`  No link for the web app at ${origin}: T3 makes one for an https address only, and this harness is at ${base}.`, "  Turn on remote access (claw remote), or set CLAW_PUBLIC_URL to an https address.", "");
			continue;
		}
		const link = new URL("/pair", origin);
		link.searchParams.set("host", base);
		link.searchParams.set("label", label);
		link.hash = new URLSearchParams({ token: code }).toString();
		lines.push(`  Or add this harness to the web app at ${origin}:`, `  ${link}`, "");
	}
	return lines.join("\n");
}
