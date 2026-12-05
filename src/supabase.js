import { createClient } from "@supabase/supabase-js";
import ws from "ws";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
	realtime: { transport: ws },
});

export async function loadEnvFromSupabase() {
	const { data, error } = await supabase.from("misc_settings").select("*").single();
	if (error) throw error;

	const guildNames = [];
	let i = 1;
	while (true) {
		const key = i == 1 ? "guild_name" : `guild_name${i}`;
		if (data[key]) {
			guildNames.push(data[key]);
			i++;
		} else {
			break;
		}
	}

	return {
		dcToken: data.dc_token,
		guildNames,
		botTextSendChannelId: data.channel_id,
		wordleChannelId: data.wordle_channel,
		serverId: data.server_id,
		apiKeyId: data.api_key_channel_id,
		secretChannelId: data.secret_channel_id?.trim() || null,
	};
}

export async function loadBannedPlayers() {
	const { data, error } = await supabase.from("banned_uuids").select("uuid");
	if (error) throw error;

	return new Set(data.map(row => row.uuid.replace(/-/g, "").toLowerCase()));
}

export async function addChangelogEntry(text, timestamp) {
	const { error } = await supabase.from("changelog").insert({ text, timestamp });
	if (error) throw error;
}

export async function getAllPlayerCredentials() {
	const { data, error } = await supabase.from("player_credentials").select("*").neq("status", "Not in guild");
	if (error) throw error;

	const credentialsMap = new Map();
	data.forEach(player => {
		credentialsMap.set(player.uuid.replace(/-/g, ""), { ...player, uuid: player.uuid.replace(/-/g, "") });
	});

	return credentialsMap;
}

export async function getMostRecentStats() {
	try {
		// Bounded so this cannot grow without limit as history accumulates. Rows come back
		// newest-first, so the cap only ever drops the oldest days.
	const { data, error } = await supabase.from("player_all_statistics").select("uuid, experiences, money").order("day", { ascending: false }).limit(5000);
		if (error) throw error;
		if (data.length >= 5000) console.warn(`Stats query hit the 5000 row cap; oldest days were ignored.`);

		const statsMap = new Map();
		let skippedRows = 0;

		// Rows come back newest-first, so the first usable row per player wins. Rows with
		// missing arrays are skipped rather than throwing, which previously wiped the stats
		// of every single player because of one bad row.
		for (const stat of data) {
			const normalizedUuid = stat.uuid?.replace(/-/g, "");
			if (!normalizedUuid || statsMap.has(normalizedUuid)) continue;

			if (!Array.isArray(stat.experiences) || !Array.isArray(stat.money)) {
				skippedRows++;
				continue;
			}

			statsMap.set(normalizedUuid, {
				skyblockLevel: stat.experiences[0],
				catacombsLevel: stat.experiences[3],
				networth: stat.money[0],
			});
		}

		if (skippedRows) console.warn(`Skipped ${skippedRows} stat rows with missing experience/money data.`);

		return statsMap;
	} catch (error) {
		console.error("Failed to load most recent stats from Supabase:", error);
		return new Map();
	}
}

export async function getRecentSkillStatistics(fromDay, toDay) {
	const pageSize = 1000;
	const rows = [];
	let from = 0;

	while (true) {
		const { data, error } = await supabase
			.from("player_all_statistics")
			.select("uuid, day, experiences, selections")
			.gte("day", fromDay)
			.lte("day", toDay)
			.order("day", { ascending: true })
			.order("uuid", { ascending: true })
			.range(from, from + pageSize - 1);

		if (error) throw error;
		rows.push(...data);
		if (data.length < pageSize) break;
		from += pageSize;
	}

	return rows;
}

export async function insertPlayerStatistics(newStatsToInsert) {
	try {
		const { error } = await supabase.from("player_all_statistics").upsert(newStatsToInsert, { onConflict: ["uuid", "day"] });
		if (error) throw error;
		return true;
	} catch (err) {
		console.error("Supabase insert failed:", err);
		return false;
	}
}

export async function upsertPlayerCredentials(uuid, ign, discordId, status) {
	const { error } = await supabase.from("player_credentials").upsert(
		{
			uuid: uuid.replace(/-/g, ""),
			ign,
			discord_id: discordId,
			status: status,
		},
		{
			onConflict: "uuid",
		},
	);

	if (error) throw error;
}

export async function updatePlayerIgn(mc_uuid, newIgn) {
	const { error } = await supabase.from("player_credentials").update({ ign: newIgn }).eq("uuid", mc_uuid.replace(/-/g, ""));
	if (error) throw error;
}

export async function updatePlayerStatus(mc_uuid, status) {
	const { error } = await supabase.from("player_credentials").update({ status: status }).eq("uuid", mc_uuid.replace(/-/g, ""));
	if (error) throw error;
}
