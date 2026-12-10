/**
 * JSON shapes of the cloud API (cloud/, a Cloudflare Worker): accounts,
 * profiles, quick play, the public room browser and the ranked queue.
 * Shared by the worker and the page (types, and a constant or two).
 */

export type RoomKind = "private" | "casual" | "ranked";

/**
 * Ranked rooms get codes of this length (private and casual ones are
 * shorter), so a ranked code is recognisable after its room has closed.
 */
export const RANKED_CODE_LENGTH = 8;

export interface MatchSummary {
	id: string;
	kind: RoomKind;
	/** Unix ms. */
	at: number;
	place: number;
	/** Karts in the race (casual: bots included). */
	karts: number;
	/** Ranked only: displayed rating before and after. */
	ratingBefore: number | null;
	ratingAfter: number | null;
	/** Ranked only: left before the finish (scored last). */
	left: boolean;
}

export interface Profile {
	id: string;
	name: string;
	/** Kart looks (validated server-side with cleanLooks from src/net/looks.ts). */
	looks: unknown;
	/** At least one passkey guards this account. */
	secured: boolean;
	rating: number;
	tier: string;
	mu: number;
	sigma: number;
	ranked: { races: number; wins: number };
	stats: { races: number; wins: number; podiums: number };
	recent: MatchSummary[];
}

/** POST /api/guest. Keep `secret`: it signs this device in again. */
export interface GuestResponse {
	id: string;
	secret: string;
	token: string;
	profile: Profile;
}

/** POST /api/session, /api/session/refresh, /api/passkey/login/verify. */
export interface SessionResponse {
	id: string;
	token: string;
	profile: Profile;
	/**
	 * POST /api/session only: the device secret is single-use, and this is
	 * its replacement (the old one no longer works). Store it.
	 */
	secret?: string;
}

/** POST /api/ticket and /api/quickplay: a short-lived pass into one room. */
export interface TicketResponse {
	code: string;
	ticket: string;
}

/** GET /api/rooms entry. */
export interface PublicRoom {
	code: string;
	players: number;
	capacity: number;
	seed: number;
	/** "lobby", or the race's sim phase: "countdown" | "racing" | "finished". */
	phase: string;
}

/** Messages on the ranked queue WebSocket (GET /api/ranked?ticket=…). */
export type QueueMessage =
	| {
			type: "queue";
			/** Players searching right now (you included). */
			size: number;
			/** Players needed to start. */
			min: number;
	  }
	| { type: "matched"; code: string; ticket: string }
	| {
			type: "error";
			message: string;
			/** The ranked room the account is still in (it may rejoin it). */
			room?: string;
	  };

/** Options for navigator.credentials, plus a signed challenge to send back. */
export interface PasskeyOptions<T> {
	options: T;
	challenge: string;
}
