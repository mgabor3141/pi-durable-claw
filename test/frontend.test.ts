// The web side of the harness, from its two settings: which web app is served (the bridge's, a build of your own, or
// none), which web apps served elsewhere may call, and what `claw pair` then prints.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { frontendConfig, pairingText } from "../src/frontend.ts";

it("serves the bridge's web app and lets no other web app call when nothing is set", () => {
	expect(frontendConfig({})).toEqual({ webApp: undefined, origins: [] });
	expect(frontendConfig({ CLAW_WEB_APP: " ", CLAW_CORS_ORIGINS: "" }), "a line left blank is no setting").toEqual({ webApp: undefined, origins: [] });
});

it("CLAW_WEB_APP is none, or the folder of a built web app; anything else stops the start", () => {
	expect(frontendConfig({ CLAW_WEB_APP: "none" }).webApp).toBe(false);
	const root = mkdtempSync(join(tmpdir(), "claw-frontend-"));
	const built = join(root, "web");
	mkdirSync(built);
	writeFileSync(join(built, "index.html"), "<p>mine</p>");
	expect(frontendConfig({ CLAW_WEB_APP: ` ${built} ` }).webApp).toBe(built);
	expect(() => frontendConfig({ CLAW_WEB_APP: join(root, "typo") })).toThrow(`CLAW_WEB_APP must be "none" or the folder of a built web app, as the harness sees it: ${join(root, "typo")} holds no index.html`);
	expect(() => frontendConfig({ CLAW_WEB_APP: root }), "a folder without the app's page").toThrow("holds no index.html");
	expect(() => frontendConfig({ CLAW_WEB_APP: "data/web" })).toThrow(`CLAW_WEB_APP must be "none" or the absolute path of a built web app's folder, not "data/web"`);
	expect(() => frontendConfig({ CLAW_WEB_APP: "false" }), "a word that is not none is taken for a path").toThrow("absolute path");
});

it("CLAW_CORS_ORIGINS takes origins as a browser sends them, and refuses one that would never match", () => {
	expect(frontendConfig({ CLAW_CORS_ORIGINS: "https://app.t3.codes, http://claw.lan:3775 ,myapp://app" }).origins).toEqual(["https://app.t3.codes", "http://claw.lan:3775", "myapp://app"]);
	for (const wrong of ["https://app.t3.codes/", "https://app.t3.codes/pair", "https://App.T3.Codes", "https://app.t3.codes:443", "app.t3.codes", "*", "https://user@app.t3.codes", "myapp://app/"]) {
		expect(() => frontendConfig({ CLAW_CORS_ORIGINS: `https://fine.example,${wrong}` }), wrong).toThrow(`CLAW_CORS_ORIGINS takes a web app's origin as a browser sends it, like https://app.example (lowercase, nothing after the host but a port that is not the default), not ${JSON.stringify(wrong)}`);
	}
});

const served = { webApp: undefined, origins: [] } as const;

it("claw pair prints the code and the link as before when the harness serves its web app", () => {
	expect(pairingText({ code: "ABCD2345", base: "http://127.0.0.1:3775", label: "claw", frontend: served })).toBe(
		[
			"Pairing code (single use): ABCD2345",
			"",
			"  Open in a browser (pairs and opens the web app), or paste into the T3 desktop app's Add environment:",
			"  http://127.0.0.1:3775/pair#token=ABCD2345",
			"",
		].join("\n"),
	);
});

it("claw pair does not send a browser to a harness that serves no web app", () => {
	const text = pairingText({ code: "ABCD2345", base: "https://claw.tail1234.ts.net", label: "claw", frontend: { webApp: false, origins: [] } });
	expect(text).toContain("Pairing code (single use): ABCD2345\n");
	expect(text).toContain("  Paste into the T3 desktop app's Add environment (this harness serves no web app):\n  https://claw.tail1234.ts.net/pair#token=ABCD2345\n");
	expect(text).not.toContain("Open in a browser");
});

it("claw pair prints, for each web app served elsewhere, T3's link that adds this harness to it", () => {
	const text = pairingText({ code: "ABCD2345", base: "https://claw.tail1234.ts.net", label: "my claw", frontend: { webApp: false, origins: ["https://app.t3.codes", "myapp://app", "http://other.lan:3775"] } });
	const links = text.split("\n").filter((line) => line.startsWith("  http")).map((line) => line.trim());
	expect(links).toEqual([
		"https://claw.tail1234.ts.net/pair#token=ABCD2345",
		"https://app.t3.codes/pair?host=https%3A%2F%2Fclaw.tail1234.ts.net&label=my+claw#token=ABCD2345",
		"http://other.lan:3775/pair?host=https%3A%2F%2Fclaw.tail1234.ts.net&label=my+claw#token=ABCD2345",
	]);
	expect(text).toContain("  Or add this harness to the web app at https://app.t3.codes:\n");
	expect(text, "a desktop app of another name pairs with the first link").not.toContain("myapp://app");
	// What T3's web app reads from such a link (its `readHostedPairingRequest`): the host and label in the query, the code after the `#`.
	const link = new URL(links[1]!);
	expect([link.pathname, link.searchParams.get("host"), link.searchParams.get("label"), new URLSearchParams(link.hash.slice(1)).get("token")]).toEqual(["/pair", "https://claw.tail1234.ts.net", "my claw", "ABCD2345"]);
});

it("claw pair says why an https web app gets no link while the harness is reached over plain http, and what to set", () => {
	const text = pairingText({ code: "ABCD2345", base: "http://127.0.0.1:3775", label: "claw", frontend: { webApp: undefined, origins: ["https://app.t3.codes", "http://other.lan:3775"] } });
	expect(text).toContain("  No link for the web app at https://app.t3.codes: T3 makes one for an https address only, and this harness is at http://127.0.0.1:3775.\n  Turn on remote access (claw remote), or set CLAW_PUBLIC_URL to an https address.\n");
	expect(text).not.toContain("https://app.t3.codes/pair");
	expect(text, "a web app on plain http may call plain http").toContain("  http://other.lan:3775/pair?host=http%3A%2F%2F127.0.0.1%3A3775&label=claw#token=ABCD2345\n");
});
