// STUB (owned by the sim agent, to be replaced): trivial kinematic karts.
import { COUNTDOWN_TICKS, DT, LAPS } from "./constants.ts";
import { projectToTrack, sampleTrack } from "./track.ts";
import {
	Button,
	type Input,
	type KartState,
	type Track,
	type TrackSample,
	type World,
} from "./types.ts";

const tmp = {} as TrackSample;

export function createWorld(track: Track, kartCount: number): World {
	const karts: KartState[] = [];
	for (let i = 0; i < kartCount; i++) {
		const row = Math.floor(i / 2);
		const side = i % 2 === 0 ? -1 : 1;
		sampleTrack(track, track.length - 6 - row * 5, tmp);
		karts.push({
			id: i,
			x: tmp.x + tmp.rx * side * 3.5,
			y: tmp.y,
			z: tmp.z + tmp.rz * side * 3.5,
			yaw: Math.atan2(tmp.tx, tmp.tz),
			vx: 0,
			vy: 0,
			vz: 0,
			upX: 0,
			upY: 1,
			upZ: 0,
			steer: 0,
			s: 0,
			lateral: 0,
			drift: 0,
			driftLevel: 0,
			boost: 0,
			lap: -1,
			nextGate: 0,
			progress: 0,
			place: i + 1,
			finishTick: -1,
			air: 0,
			draft: 0,
			bump: 0,
		});
	}
	return { tick: 0, phase: "countdown", phaseTick: 0, laps: LAPS, karts };
}

export function stepWorld(
	world: World,
	track: Track,
	inputs: readonly Input[],
): void {
	world.tick++;
	if (
		world.phase === "countdown" &&
		world.tick - world.phaseTick >= COUNTDOWN_TICKS
	) {
		world.phase = "racing";
		world.phaseTick = world.tick;
	}
	if (world.phase !== "racing") return;
	for (const k of world.karts) {
		const input = inputs[k.id] ?? { steer: 0, buttons: 0 };
		const steer = input.steer / 127;
		k.steer += (steer - k.steer) * 0.2;
		const speed = Math.hypot(k.vx, k.vz);
		const accel =
			input.buttons & Button.Accel
				? 20
				: input.buttons & Button.Brake
					? -30
					: -5;
		const ns = Math.max(0, Math.min(30, speed + accel * DT));
		k.yaw += k.steer * 1.8 * DT * Math.min(1, ns / 8);
		k.vx = Math.sin(k.yaw) * ns;
		k.vz = Math.cos(k.yaw) * ns;
		k.x += k.vx * DT;
		k.z += k.vz * DT;
		const p = projectToTrack(track, k.x, k.y, k.z, k.s);
		k.s = p.s;
		k.lateral = p.lateral;
		k.progress = k.s;
	}
}

export function cloneWorld(world: World): World {
	return { ...world, karts: world.karts.map((k) => ({ ...k })) };
}

export function encodeWorld(world: World): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(world));
}

export function decodeWorld(bytes: Uint8Array): World {
	return JSON.parse(new TextDecoder().decode(bytes)) as World;
}
