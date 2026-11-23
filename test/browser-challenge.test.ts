import { describe, expect, it } from "vitest";
import { classifyChallenge, type PageSignals } from "../src/browser-challenge.ts";

const page = (signals: Partial<PageSignals>): PageSignals => ({ title: "", text: "", html: "", frames: [], ...signals });
const article = "A long article about something ordinary. ".repeat(60);

describe("recognising a bot wall's page", () => {
	it("Cloudflare's interstitial and its block page", () => {
		expect(classifyChallenge(page({ title: "Just a moment...", html: "<script>window._cf_chl_opt={}</script>" }))).toEqual({ vendor: "cloudflare", kind: "interstitial" });
		expect(classifyChallenge(page({ title: "", text: "Checking your browser", html: "<div id=\"cf-chl-widget\"></div>" }))).toEqual({ vendor: "cloudflare", kind: "interstitial" });
		expect(classifyChallenge(page({ title: "Attention Required! | Cloudflare", text: "Sorry, you have been blocked" }))).toEqual({ vendor: "cloudflare", kind: "block" });
	});

	it("DataDome, PerimeterX, Akamai and Imperva", () => {
		expect(classifyChallenge(page({ title: "etsy.com", frames: ["https://geo.captcha-delivery.com/captcha/?initialCid=x"] }))).toEqual({ vendor: "datadome", kind: "captcha" });
		expect(classifyChallenge(page({ html: "<div id=\"px-captcha\"></div>", text: "Press & Hold to confirm you are a human" }))).toEqual({ vendor: "perimeterx", kind: "captcha" });
		expect(classifyChallenge(page({ title: "Access Denied", text: "You don't have permission to access this page. Reference #18.abc" }))).toEqual({ vendor: "akamai", kind: "block" });
		expect(classifyChallenge(page({ html: "<script src=\"/_Incapsula_Resource?SWJIYLWA=1\"></script>", text: "Request unsuccessful." }))).toEqual({ vendor: "imperva", kind: "block" });
	});

	it("a captcha frame on a page with little else is the captcha", () => {
		expect(classifyChallenge(page({ text: "Verify you are human", frames: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x"] }))).toEqual({ vendor: "captcha", kind: "captcha" });
	});

	it("leaves ordinary pages alone: passive bot scripts, a login form's reCAPTCHA, a Turnstile widget beside content", () => {
		expect(classifyChallenge(page({ title: "The Cloudflare Blog", text: article, html: "<script src=\"/cdn-cgi/challenge-platform/scripts/jsd/main.js\"></script>" }))).toBeUndefined();
		expect(classifyChallenge(page({ title: "Sign in", text: article, frames: ["https://www.google.com/recaptcha/api2/anchor?k=x"] }))).toBeUndefined();
		expect(classifyChallenge(page({ title: "Contact", text: article, frames: ["https://challenges.cloudflare.com/turnstile/v0/x"] }))).toBeUndefined();
		expect(classifyChallenge(page({ title: "Access denied by policy — a blog post", text: article }))).toBeUndefined();
		expect(classifyChallenge(page({ title: "Example Domain", text: "This domain is for use in illustrative examples." }))).toBeUndefined();
	});
});
