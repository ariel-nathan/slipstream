/**
 * Time Attack ghost: a whole run replayed from its inputs. A second world
 * (one kart, the run's rules) is stepped in lockstep with the race on screen,
 * so the ghost is exactly the run as it was driven, start boost and all.
 * Gaps show at every gate either kart reaches second ("Ana −0.42").
 * Client-side only: it never touches the live race.
 */
import type { Run } from "../../net/time-attack.ts";
import { runWorld, TIME_ATTACK_RULES } from "../../net/time-attack.ts";
import {
	cloneWorld,
	type Input,
	interpolateKart,
	type KartState,
	stepWorld,
	TICK_RATE,
	type Track,
	type World,
} from "../../sim/index.ts";
import { ghostView, SplitRow } from "../ghost/index.ts";
import type { GhostView } from "../render/ghost.ts";

/** Seconds the ghost takes to fade out after its finish. */
const END_FADE = 0.8;
/** Further ahead than this (a hitch, a hidden tab) it rebuilds from tick 0. */
const MAX_CATCHUP = 20 * TICK_RATE;

export class RunGhost {
	private row: SplitRow;
	/** HUD row with the live gap; place it under the timers. */
	readonly el: HTMLDivElement;
	private world: World;
	private prev: World;
	private readonly input: Input = { steer: 0, buttons: 0 };
	/** Tick each (lap, next gate) was reached, by the player and the ghost. */
	private mine = new Map<string, number>();
	private theirs = new Map<string, number>();
	private myGate = -1;
	private theirGate = -1;
	private readonly view = ghostView();

	constructor(
		readonly run: Run,
		readonly track: Track,
		readonly name: string,
	) {
		this.world = runWorld(track, TIME_ATTACK_RULES);
		this.prev = cloneWorld(this.world);
		this.row = new SplitRow(name);
		this.el = this.row.el;
	}

	/** Back to the grid (a new race). */
	reset(): void {
		this.world = runWorld(this.track, TIME_ATTACK_RULES);
		this.prev = cloneWorld(this.world);
		this.mine.clear();
		this.theirs.clear();
		this.myGate = -1;
		this.theirGate = -1;
		this.row.on.set(false);
	}

	dispose(): void {
		this.el.remove();
	}

	/**
	 * Call once per frame while racing: steps the ghost to `w.tick`, checks
	 * gaps against the player's kart, and returns the pose to draw between
	 * tick - 1 and tick at `alpha` (null once it has faded out).
	 */
	frame(w: World, local: number, alpha: number): GhostView | null {
		if (w.tick < this.world.tick || w.tick - this.world.tick > MAX_CATCHUP)
			this.reset();
		const me = w.karts[local];
		if (me) this.observe(me, w.tick, true);
		const g = this.world.karts[0] as KartState;
		while (this.world.tick < w.tick) {
			if (this.world.tick === w.tick - 1) this.prev = cloneWorld(this.world);
			const i = this.world.tick;
			this.input.steer = this.run.steer[i] ?? 0;
			this.input.buttons =
				i < this.run.steer.length ? (this.run.buttons[i] ?? 0) : 0;
			stepWorld(this.world, this.track, [this.input]);
			this.observe(g, this.world.tick, false);
		}
		let fade = 1;
		if (g.finishTick >= 0) {
			fade = 1 - (w.tick - 1 + alpha - g.finishTick) / (END_FADE * TICK_RATE);
			if (fade <= 0) return null;
		}
		interpolateKart(this.prev.karts[0] ?? g, g, alpha, this.view);
		this.view.opacity = Math.min(1, fade);
		return this.view;
	}

	private observe(k: KartState, tick: number, mine: boolean): void {
		if (k.gateTick < 0 || (k.finishTick >= 0 && k.finishTick < tick)) return;
		const last = mine ? this.myGate : this.theirGate;
		if (k.gateTick === last) return;
		if (mine) this.myGate = k.gateTick;
		else this.theirGate = k.gateTick;
		// The line at GO (lap -1 -> 0) isn't a split.
		if (
			k.lap < 0 ||
			(k.lap === 0 && k.nextGate === 1 && k.gateTick === k.lapTick)
		)
			return;
		const key = `${k.lap}:${k.nextGate}`;
		const at = k.gateTick;
		const own = mine ? this.mine : this.theirs;
		const other = mine ? this.theirs : this.mine;
		if (own.has(key)) return;
		own.set(key, at);
		const ref = other.get(key);
		if (ref === undefined) return;
		const mineAt = mine ? at : ref;
		const theirAt = mine ? ref : at;
		this.row.show((mineAt - theirAt) / TICK_RATE);
		this.row.on.set(true);
	}
}
