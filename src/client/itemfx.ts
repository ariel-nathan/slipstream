/**
 * Item events for the client (sounds, the local hit's impact frame, tip
 * input), found by diffing the observed worlds. Render-only: the sim never
 * hears about any of this, and a mispredicted event costs at most a stray
 * sound.
 */

import {
	HIT_SAFE_TICKS,
	Item,
	MAX_ALL_THINGS,
	type Track,
	type World,
} from "../sim/index.ts";
import type { ItemSound } from "./audio/index.ts";

/** Other karts' item events are heard within this many metres. */
const HEAR = 60;
/** More than this many ticks between observations: resync silently. */
const MAX_GAP = 30;

const READY: Record<number, ItemSound> = {
	[Item.Gust]: "gust-ready",
	[Item.Eddy]: "eddy-ready",
	[Item.Tailwind]: "tailwind-ready",
};
const USE: Record<number, ItemSound> = {
	[Item.Gust]: "gust",
	[Item.Eddy]: "eddy",
	[Item.Tailwind]: "tailwind",
};

export interface ItemFxSink {
	sound(kind: ItemSound, gain: number): void;
	/** The local kart was knocked (impact frame). */
	hit(): void;
}

export class ItemFx {
	/** The local player used an item on the last observed tick. */
	used = false;
	/** Seconds the local player has been holding a ready item. */
	heldFor = 0;

	private tick = -1;
	private item: number[] = [];
	private roll: number[] = [];
	private hit: number[] = [];
	private things = new Int8Array(MAX_ALL_THINGS);
	private thingS = new Float64Array(MAX_ALL_THINGS);
	private thingLat = new Float64Array(MAX_ALL_THINGS);

	constructor(private sink: ItemFxSink) {}

	reset(): void {
		this.tick = -1;
		this.used = false;
		this.heldFor = 0;
	}

	observe(w: World, track: Track, local: number, dt: number): void {
		this.used = false;
		const me = w.karts[local];
		if (me && me.item !== 0 && me.itemRoll === 0) this.heldFor += dt;
		else this.heldFor = 0;
		if (w.tick === this.tick) return;
		const gap = w.tick - this.tick;
		const live = this.tick >= 0 && gap > 0 && gap <= MAX_GAP && w.items;
		this.tick = w.tick;
		const L = track.length;
		// Distance gain from the local kart (along the track and across it).
		const near = (s: number, lat: number) => {
			if (!me) return 0;
			let ds = Math.abs(s - me.s) % L;
			if (ds > L / 2) ds = L - ds;
			const d = Math.hypot(ds, lat - me.lateral);
			return d > HEAR ? 0 : 1 / (1 + d / 10);
		};

		for (let i = 0; i < w.karts.length; i++) {
			const k = w.karts[i];
			if (!k) continue;
			const pItem = this.item[i] ?? 0;
			const pRoll = this.roll[i] ?? 0;
			const pHit = this.hit[i] ?? 0;
			if (live) {
				// A fresh knock starts at its top value and only counts down.
				const knocked = k.hit > HIT_SAFE_TICKS && k.hit > pHit;
				if (i === local) {
					if (pItem === 0 && k.item !== 0) this.sink.sound("roll", 1);
					else if (pRoll > 0 && k.itemRoll === 0 && k.item !== 0) {
						const s = READY[k.item];
						if (s) this.sink.sound(s, 1);
					}
					if (pItem !== 0 && pRoll === 0 && k.item === 0) {
						this.used = true;
						const s = USE[pItem];
						if (s) this.sink.sound(s, 1);
					}
					if (knocked) {
						this.sink.sound("hit", 1);
						this.sink.hit();
					}
				} else if (knocked) {
					const g = near(k.s, k.lateral);
					if (g > 0) this.sink.sound("hit", 0.45 * g);
				}
			}
			this.item[i] = k.item;
			this.roll[i] = k.itemRoll;
			this.hit[i] = k.hit;
		}

		// Things: others' throws appear, and anything that vanishes pops.
		for (let j = 0; j < MAX_ALL_THINGS; j++) {
			const t = w.things[j];
			const kind = t?.kind ?? 0;
			const was = this.things[j] as number;
			if (live && t) {
				if (kind !== 0 && was === 0 && t.owner !== local) {
					const g = near(t.s, t.lat);
					const s = USE[kind];
					if (g > 0 && s) this.sink.sound(s, 0.4 * g);
				} else if (kind === 0 && was !== 0) {
					const g = near(this.thingS[j] as number, this.thingLat[j] as number);
					if (g > 0) this.sink.sound("pop", 0.8 * g);
				}
			}
			this.things[j] = kind;
			if (t && kind !== 0) {
				this.thingS[j] = t.s;
				this.thingLat[j] = t.lat;
			}
		}
	}
}
