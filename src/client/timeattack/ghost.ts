/**
 * Time Attack ghost: a whole run replayed from its inputs. A second world
 * (one kart, the run's rules) is stepped in lockstep with the race on screen,
 * so the ghost is exactly the run as it was driven, start boost and all.
 * Gaps show at every gate either kart reaches second ("Ana −0.42").
 * Client-side only: it never touches the live race.
 */
import type { Run, TimeAttackRules } from "../../net/time-attack.ts";
import { runWorld, TIME_ATTACK_RULES } from "../../net/time-attack.ts";
import {
	cloneWorld,
	emptyKartView,
	type Input,
	interpolateKart,
	type KartState,
	stepWorld,
	TICK_RATE,
	type Track,
	type World,
} from "../../sim/index.ts";
import type { GhostView } from "../render/ghost.ts";
import { Flag, h, Text } from "../ui/dom.ts";

/** Seconds the ghost takes to fade out after its finish. */
const END_FADE = 0.8;
/** Further ahead than this (a hitch, a hidden tab) it rebuilds from tick 0. */
const MAX_CATCHUP = 20 * TICK_RATE;

export class RunGhost {
	/** HUD row with the live gap; place it under the timers. */
	readonly el: HTMLDivElement;
	private label: Text;
	private value: Text;
	private on: Flag;
	private ahead: Flag;
	private world: World;
	private prev: World;
	private readonly input: Input = { steer: 0, buttons: 0 };
	private readonly kv = emptyKartView();
	/** Tick each (lap, next gate) was reached, by the player and the ghost. */
	private mine = new Map<string, number>();
	private theirs = new Map<string, number>();
	private myGate = -1;
	private theirGate = -1;
	private readonly view: GhostView = {
		x: 0,
		y: 0,
		z: 0,
		yaw: 0,
		upX: 0,
		upY: 1,
		upZ: 0,
		steer: 0,
		drift: 0,
		speed: 0,
		opacity: 0,
	};

	constructor(
		readonly run: Run,
		readonly track: Track,
		readonly name: string,
		readonly rules: TimeAttackRules = TIME_ATTACK_RULES,
	) {
		this.world = runWorld(track, rules);
		this.prev = cloneWorld(this.world);
		const lbl = h("span", "lbl", name);
		const v = h("span", "v");
		this.el = h("div", "sub ghost-split", lbl, v);
		this.label = new Text(lbl);
		this.value = new Text(v);
		this.on = new Flag(this.el, "on");
		this.ahead = new Flag(this.el, "ahead");
		this.label.set(name);
	}

	/** Back to the grid (a new race). */
	reset(): void {
		this.world = runWorld(this.track, this.rules);
		this.prev = cloneWorld(this.world);
		this.mine.clear();
		this.theirs.clear();
		this.myGate = -1;
		this.theirGate = -1;
		this.on.set(false);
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
		const a = this.prev.karts[0] ?? g;
		const v = interpolateKart(a, g, alpha, this.kv);
		const out = this.view;
		out.x = v.x;
		out.y = v.y;
		out.z = v.z;
		out.yaw = v.yaw;
		out.upX = v.upX;
		out.upY = v.upY;
		out.upZ = v.upZ;
		out.steer = v.steer;
		out.drift = v.drift;
		out.speed = v.speed;
		out.opacity = Math.min(1, fade);
		return out;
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
		this.split((mineAt - theirAt) / TICK_RATE);
	}

	private split(seconds: number): void {
		const s = Math.round(seconds * 100) / 100;
		this.value.set(`${s < 0 ? "−" : "+"}${Math.abs(s).toFixed(2)}`);
		this.ahead.set(s <= 0);
		this.on.set(true);
		if (!document.documentElement.classList.contains("calm"))
			this.el.animate(
				[
					{ transform: "scale(1.12)", filter: "brightness(1.5)" },
					{ transform: "scale(1)", filter: "brightness(1)" },
				],
				{ duration: 360, easing: "cubic-bezier(.2,.8,.2,1)" },
			);
	}
}
