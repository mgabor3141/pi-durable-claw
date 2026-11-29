import type { Page } from "playwright-core";

/**
 * Recognise a bot wall's page in what the browser loaded, so a challenge is not returned as the page's content and the
 * ledger can back off. We only recognise: nothing here clicks, solves or waits on anyone's behalf beyond letting a
 * JavaScript interstitial run its course.
 *
 * The markers are deliberately narrow. Cloudflare's `/cdn-cgi/challenge-platform/` script and Turnstile or reCAPTCHA
 * frames also sit on ordinary pages (a login form, passive bot management), so a captcha frame counts only on a page
 * with little text of its own.
 */
export interface PageSignals {
	readonly title: string;
	/** The body's text, the first few thousand characters. */
	readonly text: string;
	/** The document's HTML, the first 200 KB. */
	readonly html: string;
	/** The `src` of every iframe. */
	readonly frames: readonly string[];
}

export type ChallengeKind = "interstitial" | "captcha" | "block";

export interface Challenge {
	readonly vendor: string;
	readonly kind: ChallengeKind;
}

/** Below this much body text, a page that carries a captcha frame is the captcha. */
const SHORT_TEXT = 1_500;

export function classifyChallenge(signals: PageSignals): Challenge | undefined {
	const { title, text, html, frames } = signals;
	const short = text.trim().length < SHORT_TEXT;
	if (/^just a moment/iu.test(title.trim()) || (short && /_cf_chl_opt|cf-chl-|cf_chl_/u.test(html))) return { vendor: "cloudflare", kind: "interstitial" };
	if (/attention required!\s*\|\s*cloudflare/iu.test(title) || /sorry, you have been blocked/iu.test(text)) return { vendor: "cloudflare", kind: "block" };
	if (frames.some((src) => /captcha-delivery\.com/iu.test(src)) || /(?:geo|ct)\.captcha-delivery\.com/iu.test(html)) return { vendor: "datadome", kind: "captcha" };
	if (/id=["']px-captcha["']|_pxCaptcha/u.test(html) || (short && /press (?:&|and) hold/iu.test(text))) return { vendor: "perimeterx", kind: "captcha" };
	if (/^access denied$/iu.test(title.trim()) && /reference\s*#/iu.test(text)) return { vendor: "akamai", kind: "block" };
	if (short && /_Incapsula_Resource/u.test(html)) return { vendor: "imperva", kind: "block" };
	if (short && frames.some((src) => /hcaptcha\.com|recaptcha\/(?:api2|enterprise)|challenges\.cloudflare\.com/iu.test(src))) return { vendor: "captcha", kind: "captcha" };
	return undefined;
}

/** What the page shows now. A page navigating away (an interstitial that cleared) has no signals yet. */
export async function pageSignals(page: Page): Promise<PageSignals | undefined> {
	try {
		return await page.evaluate(() => {
			const doc = (globalThis as unknown as {
				document: {
					title: string;
					body: { innerText: string } | null;
					documentElement: { outerHTML: string };
					querySelectorAll(selector: string): ArrayLike<{ src: string }>;
				};
			}).document;
			return {
				title: doc.title,
				text: (doc.body?.innerText ?? "").slice(0, 5_000),
				html: doc.documentElement.outerHTML.slice(0, 200_000),
				frames: Array.from(doc.querySelectorAll("iframe"), (frame) => frame.src),
			};
		});
	} catch {
		return undefined;
	}
}
