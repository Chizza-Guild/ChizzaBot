// Skill XP alert logic. Kept separate from script.js so it can be tested without
// logging into Discord or fetching every guild member.

const DAY_MS = 24 * 60 * 60 * 1000;

// Only these skills have limits. The rest of the skills and all slayers are ignored.
export const SKILL_XP_LIMITS = {
	Farming: 25_000_000,
	Fishing: 25_000_000,
	Mining: 25_000_000,
	Combat: 25_000_000,
	Foraging: 25_000_000,
	Hunting: 25_000_000,
};

// Positions in player_all_statistics.experiences. The array is append-only.
const SKILLS = [
	{ name: "Farming", index: 6 },
	{ name: "Fishing", index: 1 },
	{ name: "Mining", index: 5 },
	{ name: "Combat", index: 12 },
	{ name: "Foraging", index: 9 },
	{ name: "Hunting", index: 13 },
];

const WINDOW_DAYS = 5;
const TOP_COUNT = 5;

export function todayUtc() {
	return new Date().toISOString().slice(0, 10);
}

export function offsetDay(day, offset) {
	const date = new Date(`${day}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() + offset);
	return date.toISOString().slice(0, 10);
}

export function daysBetween(fromDay, toDay) {
	const from = new Date(`${fromDay}T00:00:00Z`).getTime();
	const to = new Date(`${toDay}T00:00:00Z`).getTime();
	return Math.round((to - from) / DAY_MS);
}

function formatNumber(value) {
	return Number(value).toLocaleString("en-US");
}

function formatShortDay(day) {
	return new Intl.DateTimeFormat("en-US", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	}).format(new Date(`${day}T00:00:00Z`));
}

function normalizeUuid(uuid) {
	return typeof uuid === "string" ? uuid.replace(/-/g, "").toLowerCase() : "";
}

function memberName(member, uuid) {
	const name = member?.username ?? member?.ign ?? member?.name;
	return name && name !== "undefined" ? name : uuid;
}

function skillApiClosed(row) {
	const value = Array.isArray(row?.selections) ? row.selections[3] : null;
	return value === "true" || value === true;
}

function skillXp(row, index) {
	if (!Array.isArray(row?.experiences)) return null;
	const value = row.experiences[index];
	if (value == null) return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

export function buildXpAlerts(rows, members, { bannedUuids = new Set(), referenceDay = null } = {}) {
	const memberEntries = members instanceof Map ? [...members.entries()] : Object.entries(members ?? {});
	const normalizedMembers = new Map(memberEntries.map(([uuid, member]) => [normalizeUuid(uuid), member]));
	const normalizedBanned = new Set([...bannedUuids].map(normalizeUuid));

	const rowsByUuidAndDay = new Map();
	let latestDay = null;
	for (const row of rows ?? []) {
		const uuid = normalizeUuid(row?.uuid);
		const day = row?.day;
		if (!uuid || typeof day !== "string") continue;
		if (!latestDay || day > latestDay) latestDay = day;
		if (!rowsByUuidAndDay.has(uuid)) rowsByUuidAndDay.set(uuid, new Map());
		rowsByUuidAndDay.get(uuid).set(day, row);
	}

	const refDay = referenceDay ?? latestDay;
	if (!refDay) return [];

	const windowDays = Array.from({ length: WINDOW_DAYS + 1 }, (_, offset) => offsetDay(refDay, -offset));
	const alerts = [];

	for (const skill of SKILLS) {
		const limit = SKILL_XP_LIMITS[skill.name];
		if (!limit) continue;

		const gains = [];
		for (const [uuid, member] of normalizedMembers.entries()) {
			if (normalizedBanned.has(uuid)) continue;

			const playerRows = rowsByUuidAndDay.get(uuid);
			if (!playerRows) continue;

			// Stale or private skill API: do not alert on this player.
			const referenceRow = playerRows.get(refDay);
			if (!referenceRow || skillApiClosed(referenceRow)) continue;
			if (skillXp(referenceRow, skill.index) == null) continue;

			const entries = [];
			for (const day of windowDays) {
				const row = playerRows.get(day);
				if (!row || skillApiClosed(row)) continue;
				const xp = skillXp(row, skill.index);
				if (xp == null) continue;
				entries.push({ day, xp });
			}

			if (entries.length < 2) continue;

			const newest = entries[0];
			const oldest = entries[entries.length - 1];
			const gain = newest.xp - oldest.xp;
			if (!(gain > 0)) continue;

			gains.push({
				uuid,
				name: memberName(member, uuid),
				gain,
				oldestDay: oldest.day,
			});
		}

		gains.sort((a, b) => b.gain - a.gain || a.name.localeCompare(b.name));

		const offenders = gains.filter(entry => entry.gain > limit);
		if (offenders.length === 0) continue;

		const top = gains.slice(0, TOP_COUNT);
		const oldestDay = offenders.reduce((earliest, entry) => (entry.oldestDay < earliest ? entry.oldestDay : earliest), offenders[0].oldestDay);
		const span = daysBetween(oldestDay, refDay);

		const lines = [`⚠️ High ${skill.name} XP gain`];
		if (offenders.length === 1) {
			lines.push(`${offenders[0].name} gained ${formatNumber(offenders[0].gain)} ${skill.name} XP in the last 5 days`);
			lines.push(`(data: ${formatShortDay(oldestDay)} → ${formatShortDay(refDay)}, ${span} day${span === 1 ? "" : "s"}; limit: ${formatNumber(limit)})`);
		} else {
			lines.push(`${offenders.length} players exceeded ${formatNumber(limit)} ${skill.name} XP in the last 5 days`);
			lines.push(`(data: ${formatShortDay(oldestDay)} → ${formatShortDay(refDay)}, ${span} day${span === 1 ? "" : "s"})`);
		}

		lines.push("Top 5:");
		top.forEach((entry, index) => {
			lines.push(`- ${index + 1}. ${entry.name} — ${formatNumber(entry.gain)}`);
		});
		if (offenders.length > TOP_COUNT) {
			lines.push(`…and ${offenders.length - TOP_COUNT} more over the limit.`);
		}

		alerts.push({ skill: skill.name, content: lines.join("\n"), offenders, top });
	}

	return alerts;
}

export async function sendXpAlerts(channel, alerts, { dryRun = false } = {}) {
	let processed = 0;

	for (const alert of alerts) {
		console.log(`[xp-alert:${alert.skill}] ${alert.content.replace(/\n/g, " | ")}`);

		if (dryRun) {
			processed++;
			continue;
		}

		if (!channel) {
			console.warn(`No secret channel available; skipped ${alert.skill} XP alert.`);
			continue;
		}

		try {
			await channel.send({ content: alert.content, allowedMentions: { parse: [] } });
			processed++;
		} catch (error) {
			console.error(`Failed to send ${alert.skill} XP alert:`, error);
		}
	}

	return processed;
}
