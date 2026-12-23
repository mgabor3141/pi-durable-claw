/** Local time, as the conversation-time section and sender blocks show it: `TZ` when set, else the system zone, else UTC. */
import { setting } from "./env.ts";

/** The zone both `conversation-time` and sender timestamps use. */
export function localZone(): string {
	return setting(process.env, "TZ") || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** `YYYY-MM-DD HH:mm Zone (UTC+1)`: the local start time shown in `<conversation-time>`. */
export function formatLocalTime(date: Date): string {
	const zone = localZone();
	try {
		const local = new Intl.DateTimeFormat("sv-SE", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		}).format(date);
		const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" })
			.formatToParts(date)
			.find((part) => part.type === "timeZoneName")
			?.value.replace(/^GMT/, "UTC");
		return offset === undefined ? `${local} ${zone}` : `${local} ${zone} (${offset})`;
	} catch {
		return date.toISOString();
	}
}

/** RFC 3339 with seconds and an explicit offset: the local time and `+HH:MM` (DST-aware), or `Z` when the offset is
 * zero; an unusable zone falls back to UTC `Z`. */
export function formatRfc3339(date: Date, zone = localZone()): string {
	try {
		const local = new Intl.DateTimeFormat("sv-SE", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		})
			.format(date)
			.replace(" ", "T");
		const raw = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
			.formatToParts(date)
			.find((part) => part.type === "timeZoneName")
			?.value;
		const match = raw === undefined ? null : /^(?:GMT|UTC)?([+-]\d{2}:\d{2})$/u.exec(raw);
		const offset = raw === "GMT" || raw === "UTC" ? "+00:00" : match?.[1];
		if (offset !== undefined) return `${local}${offset === "+00:00" ? "Z" : offset}`;
	} catch {
		// A zone Intl does not know: fall back to UTC below.
	}
	return `${date.toISOString().replace(/\.\d{3}Z$/u, "Z")}`;
}
